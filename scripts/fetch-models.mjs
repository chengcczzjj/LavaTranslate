// 下载 PP-OCRv6 (small) ONNX 模型到 resources/models，并下载/校验裁剪后的内置 llama-server 推理引擎到 resources/llama
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, inflateRawSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'resources', 'models')
const llamaDir = join(root, 'resources', 'llama')
const BASE = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master'

const ocrFiles = [
  ['det.onnx', `${BASE}/onnx/PP-OCRv6/det/PP-OCRv6_det_small.onnx`, 9929594],
  ['rec_raw.onnx', `${BASE}/onnx/PP-OCRv6/rec/PP-OCRv6_rec_small.onnx`, 21234383],
  ['rec_dict.txt', `${BASE}/paddle/PP-OCRv6/rec/PP-OCRv6_rec_small/ppocrv6_dict.txt`, 74947]
]

const LLAMA_TAG = 'b13145'
const LLAMA_RELEASE = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}`
const LLAMA_BUNDLES = {
  'win32-x64': {
    format: 'zip',
    binary: 'llama-server.exe',
    url: `${LLAMA_RELEASE}/llama-${LLAMA_TAG}-bin-win-vulkan-x64.zip`,
    sha256: 'fb1c536678ac01fb08246789acf1d80010ff6be6b805fd429e0f13e64db8f0f9',
    pick(name) {
      const base = basename(name)
      if (
        base === 'llama-server.exe' ||
        base === 'llama-server-impl.dll' ||
        base === 'llama-common.dll' ||
        base === 'llama.dll' ||
        base === 'mtmd.dll' ||
        base === 'ggml.dll' ||
        base === 'ggml-base.dll' ||
        base === 'ggml-vulkan.dll' ||
        base === 'libomp.dll' ||
        base === 'LICENSE-LLVM-OpenMP' ||
        /^ggml-cpu-.*\.dll$/i.test(base)
      ) {
        return base
      }
      return null
    }
  },
  'darwin-arm64': {
    format: 'tar.gz',
    binary: 'llama-server',
    url: `${LLAMA_RELEASE}/llama-${LLAMA_TAG}-bin-macos-arm64.tar.gz`,
    sha256: 'cbc6540d997a89ff2f67c4600d104011d206d85a6f2112380b82a6a902bc109f',
    // 将实际 dylib 直接落盘为 @rpath 引用的精确文件名，避免符号链接影响打包与 codesign --deep --strict
    pick(name) {
      const base = basename(name)
      const map = {
        'llama-server': 'llama-server',
        'libllama-server-impl.dylib': 'libllama-server-impl.dylib',
        'libllama-common.1.1.1.dylib': 'libllama-common.1.dylib',
        'libllama.1.1.1.dylib': 'libllama.1.dylib',
        'libmtmd.1.1.1.dylib': 'libmtmd.1.dylib',
        'libggml.1.2.0.dylib': 'libggml.1.dylib',
        'libggml-base.1.2.0.dylib': 'libggml-base.1.dylib',
        'libggml-metal.1.2.0.dylib': 'libggml-metal.1.dylib',
        'libggml-blas.1.2.0.dylib': 'libggml-blas.1.dylib',
        'libggml-cpu.1.2.0.dylib': 'libggml-cpu.1.dylib',
        'libggml-rpc.1.2.0.dylib': 'libggml-rpc.1.dylib',
        LICENSE: 'LICENSE'
      }
      return Object.hasOwn(map, base) ? map[base] : null
    }
  },
  'linux-x64': {
    format: 'tar.gz',
    binary: 'llama-server',
    url: `${LLAMA_RELEASE}/llama-${LLAMA_TAG}-bin-ubuntu-x64.tar.gz`,
    sha256: '14d5fe62a5c74a64b8c018fe42e3e1427c89a28974d1151c5c163d28fbb1b7f1',
    pick(name) {
      const base = basename(name)
      const map = {
        'llama-server': 'llama-server',
        'libllama-server-impl.so': 'libllama-server-impl.so',
        'libllama-common.so.1.1.1': 'libllama-common.so.1',
        'libllama.so.1.1.1': 'libllama.so.1',
        'libmtmd.so.1.1.1': 'libmtmd.so.1',
        'libggml.so.1.2.0': 'libggml.so.1',
        'libggml-base.so.1.2.0': 'libggml-base.so.1',
        'libggml-rpc.so': 'libggml-rpc.so',
        LICENSE: 'LICENSE'
      }
      if (Object.hasOwn(map, base)) return map[base]
      if (/^libggml-cpu-.*\.so$/.test(base)) return base
      return null
    }
  }
}

function extractZip(buf, pick, destDir) {
  // 解析 ZIP End of Central Directory (EOCD)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP archive: EOCD not found')
  const count = buf.readUInt16LE(eocd + 10)
  let cd = buf.readUInt32LE(eocd + 16)
  let extracted = 0
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('Invalid ZIP central directory entry')
    const method = buf.readUInt16LE(cd + 10)
    const compSize = buf.readUInt32LE(cd + 20)
    const uncompSize = buf.readUInt32LE(cd + 24)
    const nameLen = buf.readUInt16LE(cd + 28)
    const extraLen = buf.readUInt16LE(cd + 30)
    const commentLen = buf.readUInt16LE(cd + 32)
    const localOff = buf.readUInt32LE(cd + 42)
    const entryName = buf.subarray(cd + 46, cd + 46 + nameLen).toString('utf8')
    cd += 46 + nameLen + extraLen + commentLen
    if (entryName.endsWith('/')) continue
    const outName = pick(entryName)
    if (!outName) continue
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`Invalid ZIP local header for ${entryName}`)
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null
    if (!data || data.length !== uncompSize) throw new Error(`Unsupported or corrupt ZIP entry: ${entryName}`)
    writeFileSync(join(destDir, outName), data)
    extracted++
  }
  return extracted
}

function extractTarGz(buf, pick, destDir) {
  const tar = gunzipSync(buf)
  let off = 0
  let extracted = 0
  while (off + 512 <= tar.length) {
    const hdr = tar.subarray(off, off + 512)
    if (hdr.every((b) => b === 0)) break
    const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = prefix ? `${prefix}/${rawName}` : rawName
    const sizeOct = hdr.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
    const size = sizeOct ? parseInt(sizeOct, 8) : 0
    const typeFlag = hdr[156]
    off += 512
    const isRegular = typeFlag === 0 || typeFlag === 48 // '\0' or '0'
    if (isRegular) {
      const outName = pick(fullName)
      if (outName) {
        const outPath = join(destDir, outName)
        const exec = outName !== 'LICENSE'
        writeFileSync(outPath, tar.subarray(off, off + size), { mode: exec ? 0o755 : 0o644 })
        if (process.platform !== 'win32') chmodSync(outPath, exec ? 0o755 : 0o644)
        extracted++
      }
    }
    off += Math.ceil(size / 512) * 512
  }
  return extracted
}

async function ensureOcrModels() {
  mkdirSync(outDir, { recursive: true })
  if (existsSync(join(outDir, 'rec.onnx')) && existsSync(join(outDir, 'det.onnx')) && existsSync(join(outDir, 'rec_dict.txt'))) {
    console.log('✓ OCR 模型已就绪')
    return
  }
  for (const [name, url, size] of ocrFiles) {
    const dest = join(outDir, name)
    if (existsSync(dest) && statSync(dest).size === size) continue
    process.stdout.write(`↓ ${name} ... `)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`)
    await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
    const got = statSync(dest).size
    if (got !== size) throw new Error(`${name} 大小不符: ${got} != ${size}`)
    console.log(`${(got / 1048576).toFixed(1)} MB`)
  }
  const raw = join(outDir, 'rec_raw.onnx')
  const rec = join(outDir, 'rec.onnx')
  if (existsSync(raw)) {
    const py = process.platform === 'win32' ? 'python' : 'python3'
    try {
      execFileSync(py, [join(root, 'scripts', 'patch-rec.py'), raw, rec], { stdio: 'inherit' })
      unlinkSync(raw)
    } catch {
      console.warn('! 未能给识别模型追加 ArgMax（需要 pip install onnx），使用原始模型，速度稍慢')
      renameSync(raw, rec)
    }
  }
}

