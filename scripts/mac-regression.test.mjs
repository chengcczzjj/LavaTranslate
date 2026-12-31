// 在 Windows / Mac 都可运行：加载真实业务模块，仅替换操作系统边界。
// 这些测试验证平台分支和异步流程，不声称验证 macOS 原生 API 的实际行为。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { transformSync } from 'esbuild'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const noop = () => {}
const flush = () => new Promise(setImmediate)
const plain = (value) => JSON.parse(JSON.stringify(value))
function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}
function loadTs(file, mocks = {}, globals = {}) {
  const filename = resolve(root, file)
  const { code } = transformSync(readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' })
  const module = { exports: {} }
  runInNewContext(code, {
    module, exports: module.exports, __dirname: dirname(filename), Buffer, console,
    process: { platform: 'darwin', pid: 42, env: {}, on: noop },
    setTimeout: () => 1, clearTimeout: noop,
    require: (id) => {
      if (Object.hasOwn(mocks, id)) return mocks[id]
      if (id.startsWith('node:')) return require(id)
      throw new Error(`Unmocked dependency: ${id}`)
    },
    ...globals
  }, { filename })
  return module.exports
}

function permissionHarness({ status = 'denied', allowRequest = false, canListen = false, platform = 'darwin', broken = false } = {}) {
  const calls = { loads: 0, capture: 0, listen: 0, dialogs: 0, keys: [], opened: [] }
  const module = loadTs('src/main/macos.ts', {
    electron: {
      app: { isPackaged: true, getLoginItemSettings: () => ({ openAtLogin: false }) },
      systemPreferences: { getMediaAccessStatus: () => status },
      dialog: { showMessageBox: async () => { calls.dialogs++; return { response: 1 } } },
      shell: { openExternal: async (url) => { calls.opened.push(url) } }
    },
    koffi: { load: () => {
      calls.loads++
      if (broken) throw new Error('framework unavailable')
      return { func: (signature) => {
        if (signature.includes('CGRequestScreenCaptureAccess')) return () => {
          calls.capture++
          if (allowRequest) status = 'granted'
          return allowRequest
        }
        if (signature.includes('CGPreflightListenEventAccess')) return () => canListen
        if (signature.includes('CGRequestListenEventAccess')) return () => { calls.listen++; return false }
        if (signature.includes('CGEventSourceKeyState')) return (source, key) => { calls.keys.push([source, key]); return true }
        throw new Error(signature)
      } }
    } },
    './i18n': { uiLang: () => 'zh-Hans' }
  }, { process: { platform }, console: { error: noop } })
  return { module, calls }
}

test('first-time screen permission reported as denied still requests native access', async () => {
  const { module, calls } = permissionHarness({ allowRequest: true })
  assert.equal(await module.ensureScreenCapture(), true)
  assert.equal(calls.capture, 1)
  assert.equal(calls.dialogs, 0)
})
test('refused permission returns false and explains how to grant access', async () => {
  const { module, calls } = permissionHarness()
  assert.equal(await module.ensureScreenCapture(), false)
  assert.equal(calls.capture, 1)
  assert.equal(calls.dialogs, 1)
})
test('granted screen permission does not request input monitoring or load Quartz', async () => {
  const { module, calls } = permissionHarness({ status: 'granted' })
  assert.equal(await module.ensureScreenCapture(), true)
  assert.equal(calls.loads, 0)
  assert.equal(calls.listen, 0)
})
test('Windows does not load the macOS framework or prompt for Mac permissions', async () => {
  const { module, calls } = permissionHarness({ platform: 'win32' })
  assert.equal(await module.ensureScreenCapture(), true)
  assert.equal(await module.ensureKeyMonitoring(), true)
  assert.equal(module.macSpaceDown(), null)
  assert.equal(calls.loads, 0)
  assert.equal(calls.dialogs, 0)
})
test('space monitoring reads only the hardware Space key after permission is granted', () => {
  const denied = permissionHarness()
  assert.equal(denied.module.macSpaceDown(), null)
  assert.equal(denied.calls.keys.length, 0)
  const allowed = permissionHarness({ canListen: true })
  assert.equal(allowed.module.macSpaceDown(), true)
  assert.deepEqual(allowed.calls.keys, [[1, 49]])
})
test('missing native framework fails closed with permission guidance', async () => {
  const { module, calls } = permissionHarness({ broken: true })
  assert.equal(await module.ensureScreenCapture(), false)
  assert.equal(module.macSpaceDown(), null)
  assert.equal(calls.loads, 1)
})

test('macOS capture matches display IDs, scales Retina windows, and excludes its own windows', async () => {
  const displays = [
    { id: 11, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 },
    { id: 22, bounds: { x: -1000, y: 0, width: 1000, height: 800 }, scaleFactor: 1 }
  ]
  const copies = []
  const monitor = (id, x, scale) => ({
    id: () => id, x: () => x, y: () => 0, width: () => 1000, height: () => 800,
    captureImage: async () => ({ width: 1000 * scale, height: 800 * scale, toRaw: async (copy) => { copies.push(copy); return Buffer.alloc(4) } })
  })
  const window = (id, pid) => ({ id: () => id, pid: () => pid, isMinimized: () => false,
    x: () => 50, y: () => 40, width: () => 200, height: () => 100, z: () => id })
  const { captureAll } = loadTs('src/main/capture.ts', {
    electron: { screen: {
      getAllDisplays: () => displays,
      dipToScreenRect: () => assert.fail('Windows-only API called on Mac')
    } },
    'node-screenshots': { Monitor: { all: () => [monitor(22, -1000, 1), monitor(11, 0, 2)] }, Window: { all: () => [window(1, 99), window(2, 42)] } },
    './capture-geometry': loadTs('src/main/capture-geometry.ts'),
    './winapi': { listWindowsWin32: () => null }
  })
  const caps = await captureAll()
  assert.deepEqual(plain(caps.map((c) => c.width)), [2000, 1000])
  assert.deepEqual(plain(caps[0].windows), [{ x: 100, y: 80, w: 400, h: 200 }])
  assert.equal(caps[1].windows.length, 0)
  assert.deepEqual(copies, [true, true])
})

function captureHarness(permission, capture) {
  const ipc = new EventEmitter()
  ipc.handle = noop
  const frames = []
  const display = { id: 11, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 1 }
  const cap = { display, width: 1000, height: 800, scale: 1, rgba: Buffer.alloc(4), windows: [] }
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = { send: (channel, value) => { if (channel === 'overlay:frame') frames.push(value) }, on: noop } }
    setAlwaysOnTop() {}
    setMenu() {}
    setBounds() {}
    loadFile() {}
    isVisible() { return false }
  }
  loadTs('src/main/index.ts', {
    electron: {
      app: { isPackaged: false, requestSingleInstanceLock: () => true, on: noop, whenReady: () => new Promise(noop) },
      ipcMain: ipc, nativeTheme: { on: noop }, BrowserWindow: Window,
      screen: { getAllDisplays: () => [display], getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => display }
    },
    '../shared/types': {}, './capture': { captureAll: capture }, './credentials': {}, '../core/detect': {}, '../core/lang': {},
    '../shared/pin': loadTs('src/shared/pin.ts'),
    '../shared/quick': loadTs('src/shared/quick.ts'),
    '../core/platform': { setPlatform: noop }, './ocr-client': { OcrClient: class {} }, './ocr-language': {}, './pricing': {}, './updater': {},
    './settings': { settings: { get: () => ({ hotkey: 'Command+Shift+2' }) } },
    './offline-survey': { submitOfflineVote: noop }, '../shared/mac-update': { macUpdateText: noop },
    './i18n': { t: (key) => key }, '../shared/i18n': {}, '../shared/hotkeys': {}, './win-space': { WinSpaceHotkey: class {} }, './winapi': {}, './secrets': { secretLocked: () => false },
    './macos': { isMac: true, configureMacOverlay: noop, ensureScreenCapture: permission },
    './local-model': { LocalModelManager: class { getState() { return { engineReady: true, ready: false, loaded: false, totalBytes: 1348432160, downloadedBytes: 0, percent: 0, speedBytesPerSec: 0, phase: 'idle' } } unload() {} dispose() {} } },
    '../core/translator': {}, './chatgpt': {}, './devtest': {}, './diagnostics': { logError: noop }
  })
  return { ipc, frames, cap }
}
test('a screenshot completed after closing the overlay must not reopen it', async () => {
  const pending = deferred()
  const h = captureHarness(async () => true, () => pending.promise)
  h.ipc.emit('capture:start')
  await flush()
  h.ipc.emit('overlay:close')
  pending.resolve([h.cap])
  await flush()
  assert.equal(h.frames.length, 0)
})
test('an old permission denial cannot cancel a newer screenshot session', async () => {
  const permission = deferred(), shot = deferred()
  let requests = 0
  const h = captureHarness(() => ++requests === 1 ? permission.promise : Promise.resolve(true), () => shot.promise)
  h.ipc.emit('capture:start')
  await flush()
  h.ipc.emit('overlay:close')
  h.ipc.emit('capture:start')
  await flush()
  permission.resolve(false)
  await flush()
  shot.resolve([h.cap])
  await flush()
  assert.equal(h.frames.length, 1)
})
test('an old failed capture cannot reset a new capture in progress', async () => {
  const old = deferred(), latest = deferred()
  let requests = 0
  const h = captureHarness(async () => true, () => ++requests === 1 ? old.promise : latest.promise)
  h.ipc.emit('capture:start')
  await flush()
  h.ipc.emit('overlay:close')
  h.ipc.emit('capture:start')
  await flush()
  old.reject(new Error('old capture failed'))
  await flush()
  latest.resolve([h.cap])
  await flush()
  assert.equal(h.frames.length, 1)
})

