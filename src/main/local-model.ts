// 桌面端本地离线模型管理与内置 llama-server 推理进程守护：
// - 单档位模型：腾讯混元 Hy-MT3-1.8B-Q4_K_M.gguf（1.26 GiB），ModelScope 优先、Hugging Face 自动回退；
// - 支持 HTTP Range 断点续传、磁盘空间预检、流式 SHA-256 校验、原子重命名及本地已有 GGUF 导入；
// - 按需拉起内置 llama-server（Vulkan / Metal / CPU 自动回退）、5 分钟闲置自动退出释放显存、Windows Job Object 防残留。
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync
} from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { LANGUAGES, type LocalModelState } from '../shared/types'
import { LocalHyMtEngine, heuristicDetectLang, type DetectedLang, type LocalEndpoint } from '../core/local-hymt'
import { TranslateError } from '../core/translator'

export const HY_MT3_FILENAME = 'Hy-MT3-1.8B-Q4_K_M.gguf'
export const HY_MT3_TOTAL_BYTES = 1348432160
export const HY_MT3_SHA256 = 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942'
export const HY_MT3_URLS = [
  'https://www.modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/master/Hy-MT3-1.8B-Q4_K_M.gguf',
  'https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf'
] as const

const IDLE_UNLOAD_MS = 5 * 60 * 1000
const STARTUP_TIMEOUT_MS = 35_000
const DISK_RESERVE_BYTES = 128 * 1024 * 1024

/** 快速校验 GGUF 魔数（"GGUF"）与版本号（v2/v3）及最小体积 */
export function isValidGgufFile(filePath: string, exactBytes?: number): boolean {
  if (!filePath || !existsSync(filePath)) return false
  let fd = -1
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (exactBytes !== undefined ? st.size !== exactBytes : st.size < 64 * 1024 * 1024) return false
    fd = openSync(filePath, 'r')
    const hdr = Buffer.alloc(8)
    if (readSync(fd, hdr, 0, 8, 0) !== 8) return false
    if (hdr.subarray(0, 4).toString('ascii') !== 'GGUF') return false
    const ver = hdr.readUInt32LE(4)
    return ver >= 2 && ver <= 4
  } catch {
    return false
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* 忽略 */
      }
    }
  }
}

/** Windows 下把 llama-server.exe 绑定到 KILL_ON_JOB_CLOSE 作业对象：主进程异常退出时内核立即回收子进程与显存 */
let winJobHandle: unknown = null
let winJobInit = false
function bindProcessToWinJob(pid: number | undefined) {
  if (process.platform !== 'win32' || !pid) return
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require('koffi') as typeof import('koffi')
    const k32 = koffi.load('kernel32.dll')
    const CreateJobObjectW = k32.func('void * __stdcall CreateJobObjectW(void *attr, void *name)')
    const SetInformationJobObject = k32.func('int __stdcall SetInformationJobObject(void *job, int infoClass, void *info, uint32_t len)')
    const OpenProcess = k32.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)')
    const AssignProcessToJobObject = k32.func('int __stdcall AssignProcessToJobObject(void *job, void *proc)')
    const CloseHandle = k32.func('int __stdcall CloseHandle(void *handle)')

    if (!winJobInit) {
      winJobInit = true
      const job = CreateJobObjectW(null, null)
      if (job) {
        // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION = 144 bytes; BasicLimitInformation.LimitFlags 在偏移 16
        const info = Buffer.alloc(144)
        info.writeUInt32LE(0x00002000, 16) // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (SetInformationJobObject(job, 9, info, info.length)) {
          winJobHandle = job
        } else {
          CloseHandle(job)
        }
      }
    }
    if (!winJobHandle) return
    // PROCESS_TERMINATE (0x0001) | PROCESS_SET_QUOTA (0x0100)
    const proc = OpenProcess(0x0101, 0, pid)
    if (proc) {
      try {
        AssignProcessToJobObject(winJobHandle, proc)
      } finally {
        CloseHandle(proc)
      }
    }
  } catch {
    /* 受限沙盒或嵌套 Job 环境失败时不阻塞主流程 */
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err || !port ? reject(err ?? new Error('No free port')) : resolve(port)))
    })
  })
}

