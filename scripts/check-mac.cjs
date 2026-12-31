// 在真实 Electron / macOS 进程中验证原生依赖和本地 OCR，不申请权限、不调用翻译服务。
// node_modules/.bin/electron scripts/check-mac.cjs
const assert = require('node:assert/strict')
const { join, resolve } = require('node:path')
const { runInThisContext } = require('node:vm')
const { app, nativeImage, screen, systemPreferences } = require('electron')
const { buildSync } = require('esbuild')

const root = join(__dirname, '..')
app.setPath('userData', join(app.getPath('temp'), 'lavatrans-mac-native-check'))

app.whenReady().then(async () => {
  assert.equal(process.platform, 'darwin', '此检查需要在 Mac 上运行')
  assert.equal(process.arch, 'arm64', '当前 Mac 版需要 arm64 Electron')
  const { Monitor } = require('node-screenshots')
  const monitors = Monitor.all()
  const displays = screen.getAllDisplays()
  assert.ok(displays.length > 0, '没有连接的显示器')
  for (const display of displays) {
    assert.ok(monitors.some((m) => m.id() === display.id), `原生截图库缺少显示器 ${display.id}`)
  }
  const koffi = require('koffi')
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
  const canListen = cg.func('bool CGPreflightListenEventAccess()')
  // 仅解析函数，避免在自动检查中弹出授权或读取按键。
  cg.func('bool CGEventSourceKeyState(int stateID, uint16_t key)')
  cg.func('bool CGEventSourceButtonState(int stateID, uint32_t button)')
  cg.func('bool CGRequestScreenCaptureAccess()')

  const dylibPath = join(root, 'resources/mac/liblavacapture.dylib')
  const capLib = koffi.load(dylibPath)
  const selfTest = capLib.func('int32_t lava_mac_self_test()')
  const listWins = capLib.func('int32_t lava_mac_list_windows(int32_t self_pid, _Out_ int32_t *out_rects, int32_t max_windows)')
  capLib.func('void lava_mac_warm()')
  capLib.func('void lava_mac_end_session(uint32_t session_id)')
  capLib.func('int32_t lava_mac_capture_display(uint32_t display_id, uint32_t session_id, double bx, double by, double bw, double bh, int32_t tw, int32_t th, _Out_ uint8_t *out_rgba, size_t out_cap, _Out_ int32_t *out_wh)')
  capLib.func('int32_t lava_mac_capture_region(uint32_t display_id, uint32_t session_id, int32_t self_pid, double rx, double ry, double rw, double rh, int32_t tw, int32_t th, _Out_ uint8_t *out_rgba, size_t out_cap, _Out_ int32_t *out_wh)')
  const selfTestRc = selfTest()
  assert.equal(selfTestRc, 0, `liblavacapture 自测失败: rc=${selfTestRc}`)
  const rectBuf = new Int32Array(256 * 4)
  const tWin0 = performance.now()
  const winCount = listWins(process.pid, rectBuf, 256)
  const winEnumMs = +(performance.now() - tWin0).toFixed(2)
  assert.ok(winCount >= 0, `lava_mac_list_windows 失败: ${winCount}`)

  console.log('[mac] native dependencies OK', JSON.stringify({
    electron: process.versions.electron,
    arch: process.arch,
    displays: displays.map((d) => ({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor })),
    screenPermission: systemPreferences.getMediaAccessStatus('screen'),
    inputMonitoring: canListen(),
    macCaptureSelfTest: 'OK',
    macWindowCount: winCount,
    macWindowEnumMs: winEnumMs
  }))

  const code = buildSync({ entryPoints: [join(root, 'src/main/ocr.ts')], bundle: true,
    write: false, platform: 'node', packages: 'external', format: 'cjs', target: 'node22'
  }).outputFiles[0].text
  const mod = { exports: {} }
  // ONNX Runtime 会检查 TypedArray 的构造函数，必须与原生库处在同一个 JS realm。
  runInThisContext(`(function(require, module, exports) { ${code}\n})`, { filename: 'ocr.ts' })(require, mod, mod.exports)
  const ocr = new mod.exports.PaddleOcr(join(root, 'resources/models'))
  const customImage = process.argv[2]
  const image = nativeImage.createFromPath(customImage ? resolve(customImage) : join(root, 'resources/test.png'))
  assert.ok(!image.isEmpty(), '缺少 OCR 测试图片')
  const { width, height } = image.getSize()
  const bgra = image.toBitmap()
  const data = new Uint8Array(bgra.length)
  for (let i = 0; i < bgra.length; i += 4) {
    data[i] = bgra[i + 2]
    data[i + 1] = bgra[i + 1]
    data[i + 2] = bgra[i]
    data[i + 3] = bgra[i + 3]
  }
  const start = performance.now()
  await ocr.init()
  const initMs = Math.round(performance.now() - start)
  const samples = []
  let lines
  for (let i = 0; i < 3; i++) {
    lines = await ocr.recognize({ data, width, height })
    samples.push({ ...ocr.timing })
  }
  assert.equal(ocr.provider, 'cpu')
  if (!customImage) assert.match(lines.map((line) => line.text).join(' '), /Good morning/i)
  else assert.ok(lines.some((line) => line.text.trim()), '图片未识别出文字')
  for (const { box } of lines) {
    assert.ok(box.x >= 0 && box.y >= 0 && box.w > 0 && box.h > 0)
    assert.ok(box.x + box.w <= width && box.y + box.h <= height)
  }
  console.log('[mac] real OCR OK', JSON.stringify({ provider: ocr.provider, width, height, initMs, samples, lines }))
  const { spawnSync } = require('node:child_process')
  const llamaBin = join(root, 'resources/llama/llama-server')
  const llamaRes = spawnSync(llamaBin, ['--version'], { cwd: join(root, 'resources/llama'), encoding: 'utf8', timeout: 15_000 })
  assert.equal(llamaRes.status, 0, `llama-server --version failed: ${llamaRes.stderr || llamaRes.error}`)
  console.log('[mac] bundled llama-server OK:', (llamaRes.stdout || llamaRes.stderr).trim().split('\n')[0])
  app.exit(0)
}).catch((error) => {
  console.error('[mac] native check failed', error)
  app.exit(1)
})