test('Command shortcuts apply only on Mac; Ctrl stays supported on both platforms', () => {
  const mac = loadTs('src/renderer/src/lib/desktop.ts', {}, { navigator: { platform: 'MacIntel' } })
  const win = loadTs('src/renderer/src/lib/desktop.ts', {}, { navigator: { platform: 'Win32' } })
  assert.equal(mac.primaryModifier({ metaKey: true, ctrlKey: false }), true)
  assert.equal(win.primaryModifier({ metaKey: true, ctrlKey: false }), false)
  assert.equal(mac.primaryModifier({ metaKey: false, ctrlKey: true }), true)
  assert.equal(win.primaryModifier({ metaKey: false, ctrlKey: true }), true)
  assert.equal(mac.shortcutLabel('Ctrl Shift C / Alt C'), 'Cmd Shift C / Option C')
})

test('each platform packages its own OCR runtime and screenshot native dependency', async () => {
  const { doMergeConfigs } = require('app-builder-lib/out/util/config/config.js')
  const config = doMergeConfigs([JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).build])
  const { getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher.js')
  const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js')
  const { DebugLogger } = require('builder-util')
  const debugLogger = new DebugLogger(false)
  await validateConfiguration(config, debugLogger)
  const filter = (platform) => getNodeModuleFileMatcher(root, resolve(root, 'dist'), (s) => s, config[platform], { config, debugLogger }).createFilter()
  const mac = filter('mac'), win = filter('win')
  const file = (filter, path) => filter(resolve(root, 'node_modules', path), { isDirectory: () => false })
  const macOrt = 'onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node'
  const winOrt = 'onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node'
  assert.equal(file(mac, macOrt), true)
  assert.equal(file(mac, winOrt), false)
  assert.equal(file(win, winOrt), true)
  assert.equal(file(win, macOrt), false)
  assert.equal(file(mac, 'node-screenshots-darwin-arm64/node-screenshots.darwin-arm64.node'), true)
  assert.equal(file(mac, '@koromix/koffi-darwin-arm64/koffi.node'), true)
})

test('normalized Windows and Mac package rules exclude development data and old installers', () => {
  const { doMergeConfigs } = require('app-builder-lib/out/util/config/config.js')
  const { getMainFileMatchers } = require('app-builder-lib/out/fileMatcher.js')
  const { DebugLogger } = require('builder-util')
  for (const platform of ['win', 'mac']) {
    const config = doMergeConfigs([JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).build])
    const output = resolve(root, 'dist/windows-layout-test')
    const info = { config, projectDir: root, buildResourcesDir: 'build', debugLogger: new DebugLogger(false), isPrepackedAppAsar: false }
    const matchers = getMainFileMatchers(root, output, (s) => s, config[platform], { info }, output, false)
    const filters = matchers.map((m) => m.createFilter())
    const includes = (path) => filters.some((filter) => filter(resolve(root, path), { isDirectory: () => false }))
    for (const path of ['package.json', 'out/main/index.js', 'out/preload/index.js', 'out/renderer/overlay.html', 'out/renderer/quick.html', 'out/renderer/assets/desktop.js']) {
      assert.equal(includes(path), true, `${platform}: missing ${path}`)
    }
    for (const path of ['.scratch/debug.log', '.scratch/settings.json', 'android/keystore.properties', 'dist/old-installer.exe', 'src/main/index.ts', 'scripts/check-layout.mjs', 'out/mobile/overlay.html']) {
      assert.equal(includes(path), false, `${platform}: unexpected ${path}`)
    }
  }
})

test('Mac settings links use a fixed allowlist and status checks do not request permissions', async () => {
  const { module, calls } = permissionHarness({ status: 'granted', canListen: true })
  assert.deepEqual(plain(module.macSettingsStatus()), { screen: true, input: true, launchAtLogin: false })
  for (const pane of ['screen', 'input', 'login', 'keyboard', '__proto__', 'https://example.com']) await module.openMacSettings(pane)
  assert.deepEqual(calls.opened, [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
    'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
    'x-apple.systempreferences:com.apple.Keyboard-Settings.extension'
  ])
  assert.equal(calls.capture + calls.listen + calls.dialogs, 0)
})

