import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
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

function loadTs(file, mocks = {}, globals = {}) {
  const filename = resolve(root, file)
  const { code } = transformSync(readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' })
  const module = { exports: {} }
  runInNewContext(code, {
    module, exports: module.exports, __dirname: dirname(filename), Buffer, console,
    Atomics, Int32Array, SharedArrayBuffer,
    process: { platform: 'win32', pid: 42, env: {}, on: noop },
    setTimeout, clearTimeout, setInterval, clearInterval,
    require: (id) => {
      if (Object.hasOwn(mocks, id)) return mocks[id]
      if (id.startsWith('node:')) return require(id)
      throw new Error(`Unmocked dependency: ${id}`)
    },
    ...globals
  }, { filename })
  return module.exports
}

test('promoteOverlay restores minimized windows, cycles topmost, and still re-asserts topmost when foreground activation fails', () => {
  const log = []
  let iconic = 1
  let exStyle = 0x00000008 // WS_EX_TOPMOST already set (Win11 demoted state)
  let attachAllowed = 1
  let fgHwnd = 999
  let visibleHwnds = new Set([500, 999])
  let validHwnds = new Set([500, 999])
  const native = {
    GetAsyncKeyState: () => 0,
    GetForegroundWindow: () => fgHwnd,
    GetWindowThreadProcessId: (hwnd) => (hwnd === 500 || hwnd === 501 ? 111 : 222),
    AttachThreadInput: (from, to, attach) => { log.push(['attach', from, to, attach]); return attachAllowed },
    SetForegroundWindow: (hwnd) => { log.push(['fg', hwnd]); return attachAllowed },
    BringWindowToTop: (hwnd) => { log.push(['bringTop', hwnd]); return 1 },
    SetWindowPos: (hwnd, after, _x, _y, _w, _h, flags) => {
      log.push(['swp', hwnd, after, flags])
      if (after === -2) exStyle &= ~0x00000008
      if (after === -1) exStyle |= 0x00000008
      if (flags & 0x0080) visibleHwnds.delete(hwnd)
      if (flags & 0x0040) visibleHwnds.add(hwnd)
      return 1
    },
    ShowWindow: (hwnd, cmd) => {
      log.push(['showWindow', hwnd, cmd])
      if (cmd === 9) iconic = 0
      if (cmd === 0) visibleHwnds.delete(hwnd)
      return 1
    },
    IsIconic: () => iconic,
    IsWindow: (hwnd) => (validHwnds.has(hwnd) ? 1 : 0),
    IsWindowVisible: (hwnd) => (visibleHwnds.has(hwnd) ? 1 : 0),
    GetWindowLongW: () => exStyle,
    WindowFromPoint: () => 777,
    GetAncestor: () => 777,
    GetCurrentThreadId: () => 111
  }
  const koffi = { load: () => ({ func: (sig) => native[sig.match(/__stdcall (\w+)\(/)[1]] }) }
  const winapi = loadTs('src/main/winapi.ts', { koffi })

  winapi.promoteOverlay(500, true)
  assert.deepEqual(log, [
    ['showWindow', 500, 9],
    ['swp', 500, -2, 0x0053],
    ['swp', 500, -1, 0x0053],
    ['attach', 111, 222, 1],
    ['bringTop', 500],
    ['fg', 500],
    ['attach', 111, 222, 0],
    ['swp', 500, -1, 0x0053]
  ])

  // Secondary display: promote without stealing foreground.
  log.length = 0
  winapi.promoteOverlay(501, false)
  assert.deepEqual(log, [
    ['swp', 501, -2, 0x0053],
    ['swp', 501, -1, 0x0053]
  ])

  // Elevated foreground window blocks AttachThreadInput: topmost is still re-asserted.
  log.length = 0
  attachAllowed = 0
  exStyle = 0 // Windows stripped WS_EX_TOPMOST
  winapi.promoteOverlay(500, true)
  assert.deepEqual(log, [
    ['swp', 500, -2, 0x0053],
    ['swp', 500, -1, 0x0053],
    ['attach', 111, 222, 1],
    ['bringTop', 500],
    ['fg', 500],
    ['swp', 500, -1, 0x0053]
  ])

  // focusWindowAt must not call BringWindowToTop on underlying windows during Space passthrough.
  log.length = 0
  attachAllowed = 1
  winapi.focusWindowAt(10, 20, [500])
  assert.equal(log.some((c) => c[0] === 'bringTop'), false)
  assert.ok(log.some((c) => c[0] === 'fg' && c[1] === 777))

  // hideWindowNative strips WS_EX_TOPMOST with SWP_HIDEWINDOW (never SWP_SHOWWINDOW) and falls back to SW_HIDE if still visible.
  log.length = 0
  exStyle = 0x00000008
  visibleHwnds.add(500)
  winapi.hideWindowNative(500)
  assert.deepEqual(log, [['swp', 500, -2, 0x0093]])
  assert.equal(winapi.isWindowVisible(500), false)

  log.length = 0
  exStyle = 0
  visibleHwnds.add(501)
  winapi.hideWindowNative(501)
  assert.deepEqual(log, [['showWindow', 501, 0]])
  assert.equal(winapi.isWindowVisible(501), false)

  // Already hidden and non-topmost: no-op.
  log.length = 0
  winapi.hideWindowNative(501)
  assert.deepEqual(log, [])

  // restoreForeground returns focus only when foreground is currently an overlay (or 0) and target is live/visible/non-iconic.
  log.length = 0
  fgHwnd = 500
  winapi.restoreForeground(999, [500, 501])
  assert.deepEqual(log, [['fg', 999]])

  // User already switched to another external app (888): do not steal focus back to 999.
  log.length = 0
  fgHwnd = 888
  winapi.restoreForeground(999, [500, 501])
  assert.deepEqual(log, [])

  // Minimized or hidden target is skipped.
  log.length = 0
  fgHwnd = 500
  iconic = 1
  winapi.restoreForeground(999, [500, 501])
  iconic = 0
  visibleHwnds.delete(999)
  winapi.restoreForeground(999, [500, 501])
  assert.deepEqual(log, [])
})

function overlayHarness(opts = {}) {
  const ipc = new EventEmitter()
  const handlers = new Map()
  ipc.handle = (channel, fn) => { handlers.set(channel, fn) }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    setAppUserModelId: noop,
    commandLine: { appendSwitch: noop },
    getPath: () => '/tmp',
    getVersion: () => '1.4.11',
    getPreferredSystemLanguages: () => ['zh-CN'],
    whenReady: () => Promise.resolve(),
    isReady: () => true,
    quit: noop
  })
  const powerMonitor = new EventEmitter()
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }
  ]
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => displays[0],
    dipToScreenPoint: (pt) => pt
  })
  const events = []
  const errors = []
  const createdWindows = []
  let nextId = 100
  class FakeWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.id = ++nextId
      this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width ?? 100, height: opts.height ?? 100 }
      this.visible = false
      this.opacity = 1
      this.destroyed = false
      this.crashed = false
      this.minimized = false
      this.focused = false
      this.ignoreMouse = false
      this.alwaysOnTop = Boolean(opts.alwaysOnTop)
      this.sent = []
      const wc = Object.assign(new EventEmitter(), {
        id: this.id,
        send: (channel, payload) => {
          this.sent.push([channel, payload])
          events.push(['send', this.id, channel])
        },
        focus: () => { this.focused = true; events.push(['wcFocus', this.id]) },
        capturePage: async () => ({ toPNG: () => Buffer.alloc(4) }),
        isCrashed: () => this.crashed,
        isDestroyed: () => this.destroyed
      })
      this.webContents = wc
      createdWindows.push(this)
    }
    setAlwaysOnTop(flag, level) { this.alwaysOnTop = flag; events.push(['aot', this.id, flag, level, this.visible]) }
    setMenu() {}
    setBounds(b) { this.bounds = b; events.push(['bounds', this.id]) }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; events.push(['pos', this.id, x, y]) }
    getBounds() { return this.bounds }
    setOpacity(v) { this.opacity = v; events.push(['opacity', this.id, v]) }
    getOpacity() { return this.opacity }
    setIgnoreMouseEvents(v) { this.ignoreMouse = v; events.push(['ignoreMouse', this.id, v]) }
    show() { this.visible = true; events.push(['show', this.id]) }
    showInactive() { this.visible = true; events.push(['showInactive', this.id]) }
    hide() { this.visible = false; this.focused = false; events.push(['hide', this.id]) }
    focus() { this.focused = true; events.push(['focus', this.id]) }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    isMinimized() { return this.minimized }
    restore() { this.minimized = false; events.push(['restore', this.id]) }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.visible = false; this.focused = false; events.push(['destroy', this.id]); this.emit('closed') }
    loadFile(file) { this.loadedFile = file }
    loadURL(url) { this.loadedFile = url }
    getNativeWindowHandle() { const b = Buffer.alloc(8); b.writeUInt32LE(this.id, 0); return b }
  }
  const winSpaceCalls = []
  let onHotkeyPress = noop
  let winSpaceInst = null
  class FakeWinSpace {
    constructor() { this.scrollHeld = false; winSpaceInst = this }
    async start(onPress, _onScroll, onExpired) { onHotkeyPress = onPress; this.onExpired = onExpired; return true }
    async setMode(mode) { winSpaceCalls.push(['mode', mode]); return true }
    async setCaptureSpace(on, lease) {
      winSpaceCalls.push(['capture', on, lease])
      if (opts.setCaptureSpace) return opts.setCaptureSpace(on, lease)
      return true
    }
    stop() { winSpaceCalls.push(['stop']) }
  }
  const winapiCalls = []
  const nativeVisible = new Set()
  let currentFg = opts.initialForeground ?? 999
  let ocrCalls = 0
  let ocrInits = 0
  let engineWarms = 0
  const { sameRegionRgba } = loadTs('src/main/capture.ts', {
    electron: { screen },
    './capture-geometry': loadTs('src/main/capture-geometry.ts'),
    './winapi': { listWindowsWin32: () => null }
  })
  const defaultCaptureAll = async () => displays.map((display) => ({
    display, width: 1920, height: 1080, scale: 1, rgba: Buffer.alloc(4), windows: []
  }))
  const captureAll = opts.captureAll ? (...args) => opts.captureAll(displays, ...args) : defaultCaptureAll
  const mod = loadTs('src/main/index.ts', {
    electron: {
      app, ipcMain: ipc, powerMonitor, screen,
      BrowserWindow: FakeWindow,
      Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} },
      Menu: { buildFromTemplate: () => ({}), setApplicationMenu: noop },
      nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
      nativeTheme: { on: noop, shouldUseDarkColors: false },
      Notification: { isSupported: () => false },
      globalShortcut: { register: () => true, unregister: noop, unregisterAll: noop, isRegistered: () => false },
      session: { defaultSession: { preconnect: noop } },
      net: { fetch: async () => ({}) },
      clipboard: {}, ClipboardItem: class {}, dialog: { showSaveDialog: opts.showSaveDialog ?? (async () => ({ canceled: true })) }, shell: {}
    },
    '../shared/types': { LANGUAGES: [{ code: 'zh-Hans', name: '简体中文', native: '简体中文' }], providerInfo: () => ({ id: 'gemini', api: 'chat' }) },
    './capture': { captureAll, cropRgba: () => Buffer.alloc(4), rgbaToBgra: noop, sameRegionRgba },
    './credentials': {
      chatgptSession: () => null,
      findOpenAISources: () => [],
      resolveProvider: () => (opts.withEngine ? { info: { id: 'gemini', api: 'chat' }, baseURL: 'https://api.example.com/v1', apiKey: 'k', model: 'm' } : null)
    },
    '../core/detect': { detectProvider: noop },
    '../core/lang': { langFor: noop },
    '../core/platform': { setPlatform: noop },
    './ocr-client': { OcrClient: class { async init() { ocrInits++ } async recognize() { ocrCalls++; return [] } } },
    './ocr-language': { matchesTargetLanguage: async () => false },
    './pricing': { refreshPrices: noop, sortByPrice: () => [] },
    './updater': { check: noop, initUpdater: noop, installNow: noop, setAutoUpdate: noop, updateState: () => ({ state: 'idle', version: '1.4.11' }) },
    './settings': { settings: { load: () => ({ hotkey: 'Super+Space', firstRunDone: true, installId: 'id', providers: {}, provider: 'gemini', targetLang: 'zh-Hans', autoTranslate: true, displayMode: 'overlay', replyAssist: true, replyTone: 'auto' }), get: () => ({ hotkey: 'Super+Space', providers: {}, provider: 'gemini', targetLang: 'zh-Hans', autoTranslate: true, displayMode: 'overlay', replyAssist: true, replyTone: 'auto' }), update: () => ({}), public: () => ({}), onChange: noop } },
    './offline-survey': { submitOfflineVote: noop },
    './secrets': { secretLocked: () => false },
    './i18n': { errorText: String, t: (k) => k, uiLang: () => 'zh-Hans' },
    '../shared/i18n': { langBase: (s) => s, providerName: (s) => s, UI_LANGS: [] },
    './winapi': {
      focusWindowAt: noop,
      foregroundWindow: () => currentFg,
      hwndOf: (b) => b.readUInt32LE(0),
      keyDown: () => false,
      VK_SPACE: 0x20,
      isTopmost: () => true,
      isWindowVisible: (hwnd) => nativeVisible.has(hwnd),
      hideWindowNative: (hwnd) => { nativeVisible.delete(hwnd); winapiCalls.push(['hideNative', hwnd]); events.push(['hideNative', hwnd]) },
      promoteOverlay: (hwnd, active) => {
        if (active) currentFg = hwnd
        winapiCalls.push(['promote', hwnd, active])
        events.push(['promote', hwnd, active])
      },
      restoreForeground: (target, handles) => {
        winapiCalls.push(['restoreFg', target, [...handles]])
        events.push(['restoreFg', target])
        if (!currentFg || handles.includes(currentFg)) currentFg = target
      },
      ensureTopmost: (hwnd, reset) => { winapiCalls.push(['ensureTopmost', hwnd, reset]); events.push(['ensureTopmost', hwnd, reset]) }
    },
    './macos': { configureMacOverlay: noop, ensureKeyMonitoring: async () => true, ensureScreenCapture: async () => true, isMac: false, macSpaceDown: () => null, macSettingsStatus: () => null, openMacSettings: noop, prepareMacPermissions: async () => {}, resetMacPermission: async () => ({ ok: false }) },
    '../shared/hotkeys': { acceleratorLabel: (v) => v },
    '../shared/pin': loadTs('src/shared/pin.ts'),
    '../shared/quick': loadTs('src/shared/quick.ts'),
    '../shared/mac-update': { macUpdateText: () => '' },
    './win-space': { WinSpaceHotkey: FakeWinSpace },
    './local-model': { LocalModelManager: class { state() { return { engineReady: true, ready: false, loaded: false, totalBytes: 1348432160, downloadedBytes: 0, percent: 0, speedBytesPerSec: 0, phase: 'idle' } } createEngine() { return null } unload() {} dispose() {} } },
    '../core/translator': { OpenAIEngine: class { warm() { engineWarms++ } dispose() {} }, TranslateError: Error },
    './chatgpt': { cancelSignIn: noop, listPlanModels: noop, refresh: noop, SignInExpired: Error, signIn: noop },
    './devtest': { fakeModelServer: noop, FixtureEngine: class {}, MockEngine: class {}, runAutotest: noop, runEngineTest: noop, runI18nShots: noop, runPassTest: noop, runReview: noop, runSignInTest: noop },
    './diagnostics': { logError: (kind, detail) => { errors.push([kind, detail]); return null } }
  })
  return {
    mod, ipc, handlers, app, powerMonitor, createdWindows, events, errors, winapiCalls, winSpaceCalls,
    nativeVisible,
    setSpaceHeld: (held) => { if (winSpaceInst) winSpaceInst.scrollHeld = held },
    setForeground: (hwnd) => { currentFg = hwnd },
    getForeground: () => currentFg,
    getOcrCalls: () => ocrCalls,
    getOcrInits: () => ocrInits,
    getEngineWarms: () => engineWarms,
    pressHotkey: () => onHotkeyPress(false)
  }
}

