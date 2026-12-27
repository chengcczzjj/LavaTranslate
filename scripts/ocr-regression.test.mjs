import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { transformSync } from 'esbuild'
import { unfoldVertical } from '../src/main/ocr-vertical.ts'

const require = createRequire(import.meta.url)
function harness(platform, { dmlFails = false } = {}) {
  const calls = { create: [], det: [], rec: [], released: 0, overlap: 0 }
  let running = 0
  class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }) } }
  const ort = { Tensor, InferenceSession: { create: async (file, options) => {
    calls.create.push(options)
    if (dmlFails && options.executionProviders[0] === 'dml') throw new Error('DirectML unavailable')
    const det = file.endsWith('det.onnx')
    return {
      outputNames: det ? ['prob'] : ['best_idx'],
      release: async () => { calls.released++ },
      run: async ({ x }) => {
        if (running++) calls.overlap++
        await new Promise(setImmediate)
        running--
        if (det) { calls.det.push(x.dims); return { prob: { data: new Float32Array(x.dims[2] * x.dims[3]) } } }
        calls.rec.push(x.dims)
        return { best_idx: { dims: [x.dims[0], 1], data: new BigInt64Array(x.dims[0]) }, best_prob: { data: new Float32Array(x.dims[0]) } }
      }
    }
  } } }
  const { code } = transformSync(readFileSync(new URL('../src/main/ocr.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' })
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, process: { platform }, performance,
    require: (id) => id === 'onnxruntime-node' ? ort : id === 'node:fs' ? { readFileSync: () => '中\n文\n' } : id === './ocr-vertical' ? { unfoldVertical } : require(id)
  })
  return { ocr: new module.exports.PaddleOcr('models'), calls }
}

test('CPU startup skips synthetic inference and Retina detection stays bounded', async () => {
  const { ocr, calls } = harness('darwin')
  assert.equal(ocr.expectedProvider(), 'cpu')
  assert.equal(calls.create.length, 0, 'expectedProvider must not eagerly load ONNX sessions')
  await ocr.init()
  assert.equal(calls.det.length, 0)
  assert.equal(calls.rec.length, 0)
  assert(calls.create.every((c) => c.executionProviders[0] === 'cpu'))
  const width = 3024, height = 1964
  await ocr.recognize({ data: new Uint8Array(width * height * 4).fill(255), width, height })
  const [, , h, w] = calls.det[0]
  assert(w <= 1600 && h <= 1600)
  assert(w * h < 1_650_000, 'padding must not exceed the CPU pixel budget materially')
  assert.equal(calls.det.length, 1, 'one screenshot should run detection once')
  await ocr.release()
  assert.equal(calls.released, 2, 'idle release frees both det and rec ONNX sessions')
  await ocr.recognize({ data: new Uint8Array(320 * 120 * 4).fill(255), width: 320, height: 120 })
  assert.equal(calls.create.length, 4, 'subsequent recognize transparently reloads sessions')
})

test('Windows GPU path retains high resolution and GPU warm-up', async () => {
  const { ocr, calls } = harness('win32')
  assert.equal(ocr.expectedProvider(), 'dml')
  assert.equal(calls.create.length, 0)
  await ocr.init()
  assert.equal(ocr.provider, 'dml')
  assert.equal(calls.det.length, 2)
  const width = 2000, height = 500
  await ocr.recognize({ data: new Uint8Array(width * height * 4).fill(255), width, height })
  assert(calls.det.at(-1)[3] >= width)
})

test('Mac CPU sessions do not keep the ONNX memory arena between captures', async () => {
  const { ocr, calls } = harness('darwin')
  await ocr.init()
  assert.equal(calls.create.length, 2)
  assert(calls.create.every((c) => c.enableCpuMemArena === false))
})

test('Windows without DirectML falls back to CPU and keeps the arena for speed', async () => {
  const { ocr, calls } = harness('win32', { dmlFails: true })
  await ocr.recognize({ data: new Uint8Array(480 * 160 * 4).fill(255), width: 480, height: 160 })
  assert.equal(ocr.provider, 'cpu')
  const cpu = calls.create.filter((c) => c.executionProviders[0] === 'cpu')
  assert.equal(cpu.length, 2)
  assert(cpu.every((c) => c.enableCpuMemArena === true))
  assert.equal(calls.det.length, 1, 'CPU fallback must not run synthetic warm-up passes')
})