test('Mac credentials never access Keychain and old encrypted values remain masked', () => {
  const secrets = loadTs('src/main/secrets.ts', { electron: { safeStorage: new Proxy({}, {
    get: () => assert.fail('Mac must not access Keychain')
  }) } })
  assert.equal(secrets.encryptSecret('fixture-key'), 'fixture-key')
  assert.equal(secrets.decryptSecret('fixture-key'), 'fixture-key')
  assert.equal(secrets.maskSecret('fixture-key'), '•••• -key')
  assert.equal(secrets.secretLocked('fixture-key'), false)
  assert.equal(secrets.encryptSecret('enc:ZmFrZQ=='), 'enc:ZmFrZQ==')
  assert.equal(secrets.secretLocked('enc:ZmFrZQ=='), true)
  assert.equal(secrets.decryptSecret('enc:ZmFrZQ=='), '')
  assert.equal(secrets.maskSecret('enc:ZmFrZQ=='), '••••')
})

test('Mac settings save and reload local keys with owner-only permissions, preserving unrelated preferences', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'lava-local-key-'))
  const config = { provider: 'deepseek', hotkey: 'Alt+Space', providers: { deepseek: { key: 'enc:ZmFrZQ==', baseUrl: '', model: 'fixture' } } }
  const filename = resolve(dir, 'settings.json')
  writeFileSync(filename, JSON.stringify(config), { mode: 0o644 })
  const secrets = loadTs('src/main/secrets.ts', { electron: { safeStorage: new Proxy({}, {
    get: () => assert.fail('Mac settings must not access Keychain')
  }) } })
  const load = () => loadTs('src/main/settings.ts', {
    electron: { app: { getPath: () => dir } },
    '../shared/types': { DEFAULT_SETTINGS: config }, './secrets': secrets
  }).settings
  try {
    const settings = load()
    settings.load()
    // Windows chmod cannot represent POSIX owner-only permissions; still exercise save/reload here.
    if (process.platform !== 'win32') assert.equal(statSync(filename).mode & 0o777, 0o600)
    settings.update({ providers: { deepseek: { key: '••••', model: 'new-model' } } })
    assert.equal(settings.get().providers.deepseek.key, config.providers.deepseek.key)
    // Even a pre-existing temporary file with broad permissions must be tightened.
    writeFileSync(filename + '.tmp', '', { mode: 0o644 })
    chmodSync(filename + '.tmp', 0o644)
    settings.update({ providers: { deepseek: { key: 'new-fixture-key' } } })
    if (process.platform !== 'win32') assert.equal(statSync(filename).mode & 0o777, 0o600)
    const reopened = load()
    reopened.load()
    assert.equal(reopened.get().providers.deepseek.key, 'new-fixture-key')
    assert.equal(reopened.get().providers.deepseek.model, 'new-model')
    assert.equal(reopened.get().hotkey, 'Alt+Space')
    assert.equal(reopened.public().providers.deepseek.key, '•••• -key')
    reopened.update({ providers: { deepseek: { key: '' } } })
    const cleared = load()
    cleared.load()
    assert.equal(cleared.get().providers.deepseek.key, '')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Windows credential storage retains its existing encryption behavior', () => {
  const secrets = loadTs('src/main/secrets.ts', { electron: { safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString()
  } } }, { process: { platform: 'win32' } })
  const stored = secrets.encryptSecret('fixture-key')
  assert.match(stored, /^enc:/)
  assert.equal(secrets.decryptSecret(stored), 'fixture-key')
  assert.equal(secrets.secretLocked(stored), false)
})

test('hotkey migration changes only the old default on its own platform and persists it', () => {
  const types = loadTs('src/shared/types.ts', { './providers': {} })
  for (const [platform, previous, expected] of [
    ['win32', null, 'Super+Space'], ['win32', 'Alt+Q', 'Super+Space'],
    ['win32', 'Ctrl+Shift+Z', 'Ctrl+Shift+Z'], ['win32', 'Command+Shift+2', 'Command+Shift+2'],
    ['darwin', null, 'Alt+Space'], ['darwin', 'Command+Shift+2', 'Alt+Space'],
    ['darwin', 'Alt+Q', 'Alt+Q'], ['darwin', 'Ctrl+Shift+Z', 'Ctrl+Shift+Z']
  ]) {
    let saved = previous === null ? null : JSON.stringify({ ...types.DEFAULT_SETTINGS, hotkey: previous, targetLang: 'ja' })
    let writes = 0
    const load = () => loadTs('src/main/settings.ts', {
      electron: { app: { getPath: () => '/fixture' } }, '../shared/types': types,
      './secrets': { encryptSecret: (s) => s },
      'node:fs': {
        mkdirSync: noop, chmodSync: noop, existsSync: () => saved !== null,
        readFileSync: () => saved, renameSync: noop,
        writeFileSync: (_path, content) => { saved = content; writes++ }
      }
    }, { process: { platform } }).settings
    assert.equal(load().load().hotkey, expected)
    assert.equal(writes, previous !== null && previous !== expected ? 1 : 0)
    if (previous !== null) {
      const reopened = load().load()
      assert.equal(reopened.hotkey, expected)
      assert.equal(reopened.targetLang, 'ja')
    }
  }
})