test('Windows overlays promote after show/showInactive, self-heal after renderer/GPU crash, fall back from opacity=0, and refresh on resume', async () => {
  const h = overlayHarness()
  await h.mod.startup
  assert.equal(h.createdWindows.length, 2)
  const [w1, w2] = h.createdWindows

  // Mark initial overlays ready via overlay:ready IPC.
  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  // 1. Capture + frame-ready promotes both active and secondary monitors AFTER show/showInactive.
  h.events.length = 0
  h.ipc.emit('capture:start')
  await flush()
  await flush()
  assert.ok(w1.sent.some(([c]) => c === 'overlay:frame'))
  assert.ok(w2.sent.some(([c]) => c === 'overlay:frame'))

  w1.minimized = true
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:frame-ready', { sender: w2.webContents })
  const showIdx1 = h.events.findIndex((e) => e[0] === 'show' && e[1] === w1.id)
  const promoteIdx1 = h.events.findIndex((e) => e[0] === 'promote' && e[1] === w1.id && e[2] === true)
  const showIdx2 = h.events.findIndex((e) => e[0] === 'showInactive' && e[1] === w2.id)
  const promoteIdx2 = h.events.findIndex((e) => e[0] === 'promote' && e[1] === w2.id && e[2] === false)
  assert.ok(showIdx1 >= 0 && promoteIdx1 > showIdx1, 'active overlay must promote after show()')
  assert.ok(showIdx2 >= 0 && promoteIdx2 > showIdx2, 'secondary overlay must promote after showInactive()')
  assert.equal(w1.minimized, false, 'minimized overlay must be restored before show')
  assert.equal(w1.opacity, 0, 'starts at opacity 0 awaiting visible')

  // 2. If renderer never sends overlay:visible (stalled rAF), main fallback timer restores opacity=1 and ensures topmost.
  await new Promise((r) => setTimeout(r, 230))
  assert.equal(w1.opacity, 1, 'fallback timer must restore opacity on primary')
  assert.equal(w2.opacity, 1, 'fallback timer must restore opacity on secondary')
  assert.ok(h.winapiCalls.some((c) => c[0] === 'ensureTopmost' && c[1] === w1.id))
  assert.ok(h.errors.some(([kind]) => kind === 'overlay reveal fallback'))

  // 3. Renderer crash destroys and immediately recreates the overlay.
  w1.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  await flush()
  assert.equal(w1.destroyed, true, 'crashed overlay must be destroyed')
  assert.equal(h.createdWindows.length, 3, 'replacement overlay must be created')
  const w1New = h.createdWindows[2]

  // 4. Next capture waits for replacement overlay readiness before sending overlay:frame.
  h.ipc.emit('capture:start')
  await flush()
  await flush()
  assert.equal(w1New.sent.some(([c]) => c === 'overlay:frame'), false, 'must wait until new overlay is ready')
  h.ipc.emit('overlay:ready', { sender: w1New.webContents })
  await flush()
  await flush()
  assert.equal(w1New.sent.some(([c]) => c === 'overlay:frame'), true, 'frame delivered once new overlay signals ready')

  // 5. Closing before show() still resets renderer state so background heartbeats do not leak.
  h.ipc.emit('overlay:close')
  await flush()
  assert.equal(w1New.sent.some(([c]) => c === 'overlay:reset'), true, 'hidden overlay still receives overlay:reset')

  // 6. GPU process crash rebuilds all Windows overlays.
  h.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
  await flush()
  await flush()
  assert.equal(w1New.destroyed, true)
  assert.equal(w2.destroyed, true)
  assert.equal(h.createdWindows.length, 5)

  // 7. System resume uninstalls and reinstalls Win+Space hook cleanly and rebuilds overlays.
  h.winSpaceCalls.length = 0
  h.powerMonitor.emit('resume')
  await flush()
  await flush()
  const modes = h.winSpaceCalls.filter((c) => c[0] === 'mode').map((c) => c[1])
  assert.deepEqual(modes, [0, 1], 'resume must cycle mode 0 -> 1 to refresh OS hook')
  assert.equal(h.createdWindows.length, 7, 'resume rebuilds pre-warmed overlays')
})

