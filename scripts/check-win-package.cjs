// Run against a built Windows directory, using its own Electron and native modules.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { readdirSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join, resolve, toNamespacedPath } = require('node:path')
const { Worker } = require('node:worker_threads')

/** The app only runs OCR on this packaged thread; run in a clean process where the main thread never loaded ORT. */
async function probeOcrWorker(root) {
  assert.equal(
    Object.keys(require.cache).some((file) => /onnxruntime/i.test(file)),
    false,
    'probeOcrWorker must run before onnxruntime-node is loaded on the main thread'
  )
  const state = new Int32Array(new SharedArrayBuffer(8))
  const worker = new Worker(join(root, 'resources/app.asar/out/main/ocr-worker.js'), {
    workerData: { modelDir: join(root, 'resources/models'), state }
  })
  const [width, height] = [320, 120]
  const reply = await new Promise((done, fail) => {
    worker.once('message', done)
    worker.once('error', fail)
    worker.once('exit', (code) => fail(new Error(`OCR worker exited (${code})`)))
    worker.postMessage({ id: 1, img: { data: new Uint8Array(width * height * 4).fill(255), width, height } })
  })
  assert.equal(reply.error, undefined, `OCR worker failed: ${reply.error}`)
  assert.ok(Array.isArray(reply.lines))
  Atomics.store(state, 0, 1)
  Atomics.wait(state, 1, 1, 10_000)
  worker.unref() // leave it loaded: quitting the app must be clean too
  console.log(`[package] OCR worker thread OK (${reply.provider})`)
}

function verifyAsarBundleRequires(asarRoot) {
  const outRoot = join(asarRoot, 'out')
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.name.endsWith('.js') || ent.name.endsWith('.cjs')) {
        const code = require('node:fs').readFileSync(full, 'utf8')
        const fileReq = createRequire(full)
        const re = /\brequire\((['"])([^'"]+)\1\)/g
        for (const m of code.matchAll(re)) {
          const spec = m[2]
          if (spec === 'electron') continue
          const resolved = fileReq.resolve(spec)
          assert.ok(resolved, `Unresolved require(${spec}) in ${full}`)
        }
      }
    }
  }
  walk(outRoot)
  console.log('[package] All app.asar/out require() specifiers resolved OK')
}

async function probe(root) {
  const asarRoot = join(root, 'resources/app.asar')
  verifyAsarBundleRequires(asarRoot)
  const r = createRequire(join(asarRoot, 'package.json'))
  const ort = r('onnxruntime-node')
  r('node-screenshots')
  const koffi = r('koffi')
  const kernel = koffi.load('kernel32.dll')
  const user32 = koffi.load('user32.dll')
  const dwmapi = koffi.load('dwmapi.dll')
  const getTopWindow = user32.func('intptr_t __stdcall GetTopWindow(intptr_t hWnd)')
  const getWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t hWnd, uint32_t uCmd)')
  const dwmGetAttr = dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(intptr_t hwnd, uint32_t dwAttribute, _Out_ int32_t *pvAttribute, uint32_t cbAttribute)')
  const topHwnd = Number(getTopWindow(0))
  assert.ok(Number.isFinite(topHwnd), 'GetTopWindow failed')
  if (topHwnd) {
    const cloaked = new Int32Array(1)
    const rect = new Int32Array(4)
    dwmGetAttr(topHwnd, 14, cloaked, 4)
    dwmGetAttr(topHwnd, 9, rect, 16)
    void getWindow(topHwnd, 2)
  }
  console.log(`[package] Win32/DWM window enumeration bindings OK (topHwnd=${topHwnd})`)
  const handle = kernel.func('void * __stdcall GetModuleHandleW(str16 name)')
  const fileName = kernel.func('uint32_t __stdcall GetModuleFileNameW(void *module, void *buffer, uint32_t size)')
  const bin = join(root, 'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin')
  const nativeDirs = readdirSync(bin).filter((name) => name.startsWith('napi-v')).map((name) => join(bin, name, 'win32/x64'))
  const normalize = (file) => toNamespacedPath(resolve(file)).toLowerCase()
  for (const name of ['msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_atomic_wait.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']) {
    const module = handle(name)
    assert.ok(module, `not loaded: ${name}`)
    const buffer = Buffer.alloc(65536)
    const len = fileName(module, buffer, buffer.length / 2)
    assert.ok(len > 0 && len < buffer.length / 2, `cannot resolve loaded DLL: ${name}`)
    const file = buffer.subarray(0, len * 2).toString('utf16le')
    assert.ok([root, ...nativeDirs].some((dir) => normalize(file) === normalize(join(dir, name))), `using external runtime: ${file}`)
    console.log(`[package] ${name}: bundled runtime loaded`)
  }
  for (const [name, dims] of [['det', [1, 3, 64, 64]], ['rec', [1, 3, 48, 320]]]) {
    const session = await ort.InferenceSession.create(join(root, 'resources/models', `${name}.onnx`), { executionProviders: ['cpu'] })
    try {
      const result = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', new Float32Array(dims.reduce((a, b) => a * b)), dims) })
      assert.ok(Object.keys(result).length > 0)
      console.log(`[package] ${name}: CPU inference OK`)
    } finally { await session.release() }
  }
  const llamaExe = join(root, 'resources/llama/llama-server.exe')
  const llamaRes = spawnSync(llamaExe, ['--version'], { cwd: join(root, 'resources/llama'), encoding: 'utf8', timeout: 15_000, windowsHide: true })
  assert.equal(llamaRes.status, 0, `llama-server.exe --version failed: ${llamaRes.stderr || llamaRes.error}`)
  console.log(`[package] llama-server.exe OK: ${(llamaRes.stdout || llamaRes.stderr).trim().split('\n')[0]}`)
  console.log('[package] Native modules and app-local VC++ runtime OK')
}

function runAsNode(root, fn) {
  const code = `require(${JSON.stringify(__filename)}).${fn}(${JSON.stringify(root)}).catch(e => { console.error(e); process.exitCode = 1 })`
  const result = spawnSync(join(root, 'LavaTranslate.exe'), ['-e', code], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000, windowsHide: true
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) console.error(result.error)
  return result.status ?? 1
}

module.exports = { probe, probeOcrWorker }
if (require.main === module) {
  assert.equal(process.platform, 'win32', 'This check requires Windows.')
  const root = resolve(process.argv[2] ?? 'dist/win-unpacked')
  require('./windows-runtime.cjs').verifyRuntime(root)
  const status = runAsNode(root, 'probe') || runAsNode(root, 'probeOcrWorker')
  process.exitCode = status
}