test('saved shortcut labels localize Windows keys and preserve Mac Control versus Command', () => {
  const mac = loadTs('src/shared/i18n/mac.ts', { './index': {} })
  const { acceleratorLabel } = loadTs('src/shared/hotkeys.ts', { './i18n/mac': mac })
  assert.equal(acceleratorLabel('Super+Space', 'win32', 'zh-Hans'), 'Win + 空格')
  assert.equal(acceleratorLabel('Super+Space', 'win32', 'en'), 'Win + Space')
  assert.equal(acceleratorLabel('Super+Space', 'win32', 'zh-Hant'), 'Win + 空白鍵')
  assert.equal(acceleratorLabel('Ctrl+Shift+Z', 'win32', 'zh-Hans'), 'Ctrl + Shift + Z')
  assert.equal(acceleratorLabel('Alt+Space', 'darwin', 'zh-Hans'), '⌥ Option + Space')
  assert.equal(acceleratorLabel('Ctrl+Command+K', 'darwin', 'en'), '⌃ Control + ⌘ Command + K')
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('macOS permission dialog runs before-hook first, tracks modal state, and updates screen permission cache', async () => {
  let status = 'denied'
  const order = []
  const beforeGate = deferred()
  const dialogGate = deferred()
  const macos = loadTs('src/main/macos.ts', {
    electron: {
      app: { isPackaged: true, getLoginItemSettings: () => ({ openAtLogin: false }) },
      systemPreferences: { getMediaAccessStatus: () => status },
      dialog: {
        showMessageBox: async () => {
          order.push('dialog')
          await dialogGate.promise
          return { response: 1 }
        }
      },
      shell: { openExternal: async () => {} }
    },
    koffi: {
      load: () => ({
        func: (signature) => {
          if (signature.includes('CGRequestScreenCaptureAccess')) return () => false
          return () => false
        }
      })
    },
    './i18n': { uiLang: () => 'zh-Hans' }
  }, { process: { platform: 'darwin' }, console: { error: noop } })

  assert.equal(macos.hasScreenCapturePermission(), false)
  assert.equal(macos.isPermissionDialogOpen(), false)
  macos.onBeforePermissionDialog(async () => {
    order.push('before')
    await beforeGate.promise
  })

  const pending = macos.ensureScreenCapture()
  assert.deepEqual(order, ['before'])
  assert.equal(macos.isPermissionDialogOpen(), true)

  beforeGate.resolve()
  await flush()
  assert.deepEqual(order, ['before', 'dialog'])
  assert.equal(macos.isPermissionDialogOpen(), true)

  dialogGate.resolve()
  assert.equal(await pending, false)
  assert.equal(macos.isPermissionDialogOpen(), false)

  status = 'granted'
  assert.equal(macos.hasScreenCapturePermission(), true)
  status = 'denied'
  assert.equal(macos.hasScreenCapturePermission(), true)
})

function macOverlayHarness({ granted = false, displays: customDisplays = null, cursorPoint = { x: 400, y: 300 }, captureImpl = null } = {}) {
  const ipc = new EventEmitter()
  ipc.handle = noop
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    setAppUserModelId: noop,
    commandLine: { appendSwitch: noop },
    getPath: () => '/tmp',
    getVersion: () => '1.4.13',
    getPreferredSystemLanguages: () => ['zh-CN'],
    whenReady: () => Promise.resolve(),
    isReady: () => true,
    focus: noop,
    dock: { setIcon: noop, hide: noop },
    quit: noop
  })
  const powerMonitor = new EventEmitter()
  const display = {
    id: 11,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
    scaleFactor: 2
  }
  const allDisplays = customDisplays ?? [display]
  let curPoint = cursorPoint
  const nearestDisplay = (pt) =>
    allDisplays.find((d) => pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width && pt.y >= d.bounds.y && pt.y < d.bounds.y + d.bounds.height) ??
    allDisplays[0]
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => allDisplays,
    getPrimaryDisplay: () => allDisplays[0],
    getCursorScreenPoint: () => curPoint,
    getDisplayNearestPoint: (pt) => nearestDisplay(pt)
  })
  const windows = []
  const frames = []
  const aotLevels = []
  let nextId = 200
  class FakeWindow extends EventEmitter {
    constructor(opts = {}) {
      super()
      this.id = ++nextId
      this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width ?? 100, height: opts.height ?? 100 }
      this.visible = false
      this.focused = false
      this.opacity = 1
      this.destroyed = false
      this.sent = []
      this.aotLevels = []
      this.setBoundsCalls = 0
      this.showCalls = 0
      this.showInactiveCalls = 0
      this.loadedFile = ''
      this.webContents = {
        id: this.id,
        send: (channel, payload) => {
          this.sent.push([channel, payload])
          if (channel === 'overlay:frame') frames.push(payload)
        },
        on: noop,
        focus: () => { this.focused = true },
        isCrashed: () => false,
        isDestroyed: () => this.destroyed,
        setBackgroundThrottling: noop,
        setIgnoreMenuShortcuts: noop
      }
      windows.push(this)
    }
    setAlwaysOnTop(flag, level) {
      this.aotLevels.push([flag, level])
      aotLevels.push([flag, level])
    }
    setVisibleOnAllWorkspaces() {}
    setMenu() {}
    setBounds(b) { this.setBoundsCalls++; this.bounds = b }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y } }
    getBounds() { return this.bounds }
    setOpacity(v) { this.opacity = v }
    getOpacity() { return this.opacity }
    setIgnoreMouseEvents() {}
    show() { this.showCalls++; this.visible = true }
    showInactive() { this.showInactiveCalls++; this.visible = true }
    hide() { this.visible = false; this.focused = false }
    focus() { this.focused = true }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    isMinimized() { return false }
    restore() {}
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed') }
    loadFile(file) { this.loadedFile = file }
    loadURL(url) { this.loadedFile = url }
  }

  let onHotkey = null
  let beforeDialog = null
  let dialogOpen = false
  let screenRequests = 0
  let captureCalls = 0
  let reportDeniedCalls = 0
  const preloadCalls = []
  const baseSettings = {
    hotkey: 'Alt+Space',
    firstRunDone: true,
    installId: 'mac-test',
    providers: {},
    provider: 'gemini',
    targetLang: 'zh-Hans',
    autoTranslate: true,
    displayMode: 'overlay',
    replyAssist: true,
    replyTone: 'auto'
  }
  const mod = loadTs('src/main/index.ts', {
    electron: {
      app, ipcMain: ipc, powerMonitor, screen,
      BrowserWindow: FakeWindow,
      Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} },
      Menu: { buildFromTemplate: () => ({}), setApplicationMenu: noop },
      nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
      nativeTheme: { on: noop, shouldUseDarkColors: false },
      Notification: { isSupported: () => false },
      globalShortcut: {
        register: (_key, cb) => { onHotkey = cb; return true },
        unregister: noop,
        unregisterAll: noop,
        isRegistered: () => false
      },
      session: { defaultSession: { preconnect: noop } },
      net: { fetch: async () => ({}) },
      clipboard: {}, ClipboardItem: class {}, dialog: {}, shell: {}
    },
    '../shared/types': { LANGUAGES: [{ code: 'zh-Hans', name: '简体中文', native: '简体中文' }], providerInfo: () => ({ id: 'gemini', api: 'chat' }) },
    './capture': {
      captureAll: async (exclude, skipWindows, opts) => {
        captureCalls++
        if (captureImpl) return captureImpl(exclude, skipWindows, opts)
        return allDisplays.map((d) => ({
          display: d,
          width: d.bounds.width * d.scaleFactor,
          height: d.bounds.height * d.scaleFactor,
          scale: d.scaleFactor,
          rgba: Buffer.alloc(4),
          windows: []
        }))
      },
      preloadCapture: (canWarm) => { preloadCalls.push(Boolean(canWarm)) },
      cropRgba: noop,
      rgbaToBgra: noop
    },
    './credentials': { chatgptSession: () => null, findOpenAISources: () => [], resolveProvider: () => null },
    '../core/detect': { detectProvider: noop },
    '../core/lang': { langFor: noop },
    '../core/platform': { setPlatform: noop },
    './ocr-client': { OcrClient: class {} },
    './ocr-language': { matchesTargetLanguage: async () => false },
    './pricing': { refreshPrices: noop, sortByPrice: () => [] },
    './updater': { check: noop, initUpdater: noop, installNow: noop, setAutoUpdate: noop, updateState: () => ({ state: 'idle', version: '1.4.14' }) },
    './settings': { settings: { load: () => baseSettings, get: () => baseSettings, update: () => baseSettings, public: () => baseSettings, onChange: noop } },
    './offline-survey': { submitOfflineVote: noop },
    './secrets': { secretLocked: () => false },
    './i18n': { errorText: String, t: (k) => k, uiLang: () => 'zh-Hans' },
    '../shared/i18n': { langBase: (s) => s, providerName: (s) => s, UI_LANGS: [] },
    './winapi': { focusWindowAt: noop, hwndOf: () => 0, keyDown: () => false, VK_SPACE: 0x20, isTopmost: () => true, promoteOverlay: noop, ensureTopmost: noop },
    './macos': {
      isMac: true,
      configureMacOverlay: noop,
      hasScreenCapturePermission: () => granted,
      ensureScreenCapture: async () => { screenRequests++; return granted },
      reportScreenCaptureDenied: async () => { reportDeniedCalls++ },
      ensureKeyMonitoring: async () => false,
      isPermissionDialogOpen: () => dialogOpen,
      onBeforePermissionDialog: (fn) => { beforeDialog = fn },
      macSpaceDown: () => null,
      macSettingsStatus: () => ({ screen: granted, input: false, launchAtLogin: false }),
      openMacSettings: noop,
      prepareMacPermissions: async () => {},
      resetMacPermission: async () => ({ ok: true })
    },
    '../shared/hotkeys': { acceleratorLabel: (v) => v },
    '../shared/pin': loadTs('src/shared/pin.ts'),
    '../shared/quick': loadTs('src/shared/quick.ts'),
    '../shared/mac-update': { macUpdateText: () => '' },
    './win-space': { WinSpaceHotkey: class { configure() {} async setMode() { return true } async setCaptureSpace() { return true } stop() {} } },
    './local-model': { LocalModelManager: class { state() { return { engineReady: true, ready: false, loaded: false, totalBytes: 1348432160, downloadedBytes: 0, percent: 0, speedBytesPerSec: 0, phase: 'idle' } } createEngine() { return null } unload() {} dispose() {} } },
    '../core/translator': { OpenAIEngine: class {}, TranslateError: Error },
    './chatgpt': { cancelSignIn: noop, listPlanModels: noop, refresh: noop, SignInExpired: Error, signIn: noop },
    './devtest': { fakeModelServer: noop, FixtureEngine: class {}, MockEngine: class {}, runAutotest: noop, runEngineTest: noop, runI18nShots: noop, runPassTest: noop, runReview: noop, runSignInTest: noop },
    './diagnostics': { logError: noop }
  }, { setTimeout, clearTimeout, setInterval, clearInterval })

  return {
    mod,
    ipc,
    windows,
    frames,
    aotLevels,
    preloadCalls,
    pressHotkey: () => onHotkey(),
    setCursor: (pt) => { curPoint = pt },
    beforeDialog: () => beforeDialog?.(),
    setDialogOpen: (open) => { dialogOpen = open },
    getScreenRequests: () => screenRequests,
    getCaptureCalls: () => captureCalls,
    getReportDeniedCalls: () => reportDeniedCalls
  }
}