test('WinSpaceHotkey respawns an unexpectedly exited worker, but stays stopped after stop()', async () => {
  let spawns = 0
  const workers = []
  class FakeWorker extends EventEmitter {
    constructor(script, opts) {
      super()
      spawns++
      this.state = new Int32Array(opts.workerData)
      workers.push(this)
      setImmediate(() => this.emit('message', 'ready'))
    }
    unref() {}
  }
  const koffi = {
    load: () => ({
      func: () => () => {
        const w = workers.at(-1)
        if (w) setImmediate(() => w.emit('message', { revision: Atomics.load(w.state, 7), ok: true }))
        return 1
      }
    })
  }
  const { WinSpaceHotkey } = loadTs('src/main/win-space.ts', {
    'node:worker_threads': { Worker: FakeWorker },
    koffi,
    './win-space-state': loadTs('src/main/win-space-state.ts')
  })

  const hk = new WinSpaceHotkey()
  let expired = 0
  assert.equal(await hk.start(noop, noop, () => expired++), true)
  assert.equal(spawns, 1)

  // Simulate unexpected worker exit while resident in background.
  workers[0].emit('exit', 1)
  assert.equal(expired, 1)

  // Subsequent setMode(1) automatically respawns the worker and succeeds.
  Atomics.store(workers[0].state, 1, 1)
  const respawnPromise = hk.setMode(1)
  await flush()
  Atomics.store(workers[1].state, 1, 2)
  workers[1].emit('message', { revision: 1, ok: true })
  assert.equal(await respawnPromise, true)
  assert.equal(spawns, 2)

  // Explicit stop() prevents respawning.
  hk.stop()
  assert.equal(await hk.setMode(1), false)
  assert.equal(spawns, 2)
})