async function ensureLlamaServer() {
  const target = process.env.LAVA_LLAMA_TARGET || `${process.platform}-${process.arch}`
  const spec = LLAMA_BUNDLES[target]
  if (!spec) {
    console.warn(`! 当前平台 (${target}) 无预设 llama-server 二进制包，已跳过`)
    return
  }
  const stampFile = join(llamaDir, 'version.txt')
  const binFile = join(llamaDir, spec.binary)
  if (existsSync(binFile) && existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === `${LLAMA_TAG}:${target}`) {
    console.log(`✓ 内置推理引擎 llama-server (${LLAMA_TAG}, ${target}) 已就绪`)
    return
  }
  process.stdout.write(`↓ llama-server (${LLAMA_TAG}, ${target}) ... `)
  const res = await fetch(spec.url, { signal: AbortSignal.timeout(180_000) })
  if (!res.ok) throw new Error(`${spec.url} -> HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const digest = createHash('sha256').update(buf).digest('hex')
  if (digest !== spec.sha256) {
    throw new Error(`llama-server 校验失败: ${digest} != ${spec.sha256}`)
  }
  const staging = `${llamaDir}.staging-${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    const count = spec.format === 'zip' ? extractZip(buf, spec.pick, staging) : extractTarGz(buf, spec.pick, staging)
    if (!existsSync(join(staging, spec.binary)) || count < 4) {
      throw new Error(`llama-server 解压不完整 (${count} files)`)
    }
    writeFileSync(join(staging, 'version.txt'), `${LLAMA_TAG}:${target}\n`)
    rmSync(llamaDir, { recursive: true, force: true })
    renameSync(staging, llamaDir)
    console.log(`${(buf.length / 1048576).toFixed(1)} MB -> 已裁剪提取 ${count} 个运行库文件`)
  } catch (err) {
    rmSync(staging, { recursive: true, force: true })
    throw err
  }
}

if (!process.argv.includes('--llama-only')) await ensureOcrModels()
if (!process.argv.includes('--ocr-only')) {
  await ensureLlamaServer()
  if (process.platform === 'darwin') {
    const { buildMacCapture } = await import('./build-mac-capture.mjs')
    buildMacCapture({ ifMac: true, arch: process.arch === 'arm64' ? 'arm64' : 'x86_64' })
  }
}