test('double-pressing hotkey on ungranted Mac opens dedicated compact floating quick window without prompting for screen permission', async () => {
  const h = macOverlayHarness({ granted: false })
  await h.mod.startup
  const overlayWin = h.windows[0]

  h.pressHotkey()
  await sleep(30)
  h.pressHotkey()
  await flush()

  assert.equal(h.frames.length, 0, 'full-screen capture overlay must not receive frames')
  assert.equal(overlayWin.isVisible(), false, 'full-screen capture overlay stays hidden')
  assert.equal(h.windows.length, 2, 'creates a separate compact quick window')
  const quickWin = h.windows[1]
  assert.match(quickWin.loadedFile, /quick\.html$/)
  assert.equal(quickWin.bounds.width, 560 + 24 * 2)
  assert.equal(quickWin.bounds.height, 140 + 16 + 28)
  assert.equal(quickWin.sent.some(([c]) => c === 'quick:show'), true)

  h.ipc.emit('quick:ready', { sender: quickWin.webContents })
  assert.equal(quickWin.isVisible(), true)
  assert.equal(quickWin.isFocused(), true)
  assert.equal(overlayWin.isVisible(), false)
  assert.deepEqual(plain(quickWin.aotLevels.at(-1)), [true, 'floating'])
  assert.equal(quickWin.aotLevels.some(([, level]) => level === 'screen-saver'), false)

  await sleep(460)
  assert.equal(h.getScreenRequests(), 0)
  assert.equal(h.getCaptureCalls(), 0)
})

test('single-pressing hotkey on ungranted Mac defers screen permission prompt past the double-press window', async () => {
  const h = macOverlayHarness({ granted: false })
  await h.mod.startup

  h.pressHotkey()
  await sleep(200)
  assert.equal(h.getScreenRequests(), 0)

  await sleep(280)
  assert.equal(h.getScreenRequests(), 1)
})

test('Mac compact quick window stays floating on blur, re-focuses on repeat double-press, and closes cleanly on quick:close', async () => {
  const h = macOverlayHarness({ granted: false })
  await h.mod.startup

  h.pressHotkey()
  h.pressHotkey()
  await flush()
  const quickWin = h.windows[1]
  h.ipc.emit('quick:ready', { sender: quickWin.webContents })
  assert.equal(quickWin.isVisible(), true)

  // Clicking outside onto another app keeps the compact floating window visible.
  quickWin.focused = false
  quickWin.emit('blur')
  await sleep(90)
  assert.equal(quickWin.isVisible(), true)

  // Double-pressing again re-focuses the existing window without resetting the draft.
  quickWin.sent.length = 0
  h.pressHotkey()
  h.pressHotkey()
  await flush()
  assert.equal(h.windows.length, 2)
  assert.equal(quickWin.isFocused(), true)
  assert.deepEqual(plain(quickWin.sent), [['quick:focus', null]])

  // Explicit close (Esc / × / copy-and-close) hides and resets it.
  quickWin.sent.length = 0
  h.ipc.emit('quick:close', { sender: quickWin.webContents })
  assert.equal(quickWin.isVisible(), false)
  assert.deepEqual(plain(quickWin.sent), [['quick:reset', null]])
})