test('double-tap quick translation skips flash during deferred reveal, opens only the cursor display with cursor/workArea, and hides secondary overlays', async () => {
  const expectedWorkArea = { x: 0, y: 0, w: 1920, h: 1040 }
  let resolveCapture
  const pendingCapture = new Promise((resolve) => { resolveCapture = resolve })
  const h1 = overlayHarness({ captureAll: () => pendingCapture })
  await h1.mod.startup
  const [a1, a2] = h1.createdWindows
  h1.ipc.emit('overlay:ready', { sender: a1.webContents })
  h1.ipc.emit('overlay:ready', { sender: a2.webContents })

  // 1. Second tap arrives while captureAll() is still running: cancel capture, keep all full-screen overlays hidden, open compact quick window.
  h1.pressHotkey()
  await flush()
  h1.pressHotkey()
  await flush()

  assert.equal(h1.createdWindows.length, 3, 'creates dedicated compact quick window alongside 2 hidden capture overlays')
  const q1 = h1.createdWindows[2]
  assert.match(q1.loadedFile, /quick\.html$/)
  assert.equal(a1.sent.some(([c]) => c === 'overlay:frame'), false)
  assert.equal(a2.sent.some(([c]) => c === 'overlay:frame'), false)
  assert.equal(a1.visible, false)
  assert.equal(a2.visible, false)
  assert.equal(q1.bounds.width, 560 + 24 * 2)
  assert.equal(q1.bounds.height, 140 + 16 + 28)
  assert.deepEqual(h1.winSpaceCalls.filter((c) => c[0] === 'capture').at(-1), ['capture', false, undefined])

  h1.ipc.emit('quick:loaded', { sender: q1.webContents })
  await flush()
  const showMsg = q1.sent.find(([c]) => c === 'quick:show')?.[1]
  assert.ok(showMsg, 'sends quick:show once quick window finishes loading')
  assert.equal(showMsg.cardWidth, 560)
  assert.equal(showMsg.cardLeft, 24)
  assert.equal(showMsg.cardTop, 16)
  assert.equal(showMsg.menuUp, false)

  // Expanding language dropdown grows the compact window just enough to fit the dropdown without taking over the screen.
  h1.ipc.emit('quick:layout', { sender: q1.webContents }, { height: 150, menuOpen: true, menuHeight: 360 })
  assert.equal(q1.bounds.height, 150 + 16 + 28 + (42 + 360 - 150))
  h1.ipc.emit('quick:layout', { sender: q1.webContents }, { height: 150, menuOpen: false, menuHeight: 0 })
  assert.equal(q1.bounds.height, 150 + 16 + 28)

  h1.ipc.emit('quick:ready', { sender: q1.webContents })
  assert.equal(q1.visible, true)
  assert.equal(q1.focused, true)
  assert.equal(q1.opacity, 1)
  assert.equal(a1.visible, false)
  assert.equal(a2.visible, false)

  // Stale in-flight captureAll() result must be ignored after entering quick mode.
  resolveCapture([
    { display: { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }, width: 1920, height: 1080, scale: 1, rgba: Buffer.alloc(4), windows: [] },
    { display: { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }, width: 1920, height: 1080, scale: 1, rgba: Buffer.alloc(4), windows: [] }
  ])
  await flush()
  await flush()
  assert.equal(a1.sent.some(([c]) => c === 'overlay:frame'), false)
  assert.equal(a2.sent.some(([c]) => c === 'overlay:frame'), false)

  // 2. First tap shows 1:1 frozen overlay + crosshair immediately on frame-ready (0ms wait) while passing dimDelayMs > 0 so dark mask stays 0-opacity during double-tap window; second tap hides both synchronously.
  const h2 = overlayHarness()
  await h2.mod.startup
  const [b1, b2] = h2.createdWindows
  h2.ipc.emit('overlay:ready', { sender: b1.webContents })
  h2.ipc.emit('overlay:ready', { sender: b2.webContents })

  h2.pressHotkey()
  await flush()
  await flush()
  const f1 = b1.sent.find(([c]) => c === 'overlay:frame')?.[1]
  assert.ok(f1 && f1.dimDelayMs > 0 && f1.dimDelayMs <= 190, 'hotkey capture passes dimDelayMs hold so renderer defers black mask during double-press window')
  h2.ipc.emit('overlay:frame-ready', { sender: b1.webContents })
  h2.ipc.emit('overlay:frame-ready', { sender: b2.webContents })
  assert.equal(b1.visible, true, 'primary overlay shows immediately at 0ms so crosshair and drag input are instant')
  assert.equal(b2.visible, true, 'secondary overlay showsInactive immediately at 0ms')

  b1.sent.length = 0
  b2.sent.length = 0
  h2.pressHotkey()
  await flush()
  const q2 = h2.createdWindows[2]
  h2.ipc.emit('quick:loaded', { sender: q2.webContents })
  await flush()
  h2.ipc.emit('quick:ready', { sender: q2.webContents })
  assert.equal(q2.visible, true, 'compact quick window is shown')
  assert.equal(q2.focused, true)
  assert.equal(b1.visible, false, 'primary capture overlay is hidden synchronously on second tap')
  assert.equal(b2.visible, false, 'secondary capture overlay is hidden synchronously on second tap')
  assert.deepEqual(b1.sent, [['overlay:reset', undefined]])
  assert.deepEqual(b2.sent, [['overlay:reset', undefined]])

  await new Promise((r) => setTimeout(r, 220))
  assert.equal(b1.visible, false)
  assert.equal(b2.visible, false)
  h2.ipc.emit('quick:close', { sender: q2.webContents })
  assert.equal(q2.visible, false)

  // 3. Slow double-tap after deferred reveal already showed both monitors (still < 400ms): synchronously hide both capture overlays and open compact quick window.
  const h3 = overlayHarness()
  await h3.mod.startup
  const [c1, c2] = h3.createdWindows
  h3.ipc.emit('overlay:ready', { sender: c1.webContents })
  h3.ipc.emit('overlay:ready', { sender: c2.webContents })

  h3.pressHotkey()
  await flush()
  await flush()
  h3.ipc.emit('overlay:frame-ready', { sender: c1.webContents })
  h3.ipc.emit('overlay:frame-ready', { sender: c2.webContents })
  await new Promise((r) => setTimeout(r, 285))
  h3.ipc.emit('overlay:visible', { sender: c1.webContents })
  h3.ipc.emit('overlay:visible', { sender: c2.webContents })
  assert.equal(c1.visible, true)
  assert.equal(c2.visible, true)

  c1.sent.length = 0
  c2.sent.length = 0
  h3.pressHotkey()
  await flush()
  assert.equal(c1.visible, false, 'primary full-screen capture overlay is hidden immediately')
  assert.equal(c2.visible, false, 'secondary full-screen capture overlay is hidden immediately')
  assert.deepEqual(c1.sent, [['overlay:reset', undefined]])
  assert.deepEqual(c2.sent, [['overlay:reset', undefined]])
  const q3 = h3.createdWindows[2]
  h3.ipc.emit('quick:loaded', { sender: q3.webContents })
  await flush()
  h3.ipc.emit('quick:ready', { sender: q3.webContents })
  assert.equal(q3.visible, true)
  assert.ok(q3.bounds.width < 1920 && q3.bounds.height < 1080)
  assert.deepEqual(h3.winSpaceCalls.filter((c) => c[0] === 'capture').at(-1), ['capture', false, undefined])
})

