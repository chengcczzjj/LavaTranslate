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
  const native = {
    GetAsyncKeyState: () => 0,
    GetForegroundWindow: () => 999,
    GetWindowThreadProcessId: () => 222,
    AttachThreadInput: (from, to, attach) => { log.push(['attach', from, to, attach]); return attachAllowed },
    SetForegroundWindow: (hwnd) => { log.push(['fg', hwnd]); return attachAllowed },
    BringWindowToTop: (hwnd) => { log.push(['bringTop', hwnd]); return 1 },
    SetWindowPos: (hwnd, after, _x, _y, _w, _h, flags) => {
      log.push(['swp', hwnd, after, flags])
      if (after === -2) exStyle &= ~0x00000008
      if (after === -1) exStyle |= 0x00000008
      return 1
    },
    ShowWindow: (hwnd, cmd) => { log.push(['showWindow', hwnd, cmd]); iconic = 0; return 1 },
    IsIconic: () => iconic,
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
    getDisplayNearestPoint: () => displays[0]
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
    setAlwaysOnTop(flag, level) { events.push(['aot', this.id, flag, level, this.visible]) }
    setMenu() {}
    setBounds(b) { this.bounds = b; events.push(['bounds', this.id]) }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; events.push(['pos', this.id, x, y]) }
    getBounds() { return this.bounds }
    setOpacity(v) { this.opacity = v; events.push(['opacity', this.id, v]) }
    getOpacity() { return this.opacity }
    setIgnoreMouseEvents(v) { events.push(['ignoreMouse', this.id, v]) }
    show() { this.visible = true; events.push(['show', this.id]) }
    showInactive() { this.visible = true; events.push(['showInactive', this.id]) }
    hide() { this.visible = false; events.push(['hide', this.id]) }
    focus() { this.focused = true; events.push(['focus', this.id]) }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    isMinimized() { return this.minimized }
    restore() { this.minimized = false; events.push(['restore', this.id]) }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.visible = false; events.push(['destroy', this.id]); this.emit('closed') }
    loadFile(file) { this.loadedFile = file }
    loadURL(url) { this.loadedFile = url }
    getNativeWindowHandle() { const b = Buffer.alloc(8); b.writeUInt32LE(this.id, 0); return b }
  }
  const winSpaceCalls = []
  let onHotkeyPress = noop
  class FakeWinSpace {
    constructor() { this.scrollHeld = false }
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
  const defaultCaptureAll = async () => displays.map((display) => ({
    display, width: 1920, height: 1080, scale: 1, rgba: Buffer.alloc(4), windows: []
  }))
  const captureAll = opts.captureAll ? () => opts.captureAll(displays) : defaultCaptureAll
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
    './capture': { captureAll, cropRgba: noop, rgbaToBgra: noop },
    './credentials': { chatgptSession: () => null, findOpenAISources: () => [], resolveProvider: () => null },
    '../core/detect': { detectProvider: noop },
    '../core/lang': { langFor: noop },
    '../core/platform': { setPlatform: noop },
    './ocr': { PaddleOcr: class {} },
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
      hwndOf: (b) => b.readUInt32LE(0),
      keyDown: () => false,
      VK_SPACE: 0x20,
      isTopmost: () => true,
      promoteOverlay: (hwnd, active) => { winapiCalls.push(['promote', hwnd, active]); events.push(['promote', hwnd, active]) },
      ensureTopmost: (hwnd, reset) => { winapiCalls.push(['ensureTopmost', hwnd, reset]); events.push(['ensureTopmost', hwnd, reset]) }
    },
    './macos': { configureMacOverlay: noop, ensureKeyMonitoring: async () => true, ensureScreenCapture: async () => true, isMac: false, macSpaceDown: () => null, macSettingsStatus: () => null, openMacSettings: noop },
    '../shared/hotkeys': { acceleratorLabel: (v) => v },
    '../shared/pin': loadTs('src/shared/pin.ts'),
    '../shared/quick': loadTs('src/shared/quick.ts'),
    '../shared/mac-update': { macUpdateText: () => '' },
    './win-space': { WinSpaceHotkey: FakeWinSpace },
    '../core/translator': { OpenAIEngine: class {}, TranslateError: Error },
    './chatgpt': { cancelSignIn: noop, listPlanModels: noop, refresh: noop, SignInExpired: Error, signIn: noop },
    './devtest': { fakeModelServer: noop, FixtureEngine: class {}, MockEngine: class {}, runAutotest: noop, runEngineTest: noop, runI18nShots: noop, runPassTest: noop, runReview: noop, runSignInTest: noop },
    './diagnostics': { logError: (kind, detail) => { errors.push([kind, detail]); return null } }
  })
  return { mod, ipc, handlers, app, powerMonitor, createdWindows, events, errors, winapiCalls, winSpaceCalls, pressHotkey: () => onHotkeyPress(false) }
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

  // 2. Second tap arrives after frame-ready but within the deferred reveal window: capture overlays never flash visible.
  const h2 = overlayHarness()
  await h2.mod.startup
  const [b1, b2] = h2.createdWindows
  h2.ipc.emit('overlay:ready', { sender: b1.webContents })
  h2.ipc.emit('overlay:ready', { sender: b2.webContents })

  h2.pressHotkey()
  await flush()
  await flush()
  h2.ipc.emit('overlay:frame-ready', { sender: b1.webContents })
  h2.ipc.emit('overlay:frame-ready', { sender: b2.webContents })
  assert.equal(b1.visible, false, 'first hotkey press defers showing primary capture overlay')
  assert.equal(b2.visible, false, 'first hotkey press defers showing secondary capture overlay')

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
  assert.equal(b1.visible, false, 'primary full-screen capture overlay never flashes visible')
  assert.equal(b2.visible, false, 'secondary display is never shown on fast double-tap')
  assert.deepEqual(b1.sent, [['overlay:reset', undefined]])
  assert.deepEqual(b2.sent, [['overlay:reset', undefined]])

  // Wait past deferred reveal window to verify both capture timers were cancelled.
  await new Promise((r) => setTimeout(r, 290))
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