test('Mac permission dialog hook hides capture overlays synchronously and blocks reopening overlays or quick window while modal is open', async () => {
  const h = macOverlayHarness({ granted: true })
  await h.mod.startup
  const overlayWin = h.windows[0]

  h.ipc.emit('capture:start')
  await flush()
  await flush()
  h.ipc.emit('overlay:frame-ready', { sender: overlayWin.webContents })
  h.ipc.emit('overlay:visible', { sender: overlayWin.webContents })
  assert.equal(overlayWin.isVisible(), true)
  assert.equal(overlayWin.getOpacity(), 1)

  // Calling the before-dialog hook must hide the full-screen overlay synchronously before any await yields.
  const hidePromise = h.beforeDialog()
  assert.equal(overlayWin.isVisible(), false)
  await hidePromise

  h.setDialogOpen(true)
  h.frames.length = 0
  const reqBefore = h.getScreenRequests()
  h.pressHotkey()
  h.pressHotkey()
  h.ipc.emit('capture:start')
  await flush()
  assert.equal(h.frames.length, 0)
  assert.equal(h.getScreenRequests(), reqBefore)
  assert.equal(overlayWin.isVisible(), false)
  assert.equal(h.windows.length, 1, 'must not spawn quick window while permission dialog is open')

  // Also guard an already-active capture overlay session when a modal opens before frame-ready arrives.
  h.setDialogOpen(false)
  h.ipc.emit('capture:start')
  await flush()
  await flush()
  assert.equal(h.frames.length, 1)
  overlayWin.setOpacity(0)
  h.setDialogOpen(true)
  h.ipc.emit('overlay:frame-ready', { sender: overlayWin.webContents })
  h.ipc.emit('overlay:visible', { sender: overlayWin.webContents })
  assert.equal(overlayWin.isVisible(), false)
  assert.equal(overlayWin.getOpacity(), 0)
})

function tccHarness({
  userData,
  execPath,
  version = '1.5.4',
  isPackaged = true,
  platform = 'darwin',
  status = 'denied',
  canListen = false,
  dialogResponse = 1,
  tccFail = false,
  tccDelayMs = 0
} = {}) {
  const calls = { execs: [], capture: 0, listen: 0, loads: 0, opened: [], dialogs: [], stateBeforeExec: [] }
  const stateFile = resolve(userData, 'mac-tcc-state.json')
  const mod = loadTs('src/main/macos.ts', {
    electron: {
      app: {
        isPackaged,
        getVersion: () => version,
        getPath: () => userData,
        getLoginItemSettings: () => ({ openAtLogin: false })
      },
      systemPreferences: { getMediaAccessStatus: () => status },
      dialog: {
        showMessageBox: async (opts) => {
          calls.dialogs.push(opts)
          return { response: dialogResponse }
        }
      },
      shell: { openExternal: async (url) => { calls.opened.push(url) } }
    },
    'node:child_process': {
      execFile: (file, args, _opts, cb) => {
        const callback = typeof _opts === 'function' ? _opts : cb
        calls.execs.push([file, [...args]])
        try { calls.stateBeforeExec.push(JSON.parse(readFileSync(stateFile, 'utf8'))) }
        catch { calls.stateBeforeExec.push(null) }
        const finish = () => callback(tccFail ? new Error('tccutil failed') : null, '', '')
        if (tccDelayMs > 0) setTimeout(finish, tccDelayMs)
        else queueMicrotask(finish)
      }
    },
    koffi: {
      load: () => {
        calls.loads++
        return {
          func: (signature) => {
            if (signature.includes('CGRequestScreenCaptureAccess')) return () => { calls.capture++; return false }
            if (signature.includes('CGPreflightListenEventAccess')) return () => canListen
            if (signature.includes('CGRequestListenEventAccess')) return () => { calls.listen++; return false }
            if (signature.includes('CGEventSourceKeyState')) return () => false
            throw new Error(signature)
          }
        }
      }
    },
    './i18n': { uiLang: () => 'zh-Hans' }
  }, { process: { platform, execPath }, console: { error: noop }, setTimeout, clearTimeout })
  return { mod, calls, stateFile }
}