test('quick-layout places floating box near cursor, flips above bottom edge, clamps on growth and drag, and respects workArea', () => {
  const ql = loadTs('src/renderer/src/lib/quick-layout.ts')
  const area = ql.quickArea(1920, 1080, { x: 0, y: 0, w: 1920, h: 1040 })
  assert.deepEqual(plain(area), { x: 0, y: 0, w: 1920, h: 1040 })

  // Near top-left corner: clamped inside horizontal margin, placed just below cursor.
  const tl = ql.resolveQuickLayout(ql.initialQuickOrigin({ x: 20, y: 20 }, area), 140, 1920, 1080, area)
  assert.equal(tl.style.left, 12)
  assert.equal(tl.style.top, 36)
  assert.equal(tl.style.width, 560)
  assert.equal(tl.menuUp, false)

  // Near bottom-right corner on taskbar: clamped right edge, flipped above cursor and above taskbar, dropdown opens upward.
  const brOrigin = ql.initialQuickOrigin({ x: 1910, y: 1070 }, area)
  assert.equal(brOrigin.anchor, 'bottom')
  const br = ql.resolveQuickLayout(brOrigin, 140, 1920, 1080, area)
  assert.equal(br.style.left, 1920 - 560 - 12)
  assert.equal(br.style.bottom, 1080 - (1040 - 12))
  assert.equal(br.menuUp, true)

  // Growth clamping: when a lower-screen top-anchored box grows taller after translation arrives, it stays above workArea bottom.
  const lowOrigin = ql.initialQuickOrigin({ x: 960, y: 780 }, area)
  assert.equal(lowOrigin.anchor, 'top')
  const grown = ql.resolveQuickLayout(lowOrigin, 360, 1920, 1080, area)
  assert.equal(grown.style.top + 360, 1040 - 12)
  assert.equal(grown.menuUp, true)

  // macOS menu bar offset at top of workArea.
  const macArea = ql.quickArea(1440, 900, { x: 0, y: 25, w: 1440, h: 875 })
  const macTop = ql.resolveQuickLayout(ql.initialQuickOrigin({ x: 700, y: 5 }, macArea), 140, 1440, 900, macArea)
  assert.equal(macTop.style.top, 25 + 12)

  // Extreme tiny screen where height exceeds workArea keeps top pinned at minY.
  const tinyArea = ql.quickArea(400, 300, null)
  const tiny = ql.resolveQuickLayout({ anchor: 'bottom', x: 50, bottomY: 260 }, 350, 400, 300, tinyArea)
  assert.equal(tiny.style.top, 12)
  assert.equal(tiny.style.width, 400 - 24)

  // Null cursor falls back to centered upper placement.
  const fallback = ql.resolveQuickLayout(ql.initialQuickOrigin(null, area), 140, 1920, 1080, area)
  assert.equal(fallback.style.left, (1920 - 560) / 2)
  assert.equal(fallback.style.top, Math.round(1040 * 0.26))

  // Drag clamping stays strictly within workArea margins on all four sides.
  assert.deepEqual(plain(ql.clampQuickDrag(-200, -50, 560, 200, macArea)), { anchor: 'top', x: 12, top: 37 })
  assert.deepEqual(plain(ql.clampQuickDrag(2000, 1200, 560, 200, macArea)), { anchor: 'top', x: 1440 - 560 - 12, top: 900 - 200 - 12 })
})

test('Windows image:save lowers all visible overlays, releases Space capture, keeps owner window open on hotkey, and restores topmost order', async () => {
  let resolveDialog
  const dialogPending = new Promise((r) => { resolveDialog = r })
  const h = overlayHarness({ showSaveDialog: () => dialogPending })
  await h.mod.startup
  const [w1, w2] = h.createdWindows
  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  h.ipc.emit('capture:start')
  await flush()
  await flush()
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:frame-ready', { sender: w2.webContents })
  assert.equal(w1.visible, true)
  assert.equal(w2.visible, true)

  h.events.length = 0
  h.winapiCalls.length = 0
  h.winSpaceCalls.length = 0

  const saving = h.handlers.get('image:save')({ sender: w1.webContents }, { x: 10, y: 10, w: 100, h: 100 })
  await flush()

  const lowered = h.events.filter(([k, , flag]) => k === 'aot' && flag === false).map(([, id]) => id)
  assert.deepEqual(lowered.sort(), [w1.id, w2.id].sort())
  assert.deepEqual(h.winSpaceCalls.filter((c) => c[0] === 'capture').at(-1), ['capture', false, undefined])

  // Periodic renderer heartbeat (document unfocused while Save dialog is active) must not re-enable Space capture.
  h.winSpaceCalls.length = 0
  h.ipc.emit('overlay:space-editing', { sender: w1.webContents }, false)
  h.ipc.emit('overlay:space-editing', { sender: w2.webContents }, false)
  assert.equal(h.winSpaceCalls.some((c) => c[0] === 'capture' && c[1] === true), false)
  assert.equal(h.winSpaceCalls.some((c) => c[0] === 'capture' && c[1] === false), true)

  // Pressing the global hotkey during Save dialog must ignore the trigger without hiding the dialog's owner window.
  h.pressHotkey()
  h.pressHotkey()
  await flush()
  assert.equal(w1.visible, true)
  assert.equal(w2.visible, true)

  resolveDialog({ canceled: true })
  assert.equal(await saving, false)

  assert.deepEqual(
    h.events.filter(([k, , flag]) => k === 'aot' && flag === true).map(([, id, , level]) => [id, level]),
    [[w2.id, 'screen-saver'], [w1.id, 'screen-saver']]
  )
  assert.deepEqual(
    h.winapiCalls.filter(([k]) => k === 'promote'),
    [['promote', w2.id, false], ['promote', w1.id, true]]
  )
})

test('Windows double-tap releases capture-space lease if tap 1 finishes a slow setCaptureSpace(true) after quick mode opens', async () => {
  let resolveFirstLease
  let firstTruePending = true
  const h = overlayHarness({
    setCaptureSpace: (on) => {
      if (on && firstTruePending) {
        firstTruePending = false
        return new Promise((r) => { resolveFirstLease = () => r(true) })
      }
      return Promise.resolve(true)
    }
  })
  await h.mod.startup
  const [w1] = h.createdWindows
  h.ipc.emit('overlay:ready', { sender: w1.webContents })

  h.pressHotkey()
  await flush()
  // Second tap enters quick mode while tap 1 is still awaiting cold worker startup.
  h.pressHotkey()
  await flush()
  assert.equal(h.createdWindows.length, 3)
  assert.match(h.createdWindows[2].loadedFile, /quick\.html$/)
  assert.equal(w1.visible, false)

  h.winSpaceCalls.length = 0
  resolveFirstLease()
  await flush()
  assert.deepEqual(h.winSpaceCalls, [['capture', false, undefined]])
})

test('shared quick geometry sizes compact floating window to card and expands upward or downward for language menu without moving card', () => {
  const q = loadTs('src/shared/quick.ts')
  const area = { x: 0, y: 25, w: 1440, h: 875 }

  // Near top cursor: card below cursor, dropdown opens downward.
  const topOrigin = q.initialQuickOrigin({ x: 500, y: 120 }, area)
  const closed = q.resolveQuickWindow(topOrigin, 150, area, false, 0)
  assert.equal(closed.menuUp, false)
  assert.equal(closed.bounds.width, 560 + q.QUICK_PAD_X * 2)
  assert.equal(closed.bounds.height, 150 + q.QUICK_PAD_TOP + q.QUICK_PAD_BOTTOM)
  assert.equal(closed.bounds.x + closed.cardLeft, closed.card.x)
  assert.equal(closed.bounds.y + closed.cardTop, closed.card.y)

  const openDown = q.resolveQuickWindow(topOrigin, 150, area, true, 360)
  assert.equal(openDown.menuUp, false)
  assert.equal(openDown.bounds.y, closed.bounds.y)
  assert.equal(openDown.cardTop, closed.cardTop)
  assert.equal(openDown.bounds.y + openDown.cardTop, closed.card.y)
  assert.equal(openDown.bounds.height, 150 + q.QUICK_PAD_TOP + q.QUICK_PAD_BOTTOM + (q.QUICK_HEAD_H + 360 - 150))

  // Near bottom cursor: flips above cursor, dropdown opens upward while keeping card screen Y pinned.
  const bottomOrigin = q.initialQuickOrigin({ x: 500, y: 880 }, area)
  const closedBot = q.resolveQuickWindow(bottomOrigin, 160, area, false, 0)
  assert.equal(closedBot.menuUp, true)
  const openUp = q.resolveQuickWindow(bottomOrigin, 160, area, true, 340)
  assert.equal(openUp.menuUp, true)
  assert.equal(openUp.bounds.y, closedBot.bounds.y - 340)
  assert.equal(openUp.cardTop, closedBot.cardTop + 340)
  assert.equal(openUp.bounds.y + openUp.cardTop, closedBot.card.y)

  // Short display clamps menuMaxH so dropdown stays inside workArea.
  const tiny = { x: 0, y: 0, w: 600, h: 360 }
  const tinyLayout = q.resolveQuickWindow({ anchor: 'top', x: 12, top: 12 }, 120, tiny, true, 412)
  assert.equal(tinyLayout.menuUp, false)
  assert.ok(tinyLayout.menuMaxH <= 360 - 24 - q.QUICK_HEAD_H)
  assert.ok(tinyLayout.bounds.height < 360 + q.QUICK_PAD_TOP + q.QUICK_PAD_BOTTOM)
})