async function verifyFileSha256(filePath: string, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
    const onAbort = () => {
      stream.destroy(new Error('ABORTED'))
    }
    if (signal.aborted) {
      stream.destroy()
      return reject(new Error('ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    stream.on('end', () => {
      signal.removeEventListener('abort', onAbort)
      resolve(hash.digest('hex'))
    })
  })
}

let eldCache: { detect: (text: string) => { language: string; isReliable: () => boolean } } | null = null
let s2tConverter: ((text: string) => string) | null = null

async function detectWithEld(text: string): Promise<DetectedLang | null> {
  const fast = heuristicDetectLang(text)
  if (fast && fast.code !== 'en') return fast
  try {
    if (!eldCache) {
      const mod = await import('eld/small')
      eldCache = mod.eld
    }
    const res = eldCache.detect(text)
    if (res.language) {
      const code = res.language === 'zh' ? 'zh-Hans' : res.language
      const hit = LANGUAGES.find((l) => l.code === code || l.code.split('-')[0] === code)
      if (hit) return { code: hit.code, name: hit.name }
    }
  } catch {
    /* 退回启发式 */
  }
  return fast
}

async function ensureTraditionalConverter(): Promise<((text: string) => string) | undefined> {
  if (s2tConverter) return s2tConverter
  try {
    const { Converter } = await import('opencc-js')
    s2tConverter = Converter({ from: 'cn', to: 't' })
    return s2tConverter
  } catch {
    return undefined
  }
}

export interface LocalModelManagerOptions {
  userDataDir: () => string
  resourcesDir: () => string
  customModelPath: () => string
  fetchFn: typeof fetch
  idleUnloadMs?: number
  urls?: readonly string[]
  expectedBytes?: number
  expectedSha256?: string
  spawnFn?: typeof spawn
  onStateChange?: (state: LocalModelState) => void
  onErrorLog?: (context: string, error: unknown) => void
}

export class LocalModelManager {
  private child: ChildProcess | null = null
  private endpoint: LocalEndpoint | null = null
  private starting: Promise<LocalEndpoint> | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private activeRequests = 0

  private downloadCtl: AbortController | null = null
  private downloading: Promise<{ ok: boolean; message?: string }> | null = null
  private phase: LocalModelState['phase'] = 'idle'
  private downloadedBytes = 0
  private speedBytesPerSec = 0
  private lastError: string | undefined
  private lastBroadcastAt = 0

  constructor(private opts: LocalModelManagerOptions) {}

  private get expectedBytes(): number {
    return this.opts.expectedBytes ?? HY_MT3_TOTAL_BYTES
  }

  private get expectedSha256(): string {
    return this.opts.expectedSha256 ?? HY_MT3_SHA256
  }

  private get urls(): readonly string[] {
    return this.opts.urls ?? HY_MT3_URLS
  }

  private get idleMs(): number {
    return this.opts.idleUnloadMs ?? IDLE_UNLOAD_MS
  }

  defaultModelPath(): string {
    return join(this.opts.userDataDir(), 'models', HY_MT3_FILENAME)
  }

  partModelPath(): string {
    return `${this.defaultModelPath()}.part`
  }

  serverBinaryPath(): string {
    const bin = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
    return join(this.opts.resourcesDir(), 'llama', bin)
  }

  hasBundledEngine(): boolean {
    return existsSync(this.serverBinaryPath())
  }

