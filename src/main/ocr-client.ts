// 主进程侧的 OCR 入口：只收发消息，模型加载与推理都在 ocr-worker 线程里，不占用主线程
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import type { OcrLine } from '../shared/types'
import type { RgbaImage } from './ocr'
import { OCR_STATE as S, type OcrReply, type OcrRequest, type OcrWorkerData } from './ocr-protocol'

export class OcrClient {
  private worker: Worker | null = null
  private state = new Int32Array(new SharedArrayBuffer(8))
  private seq = 0
  private pending = new Map<number, { resolve: (reply: OcrReply) => void; reject: (error: Error) => void }>()
  /** 实际使用的推理后端；模型加载前是按平台的预期值 */
  provider: OcrReply['provider'] = process.platform === 'win32' ? 'dml' : 'cpu'
  /** 最近一次识别各阶段耗时（ms） */
  timing: Record<string, number> = {}

  constructor(private modelDir: string) {}

  /** 不触发模型加载与 GPU 预热的后端查询，供设置页展示 */
  expectedProvider(): OcrReply['provider'] {
    return this.provider
  }

  private pinned = false

  /** 后台加载模型；重复调用不会重复加载 */
  async init(): Promise<void> {
    await this.call({})
  }

  /** 实时翻译激活期间锁定保活；懒记录状态并在 worker 启动或崩溃重拉起时自动同步 */
  setPinned(on: boolean): void {
    this.pinned = on
    if (!this.worker) return
    void this.call({ pin: on }).catch(() => {})
  }

  /** 模型还没加载好时会等它加载完再识别；signal 取消后不再识别，返回空结果 */
  async recognize(img: RgbaImage, signal?: AbortSignal): Promise<OcrLine[]> {
    if (signal?.aborted) return []
    const cancel = new Int32Array(new SharedArrayBuffer(4))
    const onAbort = () => void Atomics.store(cancel, 0, 1)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const reply = await this.call({ img, cancel })
      this.timing = reply.timing
      return reply.lines ?? []
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** 应用退出前调用：不再开始新的识别，并等正在进行的那一次原生调用结束，否则线程被强行终止会崩溃 */
  stop() {
    Atomics.store(this.state, S.stop, 1)
    Atomics.wait(this.state, S.busy, 1, 10_000)
  }

  private call(msg: Omit<OcrRequest, 'id'>): Promise<OcrReply> {
    const worker = (this.worker ??= this.spawn())
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      worker.postMessage({ id, ...msg } satisfies OcrRequest)
    })
  }

  private spawn(): Worker {
    const workerData: OcrWorkerData = { modelDir: this.modelDir, state: this.state }
    const worker = new Worker(join(__dirname, 'ocr-worker.js'), { workerData })
    worker.unref()
    worker.on('message', (reply: OcrReply) => {
      this.provider = reply.provider
      const waiting = this.pending.get(reply.id)
      this.pending.delete(reply.id)
      if (reply.error !== undefined) waiting?.reject(new Error(reply.error))
      else waiting?.resolve(reply)
    })
    // 线程意外退出时让等待中的请求立即失败，下次使用再重新拉起，不会一直停在「识别中」
    const lost = (error: Error) => {
      if (this.worker !== worker) return
      this.worker = null
      Atomics.store(this.state, S.busy, 0) // 线程已不在，退出时不用再等它
      for (const waiting of this.pending.values()) waiting.reject(error)
      this.pending.clear()
    }
    worker.on('error', lost)
    worker.on('exit', (code) => lost(new Error(`OCR worker exited (${code})`)))
    if (this.pinned) worker.postMessage({ id: ++this.seq, pin: true } satisfies OcrRequest)
    return worker
  }
}