test('Windows multi-monitor Esc/overlay:close synchronously hides all overlays, hides inactive display first, restores foreground, and keeps hidden overlays click-through', async () => {
  const h = overlayHarness({ initialForeground: 777 })
  await h.mod.startup
  const [w1, w2] = h.createdWindows
  assert.equal(w1.ignoreMouse, true, 'pre-warmed hidden overlay starts click-through')
  assert.equal(w2.ignoreMouse, true, 'pre-warmed secondary overlay starts click-through')
  assert.equal(w1.alwaysOnTop, false, 'pre-warmed hidden overlay starts non-topmost')
  assert.equal(w2.alwaysOnTop, false, 'pre-warmed secondary overlay starts non-topmost')

  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  h.ipc.emit('capture:start')
  await flush()
  await flush()
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:frame-ready', { sender: w2.webContents })
  h.ipc.emit('overlay:visible', { sender: w1.webContents })
  h.ipc.emit('overlay:visible', { sender: w2.webContents })
  assert.equal(w1.visible, true)
  assert.equal(w2.visible, true)
  assert.equal(w1.focused, true)
  assert.equal(w2.focused, false)
  assert.equal(w1.ignoreMouse, false)
  assert.equal(w2.ignoreMouse, false)
  assert.equal(h.getForeground(), w1.id)

  // Clear log before Esc (overlay:close)
  h.events.length = 0
  h.winapiCalls.length = 0
  w1.sent.length = 0
  w2.sent.length = 0

  h.ipc.emit('overlay:close')
  // Must hide synchronously with zero fade-out blocking window.
  assert.equal(w1.visible, false, 'primary overlay hidden synchronously on Esc')
  assert.equal(w2.visible, false, 'secondary overlay hidden synchronously on Esc')
  assert.equal(w1.ignoreMouse, true, 'primary overlay remains click-through while hidden')
  assert.equal(w2.ignoreMouse, true, 'secondary overlay remains click-through while hidden')
  assert.equal(w1.alwaysOnTop, false, 'primary overlay demoted from topmost on close')
  assert.equal(w2.alwaysOnTop, false, 'secondary overlay demoted from topmost on close')
  assert.equal(w1.opacity, 0)
  assert.equal(w2.opacity, 0)
  assert.equal(h.getForeground(), 777, 'previous external foreground window is restored')
  assert.deepEqual(w1.sent, [['overlay:reset', undefined]])
  assert.deepEqual(w2.sent, [['overlay:reset', undefined]])

  const hideSecondary = h.events.findIndex((e) => e[0] === 'hide' && e[1] === w2.id)
  const restoreFg = h.events.findIndex((e) => e[0] === 'restoreFg' && e[1] === 777)
  const hidePrimary = h.events.findIndex((e) => e[0] === 'hide' && e[1] === w1.id)
  assert.ok(hideSecondary >= 0 && restoreFg > hideSecondary && hidePrimary > restoreFg,
    'inactive display hides first, foreground restores before active overlay hides')

  // Next open re-enables mouse input BEFORE setting opacity=0.
  h.events.length = 0
  h.ipc.emit('capture:start')
  await flush()
  await flush()
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  const unignoreIdx = h.events.findIndex((e) => e[0] === 'ignoreMouse' && e[1] === w1.id && e[2] === false)
  const opacityZeroIdx = h.events.findIndex((e) => e[0] === 'opacity' && e[1] === w1.id && e[2] === 0)
  assert.ok(unignoreIdx >= 0 && opacityZeroIdx > unignoreIdx, 'setIgnoreMouseEvents(false) runs before setOpacity(0)')
  h.ipc.emit('overlay:close')
})

test('stale IPC cannot resurrect hidden overlays or start OCR, and stray native-visible overlays are swept on close', async () => {
  let resolveCapture
  const h = overlayHarness({ captureAll: () => new Promise((r) => { resolveCapture = r }) })
  await h.mod.startup
  const [w1, w2] = h.createdWindows
  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  // Start a capture that has not yet delivered frames (overlayActive=true, framesShown=false).
  h.ipc.emit('capture:start')
  await flush()
  h.winapiCalls.length = 0
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:visible', { sender: w1.webContents })
  h.ipc.emit('overlay:focus', { sender: w1.webContents })
  assert.equal(w1.visible, false, 'stale frame-ready before presentCaptures must not show overlay')
  assert.equal(h.winapiCalls.some(([k]) => k === 'promote' || k === 'ensureTopmost'), false, 'must not call SWP_SHOWWINDOW helpers on hidden overlay')

  h.ipc.emit('overlay:close')
  resolveCapture([])
  await flush()

  // Stale overlay:focus and translate:start after close are ignored.
  h.winapiCalls.length = 0
  h.ipc.emit('overlay:focus', { sender: w1.webContents })
  h.ipc.emit('translate:start', { sender: w1.webContents }, { requestId: 1, displayId: 1, rect: { x: 0, y: 0, w: 50, h: 50 }, targetLang: 'zh-Hans', reuseOcr: false })
  await flush()
  assert.equal(h.winapiCalls.some(([k]) => k === 'promote'), false)
  assert.equal(h.getOcrCalls(), 0)

  // Stray Win32-visible window (even while Electron isVisible() is false and overlayActive is false) is cleaned up on overlay:close.
  h.nativeVisible.add(w2.id)
  h.winapiCalls.length = 0
  h.ipc.emit('overlay:close')
  assert.equal(h.nativeVisible.has(w2.id), false)
  assert.ok(h.winapiCalls.some(([k, id]) => k === 'hideNative' && id === w2.id))
})

test('quick window cannot pop above active screenshot capture, non-hotkey capture hides quick window, and save dialog skips restore after close', async () => {
  let resolveDialog
  const h = overlayHarness({ showSaveDialog: () => new Promise((r) => { resolveDialog = r }) })
  await h.mod.startup
  const [w1, w2] = h.createdWindows
  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  // Open quick window via double-tap, keep it loading until after capture starts.
  h.pressHotkey()
  h.pressHotkey()
  await flush()
  const q = h.createdWindows[2]
  h.ipc.emit('quick:loaded', { sender: q.webContents })
  await flush()

  // Late quick:ready while hotkey-started capture is active must not show quick window on top.
  h.pressHotkey()
  await flush()
  await flush()
  h.ipc.emit('quick:ready', { sender: q.webContents })
  assert.equal(q.visible, false, 'late quick:ready must not show quick window over active capture')
  h.ipc.emit('overlay:close')

  // Non-hotkey capture hides an already visible quick window cleanly.
  h.ipc.emit('quick:ready', { sender: q.webContents })
  assert.equal(q.visible, true)
  h.ipc.emit('capture:start')
  await flush()
  await flush()
  assert.equal(q.visible, false, 'non-hotkey capture hides open quick window')
  assert.equal(q.ignoreMouse, true)

  // If overlay closes while Save dialog is open (e.g. lock-screen/suspend), resolving Save dialog must not re-promote overlays.
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:frame-ready', { sender: w2.webContents })
  const saving = h.handlers.get('image:save')({ sender: w1.webContents }, { x: 10, y: 10, w: 100, h: 100 })
  await flush()
  h.powerMonitor.emit('lock-screen')
  await flush()
  assert.equal(w1.visible, false)
  assert.equal(w2.visible, false)

  h.events.length = 0
  h.winapiCalls.length = 0
  resolveDialog({ canceled: true })
  assert.equal(await saving, false)
  assert.equal(h.events.some(([k, , flag]) => k === 'aot' && flag === true), false)
  assert.equal(h.winapiCalls.some(([k]) => k === 'promote'), false)
})