test('packaged Mac build update auto-resets stale denied TCC grants once, skips same-build relaunches, and never resets granted Developer ID builds', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'lava-tcc-'))
  const bundleContents = resolve(dir, 'LavaTranslate.app/Contents')
  const macOsDir = resolve(bundleContents, 'MacOS')
  const codeSigDir = resolve(bundleContents, '_CodeSignature')
  const execPath = resolve(macOsDir, 'LavaTranslate')
  const codeResPath = resolve(codeSigDir, 'CodeResources')
  const userData = resolve(dir, 'userData')
  const { mkdirSync } = require('node:fs')
  mkdirSync(macOsDir, { recursive: true })
  mkdirSync(codeSigDir, { recursive: true })
  writeFileSync(resolve(bundleContents, 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>com.lavatranslate.app</string></dict></plist>')
  writeFileSync(execPath, 'binary-v154')
  writeFileSync(codeResPath, 'sig-v154-a')

  try {
    // 1. First launch of newly installed ad-hoc 1.5.4 with stale denied grants -> persists state BEFORE tccutil and resets both services.
    const first = tccHarness({ userData, execPath, version: '1.5.4', status: 'denied', canListen: false })
    await first.mod.prepareMacPermissions()
    assert.deepEqual(first.calls.execs, [
      ['/usr/bin/tccutil', ['reset', 'ScreenCapture', 'com.lavatranslate.app']],
      ['/usr/bin/tccutil', ['reset', 'ListenEvent', 'com.lavatranslate.app']]
    ])
    assert.ok(first.calls.stateBeforeExec[0]?.checkedBuild, 'checkedBuild must be persisted synchronously before spawning tccutil')
    assert.equal(first.calls.stateBeforeExec[0]?.screenResetBuild, first.calls.stateBeforeExec[0]?.checkedBuild)

    // Opening Settings after auto-reset requests capture access once so the app appears in the System Settings list.
    await first.mod.openMacSettings('screen')
    await first.mod.openMacSettings('screen')
    assert.equal(first.calls.capture, 1)
    assert.equal(first.calls.opened.length, 2)

    // Dialog text reflects the automatic reset and includes the 3rd manual reset button.
    assert.equal(await first.mod.ensureScreenCapture(), false)
    assert.equal(first.calls.dialogs.length, 1)
    assert.match(first.calls.dialogs[0].detail, /检测到版本更新，已自动清理旧版/)
    assert.deepEqual(plain(first.calls.dialogs[0].buttons), ['打开系统设置', '稍后', '重置旧权限'])

    // 2. Second launch of the exact same build -> fast path skips both tccutil and Quartz/koffi.
    const second = tccHarness({ userData, execPath, version: '1.5.4', status: 'denied', canListen: false })
    await second.mod.prepareMacPermissions()
    assert.equal(second.calls.execs.length, 0)
    assert.equal(second.calls.loads, 0)

    // 3. Same-version ad-hoc rebuild (CodeResources signature changes) -> detects new build fingerprint and resets again.
    writeFileSync(codeResPath, 'sig-v154-rebuilt-longer')
    const rebuilt = tccHarness({ userData, execPath, version: '1.5.4', status: 'denied', canListen: true })
    await rebuilt.mod.prepareMacPermissions()
    assert.deepEqual(rebuilt.calls.execs, [
      ['/usr/bin/tccutil', ['reset', 'ScreenCapture', 'com.lavatranslate.app']]
    ])

    // 4. Future Developer ID signed update (1.5.5 where grants survive as granted) -> updates checkedBuild and NEVER resets TCC.
    const signedUpdate = tccHarness({ userData, execPath, version: '1.5.5', status: 'granted', canListen: true })
    await signedUpdate.mod.prepareMacPermissions()
    assert.equal(signedUpdate.calls.execs.length, 0)
    const persisted = JSON.parse(readFileSync(signedUpdate.stateFile, 'utf8'))
    assert.match(persisted.checkedBuild, /^1\.5\.5\|/)

    // 5. Dev mode (isPackaged=false) and Windows never touch tccutil.
    const devMode = tccHarness({ userData, execPath, version: '1.5.6', isPackaged: false, status: 'denied' })
    await devMode.mod.prepareMacPermissions()
    assert.equal(devMode.calls.execs.length, 0)
    assert.deepEqual(plain(await devMode.mod.resetMacPermission('screen')), { ok: false, error: 'dev-mode' })

    const winMode = tccHarness({ userData, execPath, version: '1.5.6', platform: 'win32', status: 'denied' })
    await winMode.mod.prepareMacPermissions()
    assert.equal(winMode.calls.execs.length, 0)
    assert.deepEqual(plain(await winMode.mod.resetMacPermission('screen')), { ok: false, error: 'unsupported' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureScreenCapture awaits in-flight auto-reset before requesting access, and manual/dialog reset handles allowlist and fallback', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'lava-tcc-race-'))
  const userData = resolve(dir, 'userData')
  try {
    // In-flight prepareMacPermissions must complete before CGRequestScreenCaptureAccess is invoked.
    const race = tccHarness({ userData, execPath: '', version: '1.5.4', status: 'denied', canListen: true, tccDelayMs: 25 })
    const prep = race.mod.prepareMacPermissions()
    const allowed = await race.mod.ensureScreenCapture()
    await prep
    assert.equal(allowed, false)
    assert.equal(race.calls.execs.length, 1)
    assert.equal(race.calls.capture, 1)
    assert.match(race.calls.dialogs[0].detail, /已自动清理旧版/)

    // Clicking the 3rd dialog button ("重置旧权限") resets the permission, re-requests, and opens System Settings.
    const manual = tccHarness({ userData: resolve(dir, 'u2'), execPath: '', version: '1.5.4', status: 'denied', dialogResponse: 2 })
    assert.equal(await manual.mod.ensureScreenCapture(), false)
    assert.deepEqual(manual.calls.execs, [['/usr/bin/tccutil', ['reset', 'ScreenCapture', 'com.lavatranslate.app']]])
    assert.equal(manual.calls.capture, 2)
    assert.deepEqual(manual.calls.opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'])

    // If tccutil fails from the dialog button, it still falls back to opening System Settings.
    const failed = tccHarness({ userData: resolve(dir, 'u3'), execPath: '', version: '1.5.4', status: 'denied', dialogResponse: 2, tccFail: true })
    assert.equal(await failed.mod.ensureScreenCapture(), false)
    assert.equal(failed.calls.execs.length, 1)
    assert.deepEqual(failed.calls.opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'])

    // Allowlist rejects arbitrary service names.
    assert.deepEqual(plain(await manual.mod.resetMacPermission('All')), { ok: false, error: 'unsupported' })
    assert.deepEqual(plain(await manual.mod.resetMacPermission('__proto__')), { ok: false, error: 'unsupported' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('macOS native ScreenCaptureKit source explicitly disables showsCursor in rect, filter, and live region capture paths', () => {
  const src = readFileSync(resolve(root, 'scripts/mac-capture.m'), 'utf8')
  const matches = src.match(/cfg\.showsCursor\s*=\s*NO\s*;/g) ?? []
  assert.equal(matches.length, 3, 'all ScreenCaptureKit configurations (rect, filter, and region) must set showsCursor = NO')
  assert.equal(/showsCursor\s*=\s*(?:YES|true|1)\b/.test(src), false, 'cursor must never be enabled in macOS capture')
  assert.match(src, /cfg\.sourceRect\s*=\s*CGRectMake/, 'live region capture must set SCStreamConfiguration.sourceRect')
  assert.match(src, /initWithDisplay:target excludingApplications:ownApps/, 'live region capture must exclude self_pid application windows')
})

test('macOS native capture prioritizes cursor display, streams progressive captures, retries resized buffers, cleans up sessions, and bypasses node-screenshots', async () => {
  const displays = [
    { id: 11, bounds: { x: 0, y: 0, width: 100, height: 80 }, scaleFactor: 2 },
    { id: 22, bounds: { x: -120, y: 0, width: 120, height: 90 }, scaleFactor: 1 }
  ]
  const order = []
  const endedSessions = []
  let warmCalls = 0
  let resizedOnce = false
  let failTcc = false
  let abortAfterFirst = false

  const mod = loadTs('src/main/capture.ts', {
    'node:fs': { existsSync: (p) => String(p).endsWith('liblavacapture.dylib') },
    electron: {
      screen: {
        getAllDisplays: () => displays,
        dipToScreenRect: () => assert.fail('Windows-only API called on Mac')
      }
    },
    'node-screenshots': new Proxy({}, {
      get: () => assert.fail('macOS native capture must not load node-screenshots when liblavacapture.dylib is present')
    }),
    koffi: {
      load: () => ({
        func: (sig) => {
          if (sig.includes('lava_mac_warm')) {
            const fn = () => { warmCalls++ }
            fn.async = (cb) => { warmCalls++; queueMicrotask(() => cb(null)) }
            return fn
          }
          if (sig.includes('lava_mac_end_session')) {
            return (sid) => { endedSessions.push(sid) }
          }
          if (sig.includes('lava_mac_list_windows')) {
            return (pid, outRects) => {
              assert.equal(pid, 42)
              // Two windows in front-to-back order: one on display 11, one on display 22
              outRects.set([10, 10, 60, 40, -100, 15, 70, 50], 0)
              return 2
            }
          }
          if (sig.includes('lava_mac_capture_display')) {
            const fn = () => 0
            fn.async = (displayId, sessionId, _bx, _by, bw, bh, tw, th, outRgba, outCap, outWh, cb) => {
              queueMicrotask(() => {
                if (failTcc) {
                  cb(null, -4)
                  return
                }
                order.push({ displayId, sessionId, tw, th, outCap })
                if (displayId === 22 && !resizedOnce) {
                  resizedOnce = true
                  outWh[0] = bw * 2
                  outWh[1] = bh * 2
                  cb(null, -2)
                  return
                }
                outWh[0] = tw
                outWh[1] = th
                outRgba[0] = displayId
                outRgba[3] = 255
                cb(null, 0)
              })
            }
            return fn
          }
          throw new Error(`Unexpected signature: ${sig}`)
        }
      })
    },
    './capture-geometry': loadTs('src/main/capture-geometry.ts'),
    './winapi': { listWindowsWin32: () => null }
  })

  // preloadCapture warms replayd XPC only when screen permission is already granted
  mod.preloadCapture(false)
  await flush()
  assert.equal(warmCalls, 0)
  mod.preloadCapture(true)
  await flush()
  assert.equal(warmCalls, 1)

  const streamed = []
  const caps = await mod.captureAll(new Set(), false, {
    priorityDisplayId: 22,
    onDisplay: (cap) => streamed.push(cap.display.id)
  })
  // Display 22 (cursor display) was captured FIRST (with automatic -2 resize retry from 120x90 -> 240x180), then display 11
  assert.deepEqual(order.map((o) => o.displayId), [22, 22, 11])
  assert.equal(new Set(order.map((o) => o.sessionId)).size, 1, 'all displays in one capture share a single sessionId')
  assert.deepEqual(endedSessions, [order[0].sessionId], 'session cache is always released after capture')
  assert.deepEqual(streamed, [22, 11], 'onDisplay streams cursor display first')
  // Returned array preserves original displays order [11, 22] with scaled Retina windows
  assert.deepEqual(plain(caps.map((c) => [c.display.id, c.width, c.height])), [[11, 200, 160], [22, 240, 180]])
  assert.deepEqual(plain(caps[0].windows), [{ x: 20, y: 20, w: 120, h: 80 }])
  assert.deepEqual(plain(caps[1].windows), [{ x: 40, y: 30, w: 140, h: 100 }])
  assert.equal(caps[0].rgba[0], 11)
  assert.equal(caps[1].rgba[0], 22)

  // Aborting after first display skips remaining displays immediately and still ends session
  order.length = 0
  streamed.length = 0
  abortAfterFirst = false
  await mod.captureAll(new Set(), false, {
    priorityDisplayId: 22,
    shouldAbort: () => abortAfterFirst,
    onDisplay: (cap) => {
      streamed.push(cap.display.id)
      abortAfterFirst = true
    }
  })
  assert.deepEqual(order.map((o) => o.displayId), [22])
  assert.deepEqual(streamed, [22])
  assert.equal(endedSessions.length, 2)

  // Runtime TCC denial (-4) throws MAC_TCC_DENIED and still cleans up session
  failTcc = true
  await assert.rejects(
    () => mod.captureAll(),
    (err) => err && err.code === 'MAC_TCC_DENIED'
  )
  assert.equal(endedSessions.length, 3)
})

test('granted Mac single-press hotkey reveals overlay with zero artificial delay, skips redundant setBounds, and still switches cleanly on double-press or TCC denial', async () => {
  const h = macOverlayHarness({ granted: true })
  await h.mod.startup
  const overlayWin = h.windows[0]
  assert.equal(overlayWin.setBoundsCalls, 0, 'matching initial bounds must not trigger redundant setBounds')

  // Idle startup preload on granted Mac passes canWarmScreen=true
  await sleep(140)
  assert.deepEqual(h.preloadCalls, [true])

  // Single hotkey press -> shows IMMEDIATELY upon frame-ready without waiting 260ms
  h.pressHotkey()
  await flush()
  await flush()
  assert.equal(h.frames.length, 1)
  h.ipc.emit('overlay:frame-ready', { sender: overlayWin.webContents })
  assert.equal(overlayWin.isVisible(), true, 'Mac capture overlay must show immediately on frame-ready without 260ms delay')
  assert.equal(overlayWin.setBoundsCalls, 0, 'showOverlayWindow skips redundant Cocoa setBounds when bounds match')
  h.ipc.emit('overlay:visible', { sender: overlayWin.webContents })
  assert.equal(overlayWin.getOpacity(), 1)

  // Second press within DOUBLE_PRESS_MS (400ms) still synchronously hides the visible capture overlay and opens Quick window
  h.pressHotkey()
  await flush()
  assert.equal(overlayWin.isVisible(), false, 'second tap hides capture overlay immediately')
  const quickWin = h.windows[1]
  assert.ok(quickWin, 'creates compact quick window')
  h.ipc.emit('quick:ready', { sender: quickWin.webContents })
  assert.equal(quickWin.isVisible(), true)
  h.ipc.emit('quick:close', { sender: quickWin.webContents })
  assert.equal(quickWin.isVisible(), false)

  // Wait past DOUBLE_PRESS_MS, then verify runtime MAC_TCC_DENIED routes to reportScreenCaptureDenied()
  await sleep(430)
  const hDenied = macOverlayHarness({
    granted: true,
    captureImpl: async () => {
      const err = new Error('tcc denied')
      err.code = 'MAC_TCC_DENIED'
      throw err
    }
  })
  await hDenied.mod.startup
  hDenied.pressHotkey()
  await flush()
  await flush()
  assert.equal(hDenied.getReportDeniedCalls(), 1)
  assert.equal(hDenied.windows[0].isVisible(), false)
})

test('multi-display Mac presents and focuses cursor display immediately before secondary display finishes capturing', async () => {
  const d1 = { id: 11, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: 2 }
  const d2 = { id: 22, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 25, width: 1920, height: 1055 }, scaleFactor: 2 }
  const secondGate = deferred()
  let seenPriority = null

  const h = macOverlayHarness({
    granted: true,
    displays: [d1, d2],
    cursorPoint: { x: 2000, y: 400 }, // Cursor is on secondary display d2!
    captureImpl: async (_exclude, _skip, opts) => {
      seenPriority = opts?.priorityDisplayId
      const cap2 = { display: d2, width: 3840, height: 2160, scale: 2, rgba: Buffer.alloc(4), windows: [] }
      opts?.onDisplay?.(cap2)
      await secondGate.promise
      const cap1 = { display: d1, width: 2880, height: 1800, scale: 2, rgba: Buffer.alloc(4), windows: [] }
      opts?.onDisplay?.(cap1)
      return [cap1, cap2]
    }
  })
  await h.mod.startup
  const [win1, win2] = h.windows

  h.pressHotkey()
  await flush()
  await flush()
  await flush()

  // While d1 is STILL capturing (secondGate pending), d2 already received its frame and can become interactive immediately!
  assert.equal(seenPriority, 22)
  assert.equal(h.frames.length, 1)
  assert.equal(h.frames[0].displayId, 22)
  h.ipc.emit('overlay:frame-ready', { sender: win2.webContents })
  h.ipc.emit('overlay:visible', { sender: win2.webContents })
  assert.equal(win2.isVisible(), true)
  assert.equal(win2.isFocused(), true)
  assert.equal(win2.showCalls, 1)
  assert.equal(win1.isVisible(), false, 'd1 is still capturing in background')

  // Now d1 finishes capturing -> shows via showInactive() without stealing focus from d2!
  secondGate.resolve()
  await flush()
  await flush()
  await flush()
  assert.equal(h.frames.length, 2)
  assert.equal(h.frames[1].displayId, 11)
  h.ipc.emit('overlay:frame-ready', { sender: win1.webContents })
  h.ipc.emit('overlay:visible', { sender: win1.webContents })
  assert.equal(win1.isVisible(), true)
  assert.equal(win1.showInactiveCalls, 1, 'non-cursor display must showInactive without stealing focus')
  assert.equal(win2.isFocused(), true)
})