test('upright columns preserve glyph orientation and top-to-bottom order', () => {
  const width = 48, height = 120, data = new Uint8Array(width * height * 4).fill(255)
  const mark = (x, y) => { const p = (y * width + x) * 4; data[p] = data[p + 1] = data[p + 2] = 0 }
  // L, then a mirror L: the strip must not rotate, mirror or reverse them.
  for (const top of [10, 70]) for (let y = 0; y < 28; y++) for (let x = 0; x < 28; x++) {
    if (y >= 24 || (top === 10 ? x < 4 : x >= 24)) mark(10 + x, top + y)
  }
  const strip = unfoldVertical({ data, width, height }, { x: 0, y: 0, w: width, h: height })
  assert(strip)
  assert.equal(strip.glyphs, 2)
  const pixel = (x, y) => strip.data[(y * strip.width + x) * 4]
  assert.equal(pixel(5, 10), 0)
  assert.equal(pixel(40, 10), 255)
  assert.equal(pixel(48 + 5, 10), 255)
  assert.equal(pixel(48 + 40, 10), 0)
  assert.equal(pixel(20, 40), 0)
  assert.equal(pixel(48 + 20, 40), 0)
})

test('blank tall boxes cannot invent an upright strip', () => {
  assert.equal(unfoldVertical({ data: new Uint8Array(40 * 200 * 4).fill(255), width: 40, height: 200 }, { x: 0, y: 0, w: 40, h: 200 }), null)
})

test('real recognize() skips synthetic DirectML warm-up passes instead of queueing behind dummy images', async () => {
  const { ocr, calls } = harness('win32')
  await ocr.recognize({ data: new Uint8Array(480 * 160 * 4).fill(255), width: 480, height: 160 })
  assert.equal(calls.det.length, 1, 'real recognize() on cold start must run only the user image without synthetic dummy passes')
})

const blank = (width, height) => ({ data: new Uint8Array(width * height * 4).fill(255), width, height })

test('recognitions share buffers, so they run one at a time and stale ones are skipped after loading', async () => {
  const { ocr, calls } = harness('win32')
  let stale = false
  const first = ocr.recognize(blank(480, 160), () => stale)
  const second = ocr.recognize(blank(480, 160), () => stale)
  const latest = ocr.recognize(blank(960, 320))
  stale = true // the user re-selected while the model was still loading
  assert.equal((await first).length, 0)
  assert.equal((await second).length, 0)
  await latest
  assert.equal(calls.det.length, 1, 'only the latest selection is recognized')

  await Promise.all([ocr.recognize(blank(480, 160)), ocr.recognize(blank(480, 160)), ocr.recognize(blank(480, 160))])
  assert.equal(calls.det.length, 4)
  assert.equal(calls.overlap, 0, 'inference must never overlap on the shared input buffers')
})

function clientHarness() {
  const workers = []
  class Worker extends EventEmitter {
    constructor(file, options) { super(); Object.assign(this, { file, options, sent: [] }); workers.push(this) }
    unref() {}
    postMessage(msg) { this.sent.push(msg) }
    reply(msg) { this.emit('message', { provider: 'cpu', timing: {}, ...msg }) }
  }
  const { code } = transformSync(readFileSync(new URL('../src/main/ocr-client.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' })
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, process: { platform: 'win32' }, __dirname: '/app/out/main', Atomics, Int32Array, SharedArrayBuffer, Error,
    require: (id) => id === 'node:worker_threads' ? { Worker } : id === './ocr-protocol' ? { OCR_STATE: { stop: 0, busy: 1 } } : require(id)
  })
  return { ocr: new module.exports.OcrClient('models'), workers }
}