test('Space passthrough page-turn truly hides visible overlays before recapture and retries when the first post-release frame has not flipped yet', async () => {
  const W = 64, H = 64
  const makeRgba = (fill) => {
    const buf = Buffer.alloc(W * H * 4)
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = fill; buf[i + 1] = fill; buf[i + 2] = fill; buf[i + 3] = 255
    }
    return buf
  }
  const page1 = makeRgba(30)
  const page2 = makeRgba(210)
  let captureCount = 0
  let overlaysHiddenAtRecapture = false

  let h
  h = overlayHarness({
    captureAll: async (displays) => {
      captureCount++
      if (captureCount >= 2) {
        const [w1, w2] = h.createdWindows
        overlaysHiddenAtRecapture = !w1.visible && !w2.visible && !h.nativeVisible.has(w1.id)
      }
      // 1st capture: initial page1; 2nd capture (+60ms after releasing Space): still page1 (app rendering page turn);
      // 3rd capture (+180ms settle check): flipped to page2!
      const rgba = captureCount <= 2 ? Buffer.from(page1) : Buffer.from(page2)
      return displays.map((display) => ({
        display, width: W, height: H, scale: 1, rgba, windows: [{ x: 0, y: 0, w: W, h: H }]
      }))
    }
  })
  await h.mod.startup
  const [w1, w2] = h.createdWindows
  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  h.ipc.emit('capture:start')
  await flush()
  await flush()
  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:frame-ready', { sender: w2.webContents })
  h.ipc.emit('overlay:visible', { sender: w1.webContents })
  h.ipc.emit('overlay:visible', { sender: w2.webContents })
  h.nativeVisible.add(w1.id)
  assert.equal(w1.visible, true)
  assert.equal(captureCount, 1)

  // Hold Space -> enter passthrough on selected crop region, then release Space
  const crop = { x: 8, y: 8, w: 32, h: 32 }
  h.setSpaceHeld(true)
  h.ipc.emit('overlay:passthrough', { sender: w1.webContents }, crop)
  await flush()
  assert.ok(w1.sent.some(([c]) => c === 'overlay:passing'))

  w1.sent.length = 0
  h.setSpaceHeld(false)
  for (let i = 0; i < 75 && !w1.sent.some(([c]) => c === 'overlay:frame'); i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
  await flush()

  assert.equal(overlaysHiddenAtRecapture, true, 'overlays must be hidden before recapture so stale overlay pixels cannot be recaptured')
  assert.equal(captureCount, 3, 'must perform settle recapture when +60ms frame still shows page 1')
  const frames = w1.sent.filter(([c]) => c === 'overlay:frame').map(([, payload]) => payload)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].refresh, true)
  assert.equal(frames[0].pixels[0], 210, 'delivered frame must contain updated page 2 pixels, not stuck page 1 pixels')
})