  /** 解析当前生效的模型文件路径（优先用户手动导入的合法 GGUF，否则使用默认下载路径） */
  resolvedModelPath(): { path: string; imported: boolean } | null {
    const custom = this.opts.customModelPath().trim()
    if (custom && isValidGgufFile(custom)) {
      return { path: custom, imported: true }
    }
    const def = this.defaultModelPath()
    if (isValidGgufFile(def, this.expectedBytes)) {
      return { path: def, imported: false }
    }
    return null
  }

  state(): LocalModelState {
    const resolved = this.resolvedModelPath()
    let total = this.expectedBytes
    let downloaded = this.downloadedBytes
    if (resolved) {
      try {
        total = statSync(resolved.path).size
      } catch {
        /* 忽略 */
      }
      downloaded = total
    } else if (this.phase !== 'downloading' && this.phase !== 'verifying') {
      const part = this.partModelPath()
      if (existsSync(part)) {
        try {
          downloaded = Math.min(total, statSync(part).size)
        } catch {
          downloaded = 0
        }
      } else {
        downloaded = 0
      }
    }
    const percent = resolved
      ? 100
      : total > 0
        ? Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)))
        : 0

    return {
      engineReady: this.hasBundledEngine(),
      ready: !!resolved,
      loaded: !!this.child && !!this.endpoint,
      totalBytes: total,
      downloadedBytes: downloaded,
      percent,
      speedBytesPerSec: this.phase === 'downloading' ? this.speedBytesPerSec : 0,
      phase: resolved && this.phase !== 'downloading' && this.phase !== 'verifying' ? 'idle' : this.phase,
      imported: resolved?.imported,
      fileName: resolved ? basename(resolved.path) : undefined,
      error: this.lastError
    }
  }

  private emitState(force = false) {
    const now = Date.now()
    if (!force && now - this.lastBroadcastAt < 120) return
    this.lastBroadcastAt = now
    this.opts.onStateChange?.(this.state())
  }

  /** 开始或恢复下载混元 Hy-MT3-1.8B GGUF 权重（ModelScope -> Hugging Face 自动切换） */
  async download(): Promise<{ ok: boolean; message?: string }> {
    if (this.resolvedModelPath()) {
      this.phase = 'idle'
      this.lastError = undefined
      this.emitState(true)
      return { ok: true }
    }
    if (this.downloading) return this.downloading

    const ctl = new AbortController()
    this.downloadCtl = ctl
    this.downloading = this.runDownload(ctl).finally(() => {
      if (this.downloadCtl === ctl) this.downloadCtl = null
      this.downloading = null
    })
    return this.downloading
  }

  cancelDownload() {
    this.downloadCtl?.abort()
    this.downloadCtl = null
    if (this.phase === 'downloading' || this.phase === 'verifying') {
      this.phase = 'idle'
      this.speedBytesPerSec = 0
      this.lastError = undefined
      this.emitState(true)
    }
  }

  private async runDownload(ctl: AbortController): Promise<{ ok: boolean; message?: string }> {
    const dest = this.defaultModelPath()
    const part = this.partModelPath()
    const dir = dirname(dest)
    mkdirSync(dir, { recursive: true })

    let existing = 0
    if (existsSync(part)) {
      try {
        existing = statSync(part).size
        if (existing > this.expectedBytes) {
          rmSync(part, { force: true })
          existing = 0
        }
      } catch {
        existing = 0
      }
    }

    // 预检剩余磁盘空间
    try {
      const fsInfo = statfsSync(dir)
      const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize)
      const needBytes = Math.max(0, this.expectedBytes - existing) + DISK_RESERVE_BYTES
      if (Number.isFinite(freeBytes) && freeBytes > 0 && freeBytes < needBytes) {
        const freeGb = (freeBytes / 1073741824).toFixed(2)
        const msg = `磁盘剩余空间不足（当前可用 ${freeGb} GB，至少需要 1.4 GB）`
        this.phase = 'error'
        this.lastError = msg
        this.emitState(true)
        return { ok: false, message: msg }
      }
    } catch {
      /* 某些虚拟文件系统不支持 statfs 时跳过预检 */
    }

    this.phase = 'downloading'
    this.downloadedBytes = existing
    this.speedBytesPerSec = 0
    this.lastError = undefined
    this.emitState(true)

    let lastFailure = '下载失败'
    let completed = existing === this.expectedBytes

    for (const url of this.urls) {
      if (completed || ctl.signal.aborted) break
      try {
        // 每轮镜像尝试前重新读取已落盘的 .part 长度，实现跨镜像无缝续传
        existing = existsSync(part) ? statSync(part).size : 0
        if (existing > this.expectedBytes) {
          rmSync(part, { force: true })
          existing = 0
        }
        if (existing === this.expectedBytes) {
          completed = true
          break
        }

        const headers: Record<string, string> = {}
        if (existing > 0) headers.Range = `bytes=${existing}-`
        const res = await this.opts.fetchFn(url, { headers, signal: ctl.signal })
        if (res.status === 416 && existing === this.expectedBytes) {
          completed = true
          break
        }
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`)
        }

        const append = existing > 0 && res.status === 206
        if (!append) existing = 0
        this.downloadedBytes = existing

        await this.pipeBodyToPart(res.body, part, append, existing, ctl.signal)
        const finalSize = existsSync(part) ? statSync(part).size : 0
        if (finalSize !== this.expectedBytes) {
          throw new Error(`文件大小不完整 (${finalSize} / ${this.expectedBytes})`)
        }
        completed = true
        break
      } catch (err) {
        if (ctl.signal.aborted) {
          this.phase = 'idle'
          this.speedBytesPerSec = 0
          this.emitState(true)
          return { ok: false }
        }
        lastFailure = err instanceof Error ? err.message : String(err)
        this.opts.onErrorLog?.(`local model mirror (${url})`, err)
      }
    }

    if (ctl.signal.aborted) {
      this.phase = 'idle'
      this.speedBytesPerSec = 0
      this.emitState(true)
      return { ok: false }
    }

    if (!completed) {
      this.phase = 'error'
      this.speedBytesPerSec = 0
      this.lastError = lastFailure
      this.emitState(true)
      return { ok: false, message: lastFailure }
    }

    // 流式 SHA-256 完整性校验，通过后原子重命名
    this.phase = 'verifying'
    this.speedBytesPerSec = 0
    this.downloadedBytes = this.expectedBytes
    this.emitState(true)

    try {
      const digest = await verifyFileSha256(part, ctl.signal)
      if (digest.toLowerCase() !== this.expectedSha256.toLowerCase()) {
        rmSync(part, { force: true })
        this.downloadedBytes = 0
        const msg = '模型文件 SHA-256 校验未通过，已清理损坏缓存，请重新下载'
        this.phase = 'error'
        this.lastError = msg
        this.emitState(true)
        return { ok: false, message: msg }
      }
      if (!isValidGgufFile(part, this.expectedBytes)) {
        rmSync(part, { force: true })
        this.downloadedBytes = 0
        const msg = '模型文件格式无效，请重新下载'
        this.phase = 'error'
        this.lastError = msg
        this.emitState(true)
        return { ok: false, message: msg }
      }
      rmSync(dest, { force: true })
      renameSync(part, dest)
      this.phase = 'idle'
      this.lastError = undefined
      this.emitState(true)
      return { ok: true }
    } catch (err) {
      if (ctl.signal.aborted || (err instanceof Error && err.message === 'ABORTED')) {
        this.phase = 'idle'
        this.emitState(true)
        return { ok: false }
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.phase = 'error'
      this.lastError = msg
      this.emitState(true)
      return { ok: false, message: msg }
    }
  }

  private async pipeBodyToPart(
    body: ReadableStream<Uint8Array>,
    partPath: string,
    append: boolean,
    initialBytes: number,
    signal: AbortSignal
  ): Promise<void> {
    const out = createWriteStream(partPath, { flags: append ? 'a' : 'w' })
    const outReady = new Promise<void>((resolve, reject) => {
      out.once('open', () => resolve())
      out.once('error', reject)
    })
    await outReady
    const reader = body.getReader()
    let written = initialBytes
    let windowStart = Date.now()
    let windowBytes = 0

    try {
      while (true) {
        if (signal.aborted) throw new Error('ABORTED')
        const { value, done } = await reader.read()
        if (done) break
        if (!value || !value.byteLength) continue
        const ok = out.write(value)
        written += value.byteLength
        windowBytes += value.byteLength
        this.downloadedBytes = written
        const now = Date.now()
        const elapsed = now - windowStart
        if (elapsed >= 350) {
          const instSpeed = (windowBytes * 1000) / elapsed
          this.speedBytesPerSec = this.speedBytesPerSec > 0 ? this.speedBytesPerSec * 0.4 + instSpeed * 0.6 : instSpeed
          windowStart = now
          windowBytes = 0
        }
        this.emitState(false)
        if (!ok) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              out.off('error', onErr)
              resolve()
            }
            const onErr = (e: Error) => {
              out.off('drain', onDrain)
              reject(e)
            }
            out.once('drain', onDrain)
            out.once('error', onErr)
          })
        }
      }
    } finally {
      reader.releaseLock()
      await new Promise<void>((resolve) => out.end(() => resolve()))
    }
  }

  /** 校验外部 GGUF 文件是否可用（供用户手动导入本地已有模型） */
  validateImportPath(filePath: string): boolean {
    return isValidGgufFile(filePath)
  }

  /** 立即终止 llama-server 进程，释放全部显存与内存至 0 MB */
  unload() {
    this.clearIdleTimer()
    this.starting = null
    this.endpoint = null
    const proc = this.child
    this.child = null
    if (proc) {
      try {
        proc.kill()
      } catch {
        /* 进程已退出 */
      }
      this.emitState(true)
    }
  }

  /** 删除本地下载的模型文件与断点缓存，并同步卸载显存 */
  deleteModel() {
    this.cancelDownload()
    this.unload()
    rmSync(this.defaultModelPath(), { force: true })
    rmSync(this.partModelPath(), { force: true })
    this.downloadedBytes = 0
    this.phase = 'idle'
    this.lastError = undefined
    this.emitState(true)
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  touchActivity() {
    this.clearIdleTimer()
    if (!this.child || this.activeRequests > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.activeRequests === 0) this.unload()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  /** 框选期间后台预热推理服务 */
  warm() {
    if (this.endpoint || this.starting) {
      this.touchActivity()
      return
    }
    if (!this.hasBundledEngine() || !this.resolvedModelPath()) return
    void this.ensureServer().catch(() => {})
  }

  /** 确保 llama-server 已启动并通过 /health 就绪探针；GPU 驱动不兼容时自动回退 -ngl 0 纯 CPU */
  async ensureServer(signal?: AbortSignal): Promise<LocalEndpoint> {
    if (signal?.aborted) throw new TranslateError('已取消', 'unknown', { id: 'err.cancelled' })
    if (this.child && this.endpoint) {
      this.touchActivity()
      return this.endpoint
    }
    if (this.starting) return this.starting

    const p = this.launchWithFallback().finally(() => {
      if (this.starting === p) this.starting = null
    })
    this.starting = p
    return p
  }

  private async launchWithFallback(): Promise<LocalEndpoint> {
    const bin = this.serverBinaryPath()
    if (!existsSync(bin)) {
      throw new TranslateError('未找到内置本地推理引擎（llama-server），请重新安装或运行 npm run models', 'config')
    }
    const model = this.resolvedModelPath()
    if (!model) {
      throw new TranslateError('本地离线模型尚未下载，请先在设置中下载模型', 'config')
    }

    try {
      return await this.spawnOnce(bin, model.path, false)
    } catch (gpuErr) {
      this.opts.onErrorLog?.('llama-server gpu startup failed, retrying CPU mode', gpuErr)
      return await this.spawnOnce(bin, model.path, true)
    }
  }

  private async spawnOnce(bin: string, modelPath: string, cpuOnly: boolean): Promise<LocalEndpoint> {
    const port = await allocateLoopbackPort()
    const apiKey = randomUUID()
    const args = [
      '-m',
      modelPath,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--api-key',
      apiKey,
      '--no-webui',
      '-c',
      '2048',
      '-np',
      '1',
      '-b',
      '512',
      '-ub',
      '256',
      '-fa',
      'auto',
      ...(cpuOnly ? ['-ngl', '0'] : ['--fit', 'on']),
      '--spec-type',
      'ngram-simple'
    ]

    const spawnProc = this.opts.spawnFn ?? spawn
    const child = spawnProc(bin, args, {
      cwd: dirname(bin),
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    bindProcessToWinJob(child.pid)

    let stderrTail = ''
    const exitBox: { value: { code: number | null; signal: NodeJS.Signals | null; err?: Error } | null } = { value: null }
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2048)
    })
    child.once('error', (err) => {
      exitBox.value = { code: null, signal: null, err }
      if (this.child === child) {
        this.child = null
        this.endpoint = null
        this.emitState(true)
      }
    })
    child.once('exit', (code, sig) => {
      exitBox.value ??= { code, signal: sig }
      if (this.child === child) {
        this.child = null
        this.endpoint = null
        this.clearIdleTimer()
        this.emitState(true)
      }
    })

    const baseURL = `http://127.0.0.1:${port}`
    const deadline = Date.now() + STARTUP_TIMEOUT_MS

    while (Date.now() < deadline) {
      const exited = exitBox.value
      if (exited) {
        const reason = exited.err ? exited.err.message : `exit=${exited.code ?? exited.signal} ${stderrTail.trim().slice(-240)}`
        throw new Error(`本地推理服务启动失败：${reason}`)
      }
      try {
        const res = await this.opts.fetchFn(`${baseURL}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(1200)
        })
        if (res.status === 200) {
          this.child = child
          this.endpoint = { baseURL, apiKey }
          this.touchActivity()
          this.emitState(true)
          return this.endpoint
        }
      } catch {
        /* 服务端口仍在初始化 */
      }
      await new Promise((r) => setTimeout(r, 80))
    }

    try {
      child.kill()
    } catch {
      /* 忽略 */
    }
    throw new Error(`本地推理服务加载超时：${stderrTail.trim().slice(-240)}`)
  }

  /** 构建实现了 Engine 接口的 LocalHyMtEngine 实例 */
  createEngine(): LocalHyMtEngine {
    let tradFn: ((s: string) => string) | undefined
    const inner = new LocalHyMtEngine(
      async (signal) => {
        if (!tradFn) tradFn = await ensureTraditionalConverter()
        return this.ensureServer(signal)
      },
      {
        detectLang: (text) => detectWithEld(text),
        toTraditional: (text) => (tradFn ? tradFn(text) : text),
        warm: () => this.warm(),
        onActivity: () => this.touchActivity(),
        onDispose: () => {}
      }
    )
    const origTranslate = inner.translate.bind(inner)
    const origReply = inner.reply.bind(inner)
    inner.translate = (req, onEvent, signal) => this.withActiveRequest(() => origTranslate(req, onEvent, signal))
    inner.reply = (req, onDelta, signal) => this.withActiveRequest(() => origReply(req, onDelta, signal))
    return inner
  }

  /** 包装一次推理调用，避免长文推理途中触发闲置卸载定时器 */
  async withActiveRequest<T>(fn: () => Promise<T>): Promise<T> {
    this.activeRequests++
    this.clearIdleTimer()
    try {
      return await fn()
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1)
      this.touchActivity()
    }
  }

  dispose() {
    this.cancelDownload()
    this.unload()
  }
}