test('the main process never loads ONNX Runtime: OCR runs in a lazily started worker', async () => {
  const { ocr, workers } = clientHarness()
  assert.equal(ocr.expectedProvider(), 'dml')
  assert.equal(workers.length, 0, 'startup must not spawn the OCR thread')
  const loading = ocr.init()
  const lines = ocr.recognize(blank(8, 8))
  assert.equal(workers.length, 1)
  assert.match(workers[0].file, /ocr-worker\.js$/)
  assert.equal(workers[0].options.workerData.modelDir, 'models')
  assert.equal(workers[0].sent.length, 2, 'a selection made while loading is queued in the worker immediately')
  workers[0].reply({ id: workers[0].sent[0].id })
  await loading
  workers[0].reply({ id: workers[0].sent[1].id, lines: [{ id: 1, text: 'hi' }], timing: { det: 3 } })
  assert.equal((await lines)[0].text, 'hi')
  assert.equal(ocr.provider, 'cpu')
  assert.equal(ocr.timing.det, 3)
  for (const file of ['index.ts', 'ocr-client.ts']) {
    const source = readFileSync(new URL(`../src/main/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /import (?!type)[^\n]*from '\.\/ocr(-worker)?'/, `${file} must not run OCR on the main thread`)
  }
})

test('aborting a selection is visible to a busy OCR thread, and a crashed thread is replaced', async () => {
  const { ocr, workers } = clientHarness()
  const ctl = new AbortController()
  const stale = ocr.recognize(blank(8, 8), ctl.signal)
  const { id, cancel } = workers[0].sent[0]
  assert.equal(Atomics.load(cancel, 0), 0)
  ctl.abort()
  assert.equal(Atomics.load(cancel, 0), 1)
  workers[0].reply({ id, lines: [] })
  assert.equal((await stale).length, 0)
  assert.equal((await ocr.recognize(blank(8, 8), ctl.signal)).length, 0)
  assert.equal(workers[0].sent.length, 1, 'an already aborted selection is never sent')

  const failed = ocr.recognize(blank(8, 8))
  workers[0].reply({ id: workers[0].sent[1].id, error: 'bad model' })
  await assert.rejects(failed, /bad model/)

  const waiting = ocr.recognize(blank(8, 8))
  const { state } = workers[0].options.workerData
  Atomics.store(state, 1, 1)
  workers[0].emit('exit', 1)
  assert.equal(Atomics.load(state, 1), 0, 'a dead thread must not delay quitting')
  await assert.rejects(waiting, /exited/)
  const retry = ocr.init()
  assert.equal(workers.length, 2)
  workers[1].reply({ id: workers[1].sent[0].id })
  await retry
})

test('quitting waits for the running native call and starts no new one', async () => {
  const { ocr, workers } = clientHarness()
  ocr.stop() // never loaded: returns immediately
  void ocr.init()
  const { state } = workers[0].options.workerData
  assert.equal(Atomics.load(state, 0), 1, 'the OCR thread sees the shutdown')

  const { code } = transformSync(readFileSync(new URL('../src/main/ocr-worker.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' })
  let native
  runInNewContext(code, { module: { exports: {} }, exports: {}, Atomics, Promise,
    require: (id) => id === 'node:worker_threads' ? { parentPort: new EventEmitter(), workerData: { modelDir: 'models', state } }
      : id === './ocr' ? { PaddleOcr: class { constructor(_dir, guard) { native = guard } } } : { OCR_STATE: { stop: 0, busy: 1 } }
  })
  let ran = 0
  void native(async () => { ran++ })
  await new Promise(setImmediate)
  assert.equal(ran, 0, 'no native call may start while quitting')
  assert.equal(Atomics.load(state, 1), 0, 'a parked thread must not hold up quitting')

  Atomics.store(state, 0, 0)
  let finish
  const op = native(() => new Promise((resolve) => { finish = resolve }))
  assert.equal(Atomics.load(state, 1), 1)
  finish('ok')
  assert.equal(await op, 'ok')
  assert.equal(Atomics.load(state, 1), 0)
})

test('idle release() and concurrent init() serialize native calls, and partial DML create cleans up det', async () => {
  const events = []
  let inNative = 0
  let overlapNative = 0
  let finishRelease
  let failDmlRec = false
  let released = 0
  class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }) } }
  const ort = {
    Tensor,
    InferenceSession: {
      create: async (file, options) => {
        const name = file.endsWith('det.onnx') ? 'det' : 'rec'
        const ep = options.executionProviders[0]
        events.push(`create:${ep}:${name}`)
        if (failDmlRec && ep === 'dml' && name === 'rec') throw new Error('DirectML rec failed')
        return {
          outputNames: name === 'det' ? ['prob'] : ['best_idx'],
          release: async () => {
            released++
            events.push(`release:${ep}:${name}`)
            if (finishRelease) {
              const wait = finishRelease
              finishRelease = null
              await wait
            }
          },
          run: async ({ x }) => name === 'det'
            ? { prob: { data: new Float32Array(x.dims[2] * x.dims[3]) } }
            : { best_idx: { dims: [x.dims[0], 1], data: new BigInt64Array(x.dims[0]) }, best_prob: { data: new Float32Array(x.dims[0]) } }
        }
      }
    }
  }
  const { code } = transformSync(readFileSync(new URL('../src/main/ocr.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' })
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, process: { platform: 'win32' }, performance,
    require: (id) => id === 'onnxruntime-node' ? ort : id === 'node:fs' ? { readFileSync: () => '中\n文\n' } : id === './ocr-vertical' ? { unfoldVertical } : require(id)
  })
  const guard = async (op) => {
    if (inNative++) overlapNative++
    try { return await op() } finally { inNative-- }
  }

  // 1. Concurrent release() + init() must not overlap native calls
  const ocr = new module.exports.PaddleOcr('models', guard)
  await ocr.recognize(blank(320, 120))
  let unblockRelease
  finishRelease = new Promise((resolve) => { unblockRelease = resolve })
  const rel = ocr.release()
  const reinit = ocr.init()
  await new Promise(setImmediate)
  assert.equal(events.filter((e) => e.startsWith('create:')).length, 2, 'init() must wait for in-flight release() before creating sessions')
  unblockRelease()
  await Promise.all([rel, reinit])
  assert.equal(overlapNative, 0, 'native release() and init() must never overlap')
  assert.equal(events.filter((e) => e.startsWith('create:')).length, 4)

  // 2. If rec.onnx fails on DirectML after det.onnx succeeded, det must be released before CPU fallback
  events.length = 0
  released = 0
  failDmlRec = true
  const fallbackOcr = new module.exports.PaddleOcr('models', guard)
  await fallbackOcr.recognize(blank(320, 120))
  assert.equal(fallbackOcr.provider, 'cpu')
  assert.equal(released, 1, 'partial DirectML det session must be released on rec failure')
  assert.deepEqual(events, ['create:dml:det', 'create:dml:rec', 'release:dml:det', 'create:cpu:det', 'create:cpu:rec'])

  // 3. Quitting right after det.onnx loads must park before creating rec.onnx
  const state = new Int32Array(new SharedArrayBuffer(8))
  const workerCode = transformSync(readFileSync(new URL('../src/main/ocr-worker.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code
  let workerGuard
  runInNewContext(workerCode, { module: { exports: {} }, exports: {}, Atomics, Promise,
    require: (id) => id === 'node:worker_threads' ? { parentPort: new EventEmitter(), workerData: { modelDir: 'models', state } }
      : id === './ocr' ? { PaddleOcr: class { constructor(_dir, g) { workerGuard = g } } } : { OCR_STATE: { stop: 0, busy: 1 } }
  })
  events.length = 0
  failDmlRec = false
  const stoppingOcr = new module.exports.PaddleOcr('models', async (op) => {
    const out = await workerGuard(op)
    if (events.includes('create:dml:det')) Atomics.store(state, 0, 1)
    return out
  })
  void stoppingOcr.init()
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(events, ['create:dml:det'], 'quitting after det loads must not start creating rec')
  assert.equal(Atomics.load(state, 1), 0)
})

test('check-win-package isolates probeOcrWorker in a process without main-thread onnxruntime-node', () => {
  const pkg = readFileSync(new URL('../scripts/check-win-package.cjs', import.meta.url), 'utf8')
  assert.match(pkg, /runAsNode\(root,\s*'probe'\)\s*\|\|\s*runAsNode\(root,\s*'probeOcrWorker'\)/)
  assert.match(pkg, /require\.cache[\s\S]*onnxruntime/)
})