test('first capture defers OCR and engine warm-up until after all overlays reveal, and double-tap quick mode never loads OCR', async () => {
  const h = overlayHarness({ withEngine: true })
  await h.mod.startup
  const [w1, w2] = h.createdWindows
  h.ipc.emit('overlay:ready', { sender: w1.webContents })
  h.ipc.emit('overlay:ready', { sender: w2.webContents })

  assert.equal(h.getOcrInits(), 0, 'startup must not initialize ONNX Runtime')
  assert.equal(h.getEngineWarms(), 0, 'startup must not pre-warm engine')

  // Fast double-tap into Quick mode cancels capture before reveal -> OCR never loads, engine warms only after quick window is shown.
  h.pressHotkey()
  await flush()
  h.pressHotkey()
  await flush()
  const q = h.createdWindows[2]
  h.ipc.emit('quick:loaded', { sender: q.webContents })
  await flush()
  assert.equal(h.getOcrInits(), 0, 'double-tap quick mode must never initialize OCR')
  assert.equal(h.getEngineWarms(), 0, 'engine warm waits until quick floating window is visible')

  h.ipc.emit('quick:ready', { sender: q.webContents })
  assert.equal(q.visible, true)
  for (let i = 0; i < 25 && h.getEngineWarms() < 1; i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(h.getEngineWarms(), 1, 'engine warms right after quick window reveals')
  assert.equal(h.getOcrInits(), 0, 'quick mode still leaves OCR unloaded')
  h.ipc.emit('quick:close', { sender: q.webContents })

  // First real screenshot capture: during captureAll(), presentCaptures(), and showOverlayWindow(opacity=0), neither OCR nor engine warm blocks UI reveal.
  h.ipc.emit('capture:start')
  await flush()
  await flush()
  assert.equal(h.getOcrInits(), 0, 'captureAll and presentCaptures must not block on cold OCR init')
  assert.equal(h.getEngineWarms(), 1, 'captureAll and presentCaptures must not block on engine warm')

  h.ipc.emit('overlay:frame-ready', { sender: w1.webContents })
  h.ipc.emit('overlay:frame-ready', { sender: w2.webContents })
  assert.equal(w1.opacity, 0)
  assert.equal(h.getOcrInits(), 0, 'opacity=0 pre-paint must finish before OCR warm starts')

  // Monitor 1 reveals; Monitor 2 has not revealed yet -> short grace window avoids stalling Monitor 2 reveal.
  h.ipc.emit('overlay:visible', { sender: w1.webContents })
  assert.equal(w1.opacity, 1)
  assert.equal(h.getOcrInits(), 0)

  // Monitor 2 reveals -> all displays visible on screen -> entrance animation (~300ms) runs uncontended before background warm fires.
  h.ipc.emit('overlay:visible', { sender: w2.webContents })
  assert.equal(w2.opacity, 1)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(h.getOcrInits(), 0, 'OCR warm must not contend with the ~300ms entrance animation')
  assert.equal(h.getEngineWarms(), 1, 'engine warm must not contend with the ~300ms entrance animation')
  for (let i = 0; i < 50 && (h.getOcrInits() < 1 || h.getEngineWarms() < 2); i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(h.getOcrInits(), 1, 'OCR warms in background right after entrance animation settles')
  assert.equal(h.getEngineWarms(), 2, 'engine warms in background right after entrance animation settles')
  h.ipc.emit('overlay:close')
})

test('WinSpaceHotkey setCaptureSpace skips blocking revision roundtrip when Super+Space hook is already active', async () => {
  const workers = []
  let revisionAcks = 0
  class FakeWorker extends EventEmitter {
    constructor(_script, opts) {
      super()
      this.state = new Int32Array(opts.workerData)
      Atomics.store(this.state, 1, 77)
      workers.push(this)
      setImmediate(() => this.emit('message', 'ready'))
    }
    unref() {}
  }
  const koffi = {
    load: () => ({
      func: () => () => {
        const w = workers.at(-1)
        const rev = w ? Atomics.load(w.state, 7) : 0
        // Only reply if a new revision was actually requested via apply().
        if (w && rev > revisionAcks) {
          revisionAcks = rev
          setImmediate(() => w.emit('message', { revision: rev, ok: true }))
        }
        return 1
      }
    })
  }
  const stateMod = loadTs('src/main/win-space-state.ts')
  const { WinSpaceHotkey } = loadTs('src/main/win-space.ts', {
    'node:worker_threads': { Worker: FakeWorker },
    koffi,
    './win-space-state': stateMod
  })

  const hk = new WinSpaceHotkey()
  hk.configure(noop, noop, noop)
  assert.equal(await hk.setMode(1), true)
  assert.equal(revisionAcks, 1)

  // With mode=1 hook already confirmed active, setCaptureSpace(true) and setCaptureSpace(false) must resolve without incrementing revision or awaiting worker IPC.
  assert.equal(await hk.setCaptureSpace(true, 3000), true)
  assert.equal(Atomics.load(workers[0].state, stateMod.KEY_STATE.capture), 1)
  assert.equal(revisionAcks, 1, 'must not wait for a new revision roundtrip when hook is already active')

  assert.equal(await hk.setCaptureSpace(false), true)
  assert.equal(Atomics.load(workers[0].state, stateMod.KEY_STATE.capture), 0)
  assert.equal(revisionAcks, 1)
  hk.stop()
})

test('listWindowsWin32 walks top-level Z-order in one pass without GetWindowTextW, filters cloaked/tool/click-through/own/desktop windows, and uses DWM extended bounds', () => {
  // Z-order chain (front to back):
  // 10 -> valid app with DWM extended frame bounds (excludes 7px invisible resize border)
  // 11 -> excluded overlay HWND
  // 12 -> own process window (pid 42)
  // 13 -> minimized window
  // 14 -> click-through OSD (WS_EX_LAYERED | WS_EX_TRANSPARENT)
  // 15 -> tool window without WS_EX_APPWINDOW (e.g. taskbar / floating tooltip)
  // 16 -> tool window WITH WS_EX_APPWINDOW -> must be included!
  // 17 -> DWM-cloaked background UWP / other virtual desktop window
  // 18 -> Progman desktop wallpaper host
  // 19 -> valid classic window where DWM fails -> falls back to GetWindowRect
  // 20 -> tiny 20x20 helper window -> skipped
  // 10 -> cycle back to 10 (must terminate safely)
  const chain = new Map([
    [10, { next: 11, vis: 1, iconic: 0, ex: 0, pid: 100, cloaked: 0, cls: 'Chrome_WidgetWin_1', dwm: [107, 50, 907, 650], raw: [100, 50, 914, 657] }],
    [11, { next: 12, vis: 1, iconic: 0, ex: 0, pid: 100, cloaked: 0, cls: 'App', dwm: [0, 0, 500, 500] }],
    [12, { next: 13, vis: 1, iconic: 0, ex: 0, pid: 42, cloaked: 0, cls: 'Chrome_WidgetWin_1', dwm: [0, 0, 500, 500] }],
    [13, { next: 14, vis: 1, iconic: 1, ex: 0, pid: 101, cloaked: 0, cls: 'App', dwm: [0, 0, 500, 500] }],
    [14, { next: 15, vis: 1, iconic: 0, ex: 0x00080020, pid: 102, cloaked: 0, cls: 'OSD', dwm: [0, 0, 500, 500] }],
    [15, { next: 16, vis: 1, iconic: 0, ex: 0x00000080, pid: 103, cloaked: 0, cls: 'Shell_TrayWnd', dwm: [0, 1040, 1920, 1080] }],
    [16, { next: 17, vis: 1, iconic: 0, ex: 0x00040080, pid: 104, cloaked: 0, cls: 'ToolApp', dwm: [200, 120, 700, 520] }],
    [17, { next: 18, vis: 1, iconic: 0, ex: 0, pid: 105, cloaked: 2, cls: 'ApplicationFrameWindow', dwm: [0, 0, 800, 600] }],
    [18, { next: 19, vis: 1, iconic: 0, ex: 0, pid: 106, cloaked: 0, cls: 'Progman', dwm: [0, 0, 1920, 1080] }],
    [19, { next: 20, vis: 1, iconic: 0, ex: 0, pid: 107, cloaked: 0, cls: 'ClassicWnd', dwm: null, raw: [40, 60, 440, 360] }],
    [20, { next: 10, vis: 1, iconic: 0, ex: 0, pid: 108, cloaked: 0, cls: 'Tiny', dwm: [0, 0, 20, 20] }]
  ])
  const boundFuncs = []
  const native = {
    GetTopWindow: () => 10,
    GetWindow: (hwnd, cmd) => (cmd === 2 ? (chain.get(hwnd)?.next ?? 0) : 0),
    IsWindowVisible: (hwnd) => chain.get(hwnd)?.vis ?? 0,
    IsIconic: (hwnd) => chain.get(hwnd)?.iconic ?? 0,
    GetWindowLongW: (hwnd) => chain.get(hwnd)?.ex ?? 0,
    GetWindowThreadProcessId: (hwnd, outPid) => { if (outPid) outPid[0] = chain.get(hwnd)?.pid ?? 0; return 1 },
    GetWindowRect: (hwnd, outRect) => {
      const r = chain.get(hwnd)?.raw
      if (!r) return 0
      outRect[0] = r[0]; outRect[1] = r[1]; outRect[2] = r[2]; outRect[3] = r[3]
      return 1
    },
    GetClassNameW: (hwnd, outName) => {
      const s = chain.get(hwnd)?.cls ?? ''
      for (let i = 0; i < s.length; i++) outName[i] = s.charCodeAt(i)
      return s.length
    },
    DwmGetWindowAttribute: (hwnd, attr, outVal) => {
      const info = chain.get(hwnd)
      if (!info) return -1
      if (attr === 14) { outVal[0] = info.cloaked; return 0 }
      if (attr === 9) {
        if (!info.dwm) return -1
        outVal[0] = info.dwm[0]; outVal[1] = info.dwm[1]; outVal[2] = info.dwm[2]; outVal[3] = info.dwm[3]
        return 0
      }
      return -1
    }
  }
  const koffi = {
    load: () => ({
      func: (sig) => {
        const name = sig.match(/__stdcall (\w+)\(/)[1]
        boundFuncs.push(name)
        return native[name] ?? (() => 0)
      }
    })
  }
  const winapi = loadTs('src/main/winapi.ts', { koffi }, { Uint16Array, Uint32Array })
  assert.equal(boundFuncs.includes('GetWindowTextW'), false, 'must never bind blocking GetWindowTextW')
  const wins = winapi.listWindowsWin32(new Set([11]), 42)
  assert.deepEqual(plain(wins), [
    { x: 107, y: 50, w: 800, h: 600 },
    { x: 200, y: 120, w: 500, h: 400 },
    { x: 40, y: 60, w: 400, h: 300 }
  ])
})

test('Windows captureAll prioritizes cursor monitor capture scheduling, preserves display order, and bypasses node-screenshots Window.all', async () => {
  const shotOrder = []
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
  ]
  const mkMon = (x) => ({
    id: () => 0,
    x: () => x,
    y: () => 0,
    width: () => 1920,
    height: () => 1080,
    captureImage: async () => {
      shotOrder.push(x)
      return { width: 1920, height: 1080, toRaw: async () => Buffer.alloc(16) }
    }
  })
  const mod = loadTs('src/main/capture.ts', {
    electron: { screen: { getAllDisplays: () => displays, dipToScreenRect: (_w, b) => b } },
    './capture-geometry': loadTs('src/main/capture-geometry.ts'),
    './winapi': {
      listWindowsWin32: () => [{ x: 2020, y: 50, w: 600, h: 400 }]
    },
    'node-screenshots': {
      Monitor: { all: () => [mkMon(0), mkMon(1920)] },
      Window: { all: () => assert.fail('Windows captureAll must use listWindowsWin32 instead of blocking Window.all()') }
    }
  })

  const caps = await mod.captureAll(new Set(), false, { priorityDisplayId: 2 })
  assert.deepEqual(shotOrder, [1920, 0], 'cursor monitor (id=2) must enqueue captureImage() first')
  assert.deepEqual(plain(caps.map((c) => c.display.id)), [1, 2], 'returned captures preserve display list order')
  assert.deepEqual(plain(caps[0].windows), [])
  assert.deepEqual(plain(caps[1].windows), [{ x: 100, y: 50, w: 600, h: 400 }])
})





