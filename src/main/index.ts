import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
  type Display,
  type WebContents
} from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  LANGUAGES,
  providerInfo,
  type CaptureFrame,
  type EngineStatus,
  type LiveConfigPatch,
  type LivePillLayoutMsg,
  type LivePointerBeginMsg,
  type LiveStartPayload,
  type LocalModelState,
  type OcrLine,
  type ModelInfo,
  type ReplyEvent,
  type ReplyStartMsg,
  type OpenAISource,
  type PinPayload,
  type ProviderId,
  type QuickBoxMsg,
  type QuickLayoutMsg,
  type QuickShowMsg,
  type Rect,
  type Settings,
  type SettingsPatch,
  type TranslateEvent,
  type TranslateRequestMsg
} from '../shared/types'
import { captureAll, cropRgba, preloadCapture, rgbaToBgra, sameRegionRgba, type DisplayCapture } from './capture'
import { chatgptSession, findOpenAISources, resolveProvider } from './credentials'
import { detectProvider } from '../core/detect'
import { langFor } from '../core/lang'
import { setPlatform } from '../core/platform'
import { OcrClient } from './ocr-client'
import { matchesTargetLanguage } from './ocr-language'
import { refreshPrices, sortByPrice } from './pricing'
import { check as checkUpdate, initUpdater, installNow, setAutoUpdate, updateState } from './updater'
import { settings } from './settings'
import { submitOfflineVote } from './offline-survey'
import { secretLocked } from './secrets'
import { errorText, t, uiLang } from './i18n'
import { langBase, providerName, UI_LANGS } from '../shared/i18n'
import {
  ensureTopmost,
  focusWindowAt,
  foregroundWindow,
  hideWindowNative,
  hwndOf,
  isTopmost,
  isWindowVisible,
  keyDown,
  promoteOverlay,
  restoreForeground,
  VK_SPACE,
  warmWin32
} from './winapi'
import {
  configureMacOverlay,
  ensureKeyMonitoring,
  ensureScreenCapture,
  hasScreenCapturePermission,
  isMac,
  isPermissionDialogOpen,
  macSpaceDown,
  macSettingsStatus,
  onBeforePermissionDialog,
  openMacSettings,
  prepareMacPermissions,
  reportScreenCaptureDenied,
  resetMacPermission
} from './macos'
import { acceleratorLabel } from '../shared/hotkeys'
import { PIN_COMPACT_SIZE, PIN_MARGIN } from '../shared/pin'
import { clampQuickDrag, initialQuickOrigin, QUICK_DEFAULT_H, resolveQuickWindow, type QuickOrigin } from '../shared/quick'
import { macUpdateText } from '../shared/mac-update'
import { WinSpaceHotkey } from './win-space'
import {
  OpenAIEngine,
  TranslateError,
  exportModelCaps,
  importModelCaps,
  type Engine
} from '../core/translator'
import { HY_MT3_TOTAL_BYTES, LocalModelManager } from './local-model'
import { cancelSignIn, listPlanModels, refresh as refreshChatGPT, SignInExpired, signIn as signInChatGPT } from './chatgpt'
import { EventEmitter } from 'node:events'
import { logError } from './diagnostics'

// 模型请求走 Chromium 网络栈（系统代理、HTTP/2）
setPlatform({
  fetch: ((input: any, init?: any) => net.fetch(input, init)) as typeof fetch,
  preconnect: (url) => session.defaultSession.preconnect({ url, numSockets: 2 })
})

const isDev = !app.isPackaged
const resources = isDev ? join(__dirname, '../../resources') : process.resourcesPath
const preload = join(__dirname, '../preload/index.js')
/** 窗口图标：.ico 含 16~256 多种尺寸，任务栏、Alt+Tab 都清晰 */
const appIcon = join(resources, process.platform === 'win32' ? 'icon.ico' : 'icon.png')
const AUTOTEST = !!process.env.LENS_AUTOTEST || !!process.env.LENS_REVIEW
let fixtureEngine: Engine | null = null
let mockEngine: Engine | null = null
let mockTranslateCalls: (() => number) | null = null
const pipeline = new EventEmitter()

// 自测数据目录由 bootstrap 在导入原生模块前设置。
// LENS_AUTOTEST_SEED=<settings.json>：自测前放一份指定的设置（检查旧格式迁移等）
if (AUTOTEST && process.env.LENS_AUTOTEST_SEED) {
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(join(app.getPath('userData'), 'settings.json'), readFileSync(process.env.LENS_AUTOTEST_SEED))
}
if (!app.requestSingleInstanceLock()) app.quit()

// 开发 / 测试运行用另一个 ID：同一个 ID 会和已安装的版本归成一组，任务栏就可能显示 electron.exe 的图标
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'com.lavatranslate.app' : 'com.lavatranslate.app.dev')
// 隐藏的遮罩窗口也要及时绘制新截图
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

let tray: Tray | null = null
let settingsWin: BrowserWindow | null = null
let quitting = false
const ocr = new OcrClient(join(resources, 'models'))
let engine: Engine | null = null
const localModel =
  typeof LocalModelManager === 'function'
    ? new LocalModelManager({
        userDataDir: () => app.getPath('userData'),
        resourcesDir: () => resources,
        customModelPath: () => settings.get().localModelPath ?? '',
        fetchFn: ((input: any, init?: any) => net.fetch(input, init)) as typeof fetch,
        onStateChange: (st) => {
          if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('local:state', st)
        },
        onErrorLog: (ctx, err) => logError(ctx, err)
      })
    : null

function currentLocalState(): LocalModelState {
  return (
    localModel?.state() ?? {
      engineReady: false,
      ready: false,
      loaded: false,
      totalBytes: HY_MT3_TOTAL_BYTES ?? 1348432160,
      downloadedBytes: 0,
      percent: 0,
      speedBytesPerSec: 0,
      phase: 'idle'
    }
  )
}

function modelCapsPath(): string | null {
  return typeof app.getPath === 'function' ? join(app.getPath('userData'), 'model-caps.json') : null
}

function loadModelCaps() {
  if (typeof importModelCaps !== 'function') return
  const p = modelCapsPath()
  if (!p || !existsSync(p)) return
  try {
    importModelCaps(JSON.parse(readFileSync(p, 'utf8')))
  } catch {
    /* 缓存文件损坏时忽略并重新学习 */
  }
}

let capsSaveTimer: NodeJS.Timeout | null = null
let lastSavedCaps = ''

function flushModelCaps() {
  if (capsSaveTimer) {
    clearTimeout(capsSaveTimer)
    capsSaveTimer = null
  }
  if (typeof exportModelCaps !== 'function') return
  const p = modelCapsPath()
  if (!p) return
  const json = JSON.stringify(exportModelCaps())
  if (json === lastSavedCaps || json === '{}') return
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(p, json)
    lastSavedCaps = json
  } catch {
    /* 写盘失败不影响主流程 */
  }
}

function scheduleSaveModelCaps() {
  if (typeof exportModelCaps !== 'function') return
  const json = JSON.stringify(exportModelCaps())
  if (json === lastSavedCaps || json === '{}') return
  if (capsSaveTimer) clearTimeout(capsSaveTimer)
  capsSaveTimer = setTimeout(flushModelCaps, 1500)
  capsSaveTimer.unref?.()
}

// ------------------------------------------------------------------ 页面加载
function loadPage(win: BrowserWindow, page: 'overlay' | 'quick' | 'settings' | 'pin' | 'live', query?: Record<string, string>) {
  win.webContents.on('did-fail-load', (_event, code, description) => logError(`${page} load`, `${code}: ${description}`))
  win.webContents.on('preload-error', (_event, _path, error) => logError(`${page} preload`, error))
  win.webContents.on('render-process-gone', (_event, details) => {
    logError(`${page} renderer`, details.reason)
    if (page === 'overlay') {
      void hideOverlays(true)
      recreateOverlayFor(win)
    }
    if (page === 'quick') destroyQuickWindow(win)
    if (page === 'live') liveController?.stop()
    if (page === 'settings') void registerHotkey(settings.get().hotkey)
  })
  win.on('unresponsive', () => {
    logError(`${page} unresponsive`, 'window became unresponsive')
    if (page === 'overlay') void hideOverlays(true)
    if (page === 'quick') hideQuickWindow()
    if (page === 'live') liveController?.stop()
    if (page === 'settings') void registerHotkey(settings.get().hotkey)
  })
  if (isMac) {
    if (process.env.LENS_DIAGNOSTIC) {
      win.webContents.on('did-finish-load', () => console.log('[page loaded]', page))
      win.webContents.on('console-message', (event) => console.log('[renderer]', page, event.message))
    }
  }
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : ''
    win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/${page}.html${qs}`)
  } else if (query) {
    win.loadFile(join(__dirname, `../renderer/${page}.html`), { query })
  } else {
    win.loadFile(join(__dirname, `../renderer/${page}.html`))
  }
}

// ------------------------------------------------------------------ 引擎
function buildEngine(s: Settings): Engine | null {
  engine?.dispose()
  if (mockEngine) return (engine = mockEngine)
  engine = engineFor(s)
  return engine
}

/** 按当前服务创建引擎；开启本地翻译时优先走内置推理引擎与混元 Hy-MT3，没就绪或没填 Key 时返回 null */
function engineFor(s: Settings, id = s.provider): Engine | null {
  if (s.localTranslate) {
    if (!localModel) return null
    const st = localModel.state()
    if (!st.engineReady || !st.ready) return null
    return localModel.createEngine()
  }
  if (typeof resolveProvider !== 'function') return null
  const r = resolveProvider(s, id)
  if (!r || !r.model) return null
  return new OpenAIEngine({ baseURL: r.baseURL, apiKey: r.apiKey }, r.model, { api: r.info.api, chatExtra: r.info.chatExtra })
}

/**
 * 正在进行的刷新，同时发起的请求共用这一次：refresh token 每刷新一次就换新、旧的作废，
 * 两个请求各拿旧 token 刷新会被当成重复使用，OpenAI 可能因此吊销整个登录
 */
let refreshing: Promise<string | null> | null = null

/**
 * ChatGPT 登录：令牌快过期时先刷新再用；force 表示令牌被拒，不管有效期都刷新一次。
 * 返回 null 表示可以继续，否则是显示给用户的原因
 */
function ensureFreshToken(id?: ProviderId, force = false): Promise<string | null> {
  const s = settings.get()
  if (id === undefined && s.localTranslate) return Promise.resolve(null)
  const target = id ?? s.provider
  if (target !== 'chatgpt') return Promise.resolve(null)
  refreshing ??= refreshChatGPTToken(force).finally(() => (refreshing = null))
  return refreshing
}

async function refreshChatGPTToken(force: boolean): Promise<string | null> {
  const s = settings.get()
  const sess = chatgptSession(s)
  if (!sess) return null
  if (s.providers.chatgpt?.expired) return t('chatgpt.expired')
  if (!force && sess.expiresAt - Date.now() > 120_000) return null
  // 刷新期间重新登录或退出了：结果属于旧登录，不能覆盖
  const stillCurrent = () => chatgptSession(settings.get())?.refreshToken === sess.refreshToken
  try {
    const next = await refreshChatGPT(sess)
    if (stillCurrent()) settings.update({ providers: { chatgpt: { key: JSON.stringify(next) } } })
    return null
  } catch (e) {
    logError('chatgpt refresh', e)
    if (!stillCurrent()) return null
    if (e instanceof SignInExpired) {
      // 登录信息留着（重新登录时沿用 client_id、预填账号），只是标记失效，设置页据此提示重新登录
      settings.update({ providers: { chatgpt: { expired: true } } })
      return t('chatgpt.expired')
    }
    // 网络等临时问题：登录还在，令牌没过期就继续用，过期了只能稍后再试
    if (!force && sess.expiresAt > Date.now()) return null
    return t('chatgpt.refreshFailed', { msg: e instanceof Error ? e.message : String(e) })
  }
}

/** 用 ChatGPT 登录时令牌被拒（401）：强制刷新一次。刷新得了说明登录还在，提示重试；刷新不了就是登录已失效 */
async function chatgptAuthProblem(err: unknown): Promise<string | null> {
  const cur = settings.get()
  if (cur.localTranslate || !(err instanceof TranslateError) || err.code !== 'auth' || cur.provider !== 'chatgpt') return null
  return (await ensureFreshToken('chatgpt', true)) ?? t('chatgpt.reverified')
}

function engineStatus(): EngineStatus {
  const s = settings.get()
  const info = providerInfo(s.provider)
  if (s.localTranslate) {
    const st = currentLocalState()
    if (!st.engineReady) {
      return { provider: info.id, local: true, ok: false, detail: t('local.noEngine') }
    }
    if (!st.ready) {
      const detail =
        st.phase === 'downloading'
          ? t('local.statusDownloading', { p: st.percent })
          : st.phase === 'verifying'
            ? t('local.verifying')
            : t('local.needDownload')
      return { provider: info.id, local: true, ok: false, detail }
    }
    return { provider: info.id, local: true, ok: true, detail: `Hy-MT3-1.8B · ${t('local.where')}` }
  }
  if (secretLocked(s.providers[info.id]?.key ?? '')) {
    return { provider: info.id, ok: false, locked: true, detail: uiLang().startsWith('zh')
      ? '旧版 Key 已加密，请重新填写一次 API Key。'
      : 'Your old key is encrypted. Enter your API key again.' }
  }
  const r = resolveProvider(s)
  if (!r)
    return {
      provider: info.id,
      ok: false,
      detail:
        info.id === 'chatgpt'
          ? s.providers.chatgpt?.expired
            ? t('chatgpt.expired')
            : t('status.noChatGPT')
          : info.id === 'custom' && s.providers.custom?.key ? t('status.noBaseUrl') : t('status.noKey')
    }
  if (!r.model) return { provider: info.id, ok: false, detail: t('status.noModel', { name: providerName(info.id, uiLang()) }) }
  let where = providerName(info.id, uiLang())
  if (info.id === 'custom' || s.providers[info.id]?.baseUrl) {
    try {
      where = new URL(r.baseURL).host
    } catch {
      where = r.baseURL
    }
  }
  if (info.id === 'chatgpt') where = t('status.plan', { who: s.providers.chatgpt?.label || t('status.signedIn') })
  return { provider: info.id, ok: true, detail: `${r.model} · ${where}` }
}

// ------------------------------------------------------------------ 遮罩窗口
interface Overlay {
  win: BrowserWindow
  displayId: number
  loaded: boolean
  ready: Promise<void>
  markReady: () => void
}
const overlays = new Map<number, Overlay>()
const showTimers = new Map<number, NodeJS.Timeout>()
const revealTimers = new Map<number, NodeJS.Timeout>()
let captures = new Map<number, DisplayCapture>()
let overlayActive = false
/** 每次开始 / 取消都换代，防止权限框或截图返回后重新打开已经取消的界面。 */
let captureGeneration = 0
/** 每次隐藏换代，用于取消正在进行的淡出并避免旧 Promise 清理新隐藏状态。 */
let hideGeneration = 0
let hidingToken = 0
/** Windows 打开遮罩前的前台窗口句柄；关闭遮罩时交还焦点，避免多屏隐藏后焦点悬空或切错屏幕。 */
let prevForeground = 0
const fadeCancels = new Set<() => void>()

function isOverlayWindowAlive(o: Overlay): boolean {
  return typeof o.win.isDestroyed !== 'function' || !o.win.isDestroyed()
}

function isOverlayHealthy(o: Overlay): boolean {
  if (!isOverlayWindowAlive(o)) return false
  if (typeof o.win.webContents.isCrashed === 'function' && o.win.webContents.isCrashed()) return false
  return true
}

function overlayHwnds(): number[] {
  if (process.platform !== 'win32') return []
  const list: number[] = []
  for (const o of overlays.values()) {
    if (!isOverlayWindowAlive(o) || typeof o.win.getNativeWindowHandle !== 'function') continue
    const hwnd = hwndOf(o.win.getNativeWindowHandle())
    if (hwnd) list.push(hwnd)
  }
  return list
}

function isNativeVisible(o: Overlay): boolean {
  if (process.platform !== 'win32' || !isOverlayWindowAlive(o) || typeof o.win.getNativeWindowHandle !== 'function') return false
  return !!isWindowVisible?.(hwndOf(o.win.getNativeWindowHandle()))
}

function rememberForeground() {
  if (process.platform !== 'win32') return
  const fg = foregroundWindow?.() ?? 0
  if (!fg) return
  if (!overlayHwnds().includes(fg)) prevForeground = fg
}

function clearShowTimer(displayId: number) {
  const timer = showTimers.get(displayId)
  if (!timer) return
  clearTimeout(timer)
  showTimers.delete(displayId)
}

function clearAllShowTimers() {
  for (const timer of showTimers.values()) clearTimeout(timer)
  showTimers.clear()
}

function clearRevealTimer(displayId: number) {
  const timer = revealTimers.get(displayId)
  if (!timer) return
  clearTimeout(timer)
  revealTimers.delete(displayId)
}

function destroyOverlay(displayId: number) {
  clearShowTimer(displayId)
  clearRevealTimer(displayId)
  const o = overlays.get(displayId)
  if (!o) return
  overlays.delete(displayId)
  o.markReady()
  if (typeof o.win.isDestroyed !== 'function' || !o.win.isDestroyed()) o.win.destroy?.()
}

function recreateOverlayFor(win: BrowserWindow) {
  for (const [id, o] of overlays) {
    if (o.win === win) {
      destroyOverlay(id)
      if (!quitting) syncOverlays()
      return
    }
  }
}

function rebuildAllOverlays() {
  if (quitting || overlayActive) return
  for (const id of [...overlays.keys()]) destroyOverlay(id)
  syncOverlays()
}

function createOverlay(display: Display): Overlay {
  const { x, y, width, height } = display.bounds
  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    show: false,
    frame: false,
    ...(isMac ? { type: 'panel' as const } : {}),
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    icon: appIcon,
    alwaysOnTop: false,
    hasShadow: false,
    enableLargerThanScreen: true,
    roundedCorners: false,
    thickFrame: false,
    webPreferences: { preload, sandbox: false, backgroundThrottling: false, spellcheck: false, offscreen: AUTOTEST }
  })
  const overlay: Overlay = { win, displayId: display.id, loaded: typeof win.webContents.once !== 'function', ready: Promise.resolve(), markReady: () => {} }
  if (!overlay.loaded) {
    overlay.ready = new Promise<void>((resolve) => {
      let finishTimer: NodeJS.Timeout | null = null
      let hardTimer: NodeJS.Timeout | null = null
      const done = () => {
        if (finishTimer) clearTimeout(finishTimer)
        if (hardTimer) clearTimeout(hardTimer)
        finishTimer = null
        hardTimer = null
        if (overlay.loaded) return
        overlay.loaded = true
        resolve()
      }
      overlay.markReady = done
      win.webContents.once('did-finish-load', () => {
        if (overlay.loaded || finishTimer) return
        finishTimer = setTimeout(done, 1200)
        finishTimer.unref?.()
      })
      win.webContents.once('did-fail-load', done)
      win.webContents.once('render-process-gone', done)
      win.once?.('closed', done)
      hardTimer = setTimeout(done, 2500)
      hardTimer.unref?.()
    })
  }
  win.setIgnoreMouseEvents?.(true)
  win.setOpacity?.(0)
  configureMacOverlay(win)
  if (isMac) win.webContents.on('before-input-event', (_event, input) => {
    // 这些组合键交给截图界面处理；其余仍由 macOS 的标准应用菜单处理。
    win.webContents.setIgnoreMenuShortcuts(input.meta && ['c', 's', 'r', 't', 'l'].includes(input.key.toLowerCase()))
  })
  win.setMenu(null)
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      void hideOverlays(true, true)
    }
  })
  win.on('closed', () => {
    clearShowTimer(display.id)
    clearRevealTimer(display.id)
    if (overlays.get(display.id)?.win === win) overlays.delete(display.id)
  })
  loadPage(win, 'overlay')
  return overlay
}

function syncOverlayBounds(win: BrowserWindow, bounds: Electron.Rectangle) {
  if (isMac && typeof win.getBounds === 'function') {
    const cur = win.getBounds()
    if (cur.x === bounds.x && cur.y === bounds.y && cur.width === bounds.width && cur.height === bounds.height) return
    win.setBounds(bounds)
    return
  }
  win.setBounds(bounds)
  if (process.platform === 'win32') win.setBounds(bounds)
}

function syncOverlays() {
  const displays = screen.getAllDisplays()
  const ids = new Set(displays.map((d) => d.id))
  for (const [id, o] of overlays) {
    if (!ids.has(id) || !isOverlayHealthy(o)) {
      destroyOverlay(id)
    }
  }
  for (const d of displays) {
    const o = overlays.get(d.id)
    if (!o) overlays.set(d.id, createOverlay(d))
    else syncOverlayBounds(o.win, d.bounds)
  }
  reclampQuickWindow()
}

function overlayOf(wc: WebContents): Overlay | undefined {
  for (const o of overlays.values()) if (o.win.webContents === wc) return o
  return undefined
}

ipcMain.on('overlay:ready', (e) => {
  overlayOf(e.sender)?.markReady()
})

let tHotkey = 0
/** 连按两次快捷键的间隔上限；比键盘自动重复的延迟（约 500ms）短，按住不放不会误触发 */
const DOUBLE_PRESS_MS = 400
/**
 * 抓屏完成后主进程立即上屏（0ms 等待），让鼠标瞬间变为十字准星并可零延迟拖拽/点击；
 * 屏幕黑色压暗遮罩与提示条则由 DOUBLE_TAP_DIM_HOLD_MS 在渲染层延后（鼠标一动或按下即刻提前浮现），
 * 从而在 Windows 与 macOS 上同时实现「单击秒进框选」与「双击进入快速输入零黑屏闪烁」。
 */
const CAPTURE_REVEAL_DELAY_MS = 0
const DOUBLE_TAP_DIM_HOLD_MS = 190
let lastHotkey = 0
let captureRevealAt = 0
let captureDimAt = 0
let framesShown = false
let expectedRevealDisplays = 0
let hiding: Promise<void> | null = null

function relativeWorkArea(display: Display): Rect {
  const b = display.bounds
  const wa = display.workArea ?? b
  return { x: wa.x - b.x, y: wa.y - b.y, w: wa.width, h: wa.height }
}

function displayWorkArea(display: Display): Rect {
  const wa = display.workArea ?? display.bounds
  return { x: wa.x, y: wa.y, w: wa.width, h: wa.height }
}

interface QuickWinState {
  win: BrowserWindow
  loaded: boolean
  ready: Promise<void>
  markReady: () => void
  open: boolean
  origin: QuickOrigin
  workArea: Rect
  cardH: number
  menuOpen: boolean
  menuH: number
  card: { x: number; y: number; width: number; height: number }
  bounds: { x: number; y: number; width: number; height: number }
  box: QuickBoxMsg
}

let quickState: QuickWinState | null = null
let quickGeneration = 0
let quickSessionId = 0
let quickRevealTimer: NodeJS.Timeout | null = null
let quickWarmTimer: NodeJS.Timeout | null = null
let quickDragTimer: NodeJS.Timeout | null = null

function clearQuickRevealTimer() {
  if (!quickRevealTimer) return
  clearTimeout(quickRevealTimer)
  quickRevealTimer = null
}

function clearQuickWarmTimer() {
  if (!quickWarmTimer) return
  clearTimeout(quickWarmTimer)
  quickWarmTimer = null
}

function scheduleQuickBackendWarm(generation = quickGeneration) {
  clearQuickWarmTimer()
  quickWarmTimer = setTimeout(() => {
    quickWarmTimer = null
    if (quitting || generation !== quickGeneration || !quickState?.open || modalDialogOpen()) return
    ;(engine ?? buildEngine(settings.get()))?.warm?.()
    void ensureFreshToken()
  }, 16)
  quickWarmTimer.unref?.()
}

function stopQuickDrag() {
  if (!quickDragTimer) return
  clearInterval(quickDragTimer)
  quickDragTimer = null
}

function isQuickHealthy(state: QuickWinState | null): state is QuickWinState {
  if (!state) return false
  const w = state.win
  if (typeof w.isDestroyed === 'function' && w.isDestroyed()) return false
  const wc = w.webContents
  if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false
  if (typeof wc.isCrashed === 'function' && wc.isCrashed()) return false
  return true
}

function sameQuickBox(a: QuickBoxMsg, b: QuickBoxMsg) {
  return a.cardLeft === b.cardLeft &&
    a.cardTop === b.cardTop &&
    a.cardWidth === b.cardWidth &&
    a.menuUp === b.menuUp &&
    a.menuMaxH === b.menuMaxH
}

function setQuickBounds(state: QuickWinState, b: { x: number; y: number; width: number; height: number }, force = false) {
  const prev = state.bounds
  const changed = force || prev.x !== b.x || prev.y !== b.y || prev.width !== b.width || prev.height !== b.height
  state.bounds = b
  if (!changed) return
  state.win.setBounds(b)
  if (process.platform === 'win32') state.win.setBounds(b)
}

function applyQuickBounds(state: QuickWinState, sendBox = true, force = false) {
  if (!isQuickHealthy(state)) return
  const layout = resolveQuickWindow(state.origin, state.cardH, state.workArea, state.menuOpen, state.menuH)
  const nextBox: QuickBoxMsg = {
    cardLeft: layout.cardLeft,
    cardTop: layout.cardTop,
    cardWidth: layout.cardWidth,
    menuUp: layout.menuUp,
    menuMaxH: layout.menuMaxH
  }
  state.card = layout.card
  setQuickBounds(state, layout.bounds, force)
  if (sendBox && !sameQuickBox(state.box, nextBox)) {
    state.box = nextBox
    state.win.webContents.send('quick:box', nextBox)
  } else {
    state.box = nextBox
  }
}

function reclampQuickWindow() {
  if (!quickState?.open || !isQuickHealthy(quickState)) return
  const center = {
    x: Math.round(quickState.card.x + quickState.card.width / 2),
    y: Math.round(quickState.card.y + quickState.card.height / 2)
  }
  const displays = screen.getAllDisplays()
  const match = screen.getDisplayNearestPoint?.(center) ?? displays[0]
  if (!match) return
  quickState.workArea = displayWorkArea(match)
  applyQuickBounds(quickState, true, true)
}

function destroyQuickWindow(target?: BrowserWindow) {
  if (!quickState) return
  if (target && quickState.win !== target) return
  const state = quickState
  quickState = null
  quickGeneration++
  clearQuickRevealTimer()
  clearQuickWarmTimer()
  stopQuickDrag()
  const wcId = state.win.webContents?.id
  if (wcId !== undefined) {
    replies.get(wcId)?.abort()
    replies.delete(wcId)
  }
  if (typeof state.win.isDestroyed !== 'function' || !state.win.isDestroyed()) {
    state.win.destroy?.()
  }
}

function hideQuickWindow() {
  quickGeneration++
  clearQuickRevealTimer()
  clearQuickWarmTimer()
  stopQuickDrag()
  if (!quickState) return
  const state = quickState
  const win = state.win
  state.open = false
  state.menuOpen = false
  state.menuH = 0
  if (!isQuickHealthy(state)) {
    destroyQuickWindow(win)
    return
  }
  const wcId = win.webContents?.id
  if (wcId !== undefined) {
    replies.get(wcId)?.abort()
    replies.delete(wcId)
  }
  win.setIgnoreMouseEvents?.(true)
  if (win.isVisible()) win.setOpacity?.(0)
  win.setAlwaysOnTop?.(false)
  if (win.isVisible()) win.hide()
  if (process.platform === 'win32' && typeof win.getNativeWindowHandle === 'function') {
    hideWindowNative?.(hwndOf(win.getNativeWindowHandle()))
  }
  win.webContents.send('quick:reset')
}

function ensureQuickWindow(initial: ReturnType<typeof resolveQuickWindow>, origin: QuickOrigin, workArea: Rect): QuickWinState {
  const existing = quickState
  if (existing) {
    const existingWin = existing.win
    if (isQuickHealthy(existing)) return existing
    destroyQuickWindow(existingWin)
  }
  const { x, y, width, height } = initial.bounds
  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    show: false,
    frame: false,
    ...(isMac ? { type: 'panel' as const } : {}),
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    icon: appIcon,
    alwaysOnTop: true,
    hasShadow: false,
    enableLargerThanScreen: true,
    roundedCorners: false,
    thickFrame: false,
    webPreferences: { preload, sandbox: false, backgroundThrottling: false, spellcheck: false, offscreen: AUTOTEST }
  })
  const state: QuickWinState = {
    win,
    loaded: typeof win.webContents.once !== 'function',
    ready: Promise.resolve(),
    markReady: () => {},
    open: false,
    origin,
    workArea,
    cardH: QUICK_DEFAULT_H,
    menuOpen: false,
    menuH: 0,
    card: initial.card,
    bounds: initial.bounds,
    box: {
      cardLeft: initial.cardLeft,
      cardTop: initial.cardTop,
      cardWidth: initial.cardWidth,
      menuUp: initial.menuUp,
      menuMaxH: initial.menuMaxH
    }
  }
  if (!state.loaded) {
    state.ready = new Promise<void>((resolve) => {
      let finishTimer: NodeJS.Timeout | null = null
      let hardTimer: NodeJS.Timeout | null = null
      const done = () => {
        if (finishTimer) clearTimeout(finishTimer)
        if (hardTimer) clearTimeout(hardTimer)
        finishTimer = null
        hardTimer = null
        if (state.loaded) return
        state.loaded = true
        resolve()
      }
      state.markReady = done
      win.webContents.once('did-finish-load', () => {
        if (state.loaded || finishTimer) return
        finishTimer = setTimeout(done, 1200)
        finishTimer.unref?.()
      })
      win.webContents.once('did-fail-load', done)
      win.webContents.once('render-process-gone', done)
      win.once?.('closed', done)
      hardTimer = setTimeout(done, 2500)
      hardTimer.unref?.()
    })
  }
  win.setAlwaysOnTop(true, 'floating')
  configureMacOverlay(win)
  win.setMenu(null)
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      hideQuickWindow()
    }
  })
  win.on('closed', () => {
    if (quickState?.win === win) {
      quickState = null
      clearQuickRevealTimer()
      clearQuickWarmTimer()
      stopQuickDrag()
    }
  })
  loadPage(win, 'quick')
  quickState = state
  return state
}

function showQuickWindow(state: QuickWinState, refocusInput = false) {
  clearQuickRevealTimer()
  if (quickState !== state || !state.open || overlayActive || modalDialogOpen() || !isQuickHealthy(state)) return
  if (typeof state.win.isMinimized === 'function' && state.win.isMinimized()) state.win.restore()
  state.win.setIgnoreMouseEvents?.(false)
  state.win.setAlwaysOnTop(true, 'floating')
  state.win.setOpacity?.(1)
  if (!state.win.isVisible()) state.win.show()
  if (process.platform === 'win32') promoteOverlay(hwndOf(state.win.getNativeWindowHandle()), true)
  state.win.focus()
  state.win.webContents.focus()
  if (refocusInput) state.win.webContents.send('quick:focus')
  scheduleQuickBackendWarm()
}

ipcMain.on('quick:loaded', (e) => {
  if (quickState && quickState.win.webContents === e.sender) quickState.markReady()
})

ipcMain.on('quick:ready', (e) => {
  if (!quickState || quickState.win.webContents !== e.sender) return
  if (AUTOTEST) return
  showQuickWindow(quickState)
})

ipcMain.on('quick:layout', (e, msg: QuickLayoutMsg) => {
  if (!quickState || quickState.win.webContents !== e.sender || !quickState.open) return
  if (Number.isFinite(msg.height) && msg.height > 0) quickState.cardH = msg.height
  quickState.menuOpen = Boolean(msg.menuOpen)
  quickState.menuH = quickState.menuOpen && Number.isFinite(msg.menuHeight) && msg.menuHeight > 0 ? msg.menuHeight : 0
  applyQuickBounds(quickState, true)
})

ipcMain.on('quick:drag', (e, on: boolean) => {
  stopQuickDrag()
  if (!quickState || quickState.win.webContents !== e.sender || !quickState.open || !isQuickHealthy(quickState)) return
  const state = quickState
  if (!on) {
    applyQuickBounds(state, true)
    return
  }
  const start = screen.getCursorScreenPoint()
  const startCardX = state.card.x
  const startCardY = state.card.y
  const cardW = state.card.width
  const cardH = state.card.height
  const padX = state.box.cardLeft
  const padTop = state.box.cardTop
  let lastX = start.x
  let lastY = start.y
  quickDragTimer = setInterval(() => {
    if (quickState !== state || !state.open || !isQuickHealthy(state)) return stopQuickDrag()
    const p = screen.getCursorScreenPoint()
    if (p.x === lastX && p.y === lastY) return
    lastX = p.x
    lastY = p.y
    const targetDisplay = screen.getDisplayNearestPoint(p)
    const wa = displayWorkArea(targetDisplay)
    const clamped = clampQuickDrag(startCardX + p.x - start.x, startCardY + p.y - start.y, cardW, cardH, wa)
    if (clamped.anchor !== 'top') return
    const nextX = clamped.x - padX
    const nextY = clamped.top - padTop
    state.origin = clamped
    state.workArea = wa
    state.card = { x: clamped.x, y: clamped.top, width: cardW, height: cardH }
    state.bounds = { ...state.bounds, x: nextX, y: nextY }
    if (typeof state.win.setPosition === 'function') state.win.setPosition(nextX, nextY)
    else state.win.setBounds(state.bounds)
  }, 16)
  quickDragTimer.unref?.()
})

ipcMain.on('quick:close', (e) => {
  if (quickState && quickState.win.webContents === e.sender) {
    hideQuickWindow()
    if (!overlayActive) sweepStrayOverlays()
  }
})

let saveDialogOpen = false
const permissionDialogOpen = () => typeof isPermissionDialogOpen === 'function' && isPermissionDialogOpen()
const modalDialogOpen = () => saveDialogOpen || permissionDialogOpen()
const screenPermissionGranted = () => (typeof hasScreenCapturePermission === 'function' ? hasScreenCapturePermission() : true)
onBeforePermissionDialog?.(() => hideOverlays(true))

function onHotkey() {
  if (modalDialogOpen()) {
    lastHotkey = 0
    if (permissionDialogOpen()) void hideOverlays(true)
    return
  }
  const now = Date.now()
  const double = now - lastHotkey < DOUBLE_PRESS_MS
  lastHotkey = double ? 0 : now
  if (double) startQuick()
  else void startCapture(true)
}

let captureWarmTimer: NodeJS.Timeout | null = null
const revealedDisplays = new Set<number>()

function clearCaptureWarmTimer() {
  if (!captureWarmTimer) return
  clearTimeout(captureWarmTimer)
  captureWarmTimer = null
}

/**
 * 截屏遮罩已上屏显示后，利用用户移动鼠标与拖拽框选的时间窗口后台预热翻译引擎与 OCR 会话，
 * 不与抓屏、首帧显示和入场动画争抢 CPU / GPU。OCR 在独立线程里加载，期间框选照常响应，加载好后再识别。
 */
function scheduleCaptureBackendWarm(generation = captureGeneration, delayMs = 16) {
  clearCaptureWarmTimer()
  captureWarmTimer = setTimeout(() => {
    captureWarmTimer = null
    if (quitting || !overlayActive || generation !== captureGeneration || modalDialogOpen()) return
    ;(engine ?? buildEngine(settings.get()))?.warm?.()
    void ensureFreshToken()
    if (!AUTOTEST && !mockEngine && typeof ocr.init === 'function') void ocr.init().catch(() => {})
  }, delayMs)
  captureWarmTimer.unref?.()
}

/** 直接输入一句话翻译：打开独立紧凑悬浮窗，彻底脱离全屏截屏遮罩，窗口外画面变化与鼠标操作完全穿透。 */
function startQuick() {
  if (modalDialogOpen()) {
    if (permissionDialogOpen()) void hideOverlays(true)
    return
  }
  // 立即取消并同步隐藏所有全屏截屏遮罩，确保不会残留在屏幕上或占用 Windows 空格钩子。
  void hideOverlays(true)
  if (quickState?.open && isQuickHealthy(quickState)) {
    if (quickState.win.isVisible()) showQuickWindow(quickState, true)
    return
  }
  void openQuick()
}

async function openQuick() {
  if (modalDialogOpen()) {
    if (permissionDialogOpen()) void hideOverlays(true)
    return
  }
  const generation = ++quickGeneration
  clearQuickRevealTimer()
  clearQuickWarmTimer()
  stopQuickDrag()
  const displays = screen.getAllDisplays()
  const cursor = screen.getCursorScreenPoint()
  const cursorDisplay = screen.getDisplayNearestPoint(cursor)
  const display = displays.find((d) => d.id === cursorDisplay.id) ?? displays[0]
  if (!display) return
  const workArea = displayWorkArea(display)
  const origin = initialQuickOrigin(cursor, workArea)
  const layout = resolveQuickWindow(origin, QUICK_DEFAULT_H, workArea, false, 0)
  const state = ensureQuickWindow(layout, origin, workArea)
  state.open = true
  state.origin = origin
  state.workArea = workArea
  state.cardH = QUICK_DEFAULT_H
  state.menuOpen = false
  state.menuH = 0
  state.card = layout.card
  state.box = {
    cardLeft: layout.cardLeft,
    cardTop: layout.cardTop,
    cardWidth: layout.cardWidth,
    menuUp: layout.menuUp,
    menuMaxH: layout.menuMaxH
  }
  state.win.webContents.setBackgroundThrottling?.(false)
  state.win.setOpacity?.(0)
  if (!state.loaded) {
    await state.ready
    if (generation !== quickGeneration || quickState !== state || !state.open || modalDialogOpen() || !isQuickHealthy(state)) return
  }
  setQuickBounds(state, layout.bounds, true)
  const cur = settings.get()
  const msg: QuickShowMsg = {
    sessionId: ++quickSessionId,
    tone: cur.replyTone,
    ...state.box
  }
  state.win.webContents.send('quick:show', msg)
  if (AUTOTEST) return
  quickRevealTimer = setTimeout(() => showQuickWindow(state), 260)
  quickRevealTimer.unref?.()
}

const isMacTccDenied = (err: unknown) =>
  isMac && typeof err === 'object' && err !== null && (err as { code?: string }).code === 'MAC_TCC_DENIED'

function sendCaptureFrame(
  cap: DisplayCapture,
  s: Settings,
  cursor: { x: number; y: number },
  cursorDisplayId: number,
  refresh: boolean
) {
  const o = overlays.get(cap.display.id)
  if (!o || !isOverlayHealthy(o)) return
  o.win.webContents.setBackgroundThrottling?.(false)
  const b = cap.display.bounds
  const dimDelayMs = !refresh && captureDimAt > 0 ? Math.max(0, captureDimAt - Date.now()) : 0
  const frame: CaptureFrame = {
    displayId: cap.display.id,
    width: cap.width,
    height: cap.height,
    scale: cap.scale,
    pixels: cap.rgba,
    cursor: cap.display.id === cursorDisplayId ? { x: cursor.x - b.x, y: cursor.y - b.y } : null,
    workArea: relativeWorkArea(cap.display),
    windows: cap.windows,
    targetLang: s.targetLang,
    autoTranslate: s.autoTranslate,
    displayMode: s.displayMode,
    hotkey: s.hotkey,
    replyAssist: s.replyAssist,
    replyTone: s.replyTone,
    quick: false,
    refresh,
    dimDelayMs
  }
  o.win.webContents.send('overlay:frame', frame)
}

async function startCapture(fromHotkey = false) {
  if (modalDialogOpen()) {
    if (permissionDialogOpen()) void hideOverlays(true)
    return
  }
  tHotkey = Date.now()
  refocus = false
  if (overlayActive) {
    void hideOverlays(true, true)
    return
  }
  if (!fromHotkey) hideQuickWindow()
  const generation = ++captureGeneration
  captureRevealAt = fromHotkey ? tHotkey + CAPTURE_REVEAL_DELAY_MS : 0
  captureDimAt = fromHotkey ? tHotkey + DOUBLE_TAP_DIM_HOLD_MS : 0
  clearAllShowTimers()
  clearCaptureWarmTimer()
  revealedDisplays.clear()
  if (hiding) await hiding
  if (generation !== captureGeneration || modalDialogOpen()) return
  rememberForeground()
  overlayActive = true
  // The native worker owns this short lease, even if capture blocks the main loop.
  if (process.platform === 'win32' && !AUTOTEST) {
    await winSpace.setCaptureSpace(true, 3000)
    if (generation !== captureGeneration || !overlayActive) {
      if (!overlayActive) void winSpace.setCaptureSpace(false)
      return
    }
  }
  try {
    // macOS 尚未授予录屏权限时，先等过双击窗口再弹窗：连按两次进入快速输入翻译不需要录屏权限，
    // 否则第一下弹出的授权框会和第二下的悬浮窗撞在一起。
    if (fromHotkey && isMac && !screenPermissionGranted()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, DOUBLE_PRESS_MS + 20)
        timer.unref?.()
      })
      if (generation !== captureGeneration || !overlayActive || modalDialogOpen()) return
    }
    const allowed = await ensureScreenCapture()
    if (generation !== captureGeneration || !overlayActive) return
    if (!allowed) {
      void winSpace.setCaptureSpace(false)
      overlayActive = false
      captureRevealAt = 0
      captureDimAt = 0
      expectedRevealDisplays = 0
      prevForeground = 0
      return
    }
    syncOverlays()
    for (const o of overlays.values()) {
      if (isOverlayHealthy(o)) o.win.webContents.setBackgroundThrottling?.(false)
    }
    const allDisplays = screen.getAllDisplays()
    expectedRevealDisplays = allDisplays.length
    const multiMac = isMac && allDisplays.length > 1
    const cursorPt = allDisplays.length > 1 ? screen.getCursorScreenPoint() : null
    const priorityDisplayId = cursorPt ? screen.getDisplayNearestPoint(cursorPt)?.id : undefined
    const progressiveIds = new Set<number>()
    let progressiveStarted = false
    let progressiveChain = Promise.resolve()

    const caps = await captureAll(
      undefined,
      false,
      isMac
        ? {
            priorityDisplayId,
            shouldAbort: () => generation !== captureGeneration || !overlayActive || modalDialogOpen(),
            onDisplay: multiMac
              ? (cap) => {
                  progressiveChain = progressiveChain.then(async () => {
                    if (generation !== captureGeneration || !overlayActive || passthrough || modalDialogOpen()) return
                    const o = overlays.get(cap.display.id)
                    if (o && !o.loaded) {
                      await o.ready
                      if (generation !== captureGeneration || !overlayActive || passthrough || modalDialogOpen()) return
                    }
                    if (!progressiveStarted) {
                      progressiveStarted = true
                      clearAllShowTimers()
                      clearCaptureWarmTimer()
                      revealedDisplays.clear()
                      captures = new Map()
                      ocrCache.clear()
                    }
                    progressiveIds.add(cap.display.id)
                    captures.set(cap.display.id, cap)
                    const curPt = screen.getCursorScreenPoint()
                    const curDisp = screen.getDisplayNearestPoint(curPt)
                    sendCaptureFrame(cap, settings.get(), curPt, curDisp.id, false)
                    framesShown = true
                  })
                }
              : undefined
          }
        : priorityDisplayId !== undefined
          ? { priorityDisplayId }
          : undefined
    )
    await progressiveChain
    if (generation !== captureGeneration || !overlayActive) return

    if (progressiveStarted) {
      const remaining = caps.filter((c) => !progressiveIds.has(c.display.id))
      if (remaining.length) {
        const pendingRem = remaining.map((c) => overlays.get(c.display.id)).filter((o): o is Overlay => !!o && !o.loaded)
        if (pendingRem.length) {
          await Promise.all(pendingRem.map((o) => o.ready))
          if (generation !== captureGeneration || !overlayActive) return
        }
        const s = settings.get()
        const curPt = screen.getCursorScreenPoint()
        const curDisp = screen.getDisplayNearestPoint(curPt)
        for (const cap of remaining) {
          captures.set(cap.display.id, cap)
          sendCaptureFrame(cap, s, curPt, curDisp.id, false)
        }
        framesShown = true
      }
      if (process.env.LENS_SHOWTEST) console.log('[show] captured', Date.now() - tHotkey, 'ms')
    } else {
      const pending = caps.map((c) => overlays.get(c.display.id)).filter((o): o is Overlay => !!o && !o.loaded)
      if (pending.length) {
        await Promise.all(pending.map((o) => o.ready))
        if (generation !== captureGeneration || !overlayActive) return
      }
      // 冷唤醒或重建遮罩后给渲染首帧续一次启动租期，避免刚展示就被 watchdog 静默关闭
      if (process.platform === 'win32' && !AUTOTEST) void winSpace.setCaptureSpace(true, 3000)
      if (process.env.LENS_SHOWTEST) console.log('[show] captured', Date.now() - tHotkey, 'ms')
      presentCaptures(caps)
    }
  } catch (e) {
    if (generation !== captureGeneration || !overlayActive) return
    // 出错一定要复位，否则之后每次按快捷键都只会在"关闭"分支里空转
    void winSpace.setCaptureSpace(false)
    overlayActive = false
    captureRevealAt = 0
    captureDimAt = 0
    expectedRevealDisplays = 0
    prevForeground = 0
    if (isMacTccDenied(e)) {
      void reportScreenCaptureDenied?.()
      return
    }
    logError('capture', e)
    notify(t('notify.captureFailed'), e instanceof Error ? e.message : String(e))
  }
}

function presentCaptures(caps: DisplayCapture[], refresh = false) {
  const s = settings.get()
  overlayActive = true
  expectedRevealDisplays = caps.length
  if (refresh) {
    captureRevealAt = 0
    captureDimAt = 0
  }
  clearAllShowTimers()
  clearCaptureWarmTimer()
  revealedDisplays.clear()
  captures = new Map(caps.map((c) => [c.display.id, c]))
  ocrCache.clear()
  const cursor = screen.getCursorScreenPoint()
  const cursorDisplay = screen.getDisplayNearestPoint(cursor)
  for (const cap of caps) {
    sendCaptureFrame(cap, s, cursor, cursorDisplay.id, refresh)
  }
  framesShown = true
}

function revealOverlay(o: Overlay, fallback = false) {
  clearRevealTimer(o.displayId)
  if (!overlayActive || !framesShown || passthrough || modalDialogOpen() || !isOverlayHealthy(o) || !o.win.isVisible()) return
  o.win.setOpacity(1)
  if (process.platform === 'win32') {
    const hwnd = hwndOf(o.win.getNativeWindowHandle())
    ensureTopmost(hwnd, false)
    if (fallback) {
      logError(
        'overlay reveal fallback',
        `display=${o.displayId} visible=${o.win.isVisible()} focused=${o.win.isFocused()} topmost=${isTopmost(hwnd)} bounds=${JSON.stringify(o.win.getBounds())}`
      )
    }
  }
  if (process.env.LENS_SHOWTEST) {
    const extra = process.platform === 'win32' ? ` topmost=${isTopmost(hwndOf(o.win.getNativeWindowHandle()))}` : ''
    console.log('[show] visible display', o.displayId, Date.now() - tHotkey, 'ms', 'focused', o.win.isFocused(), 'bounds', JSON.stringify(o.win.getBounds()), extra)
  }
  revealedDisplays.add(o.displayId)
  let expected = 0
  for (const id of captures.keys()) {
    const target = overlays.get(id)
    if (target && isOverlayHealthy(target)) expected++
  }
  if (expectedRevealDisplays > expected) {
    let healthyAll = 0
    for (const target of overlays.values()) {
      if (isOverlayHealthy(target)) healthyAll++
    }
    expected = Math.max(expected, Math.min(expectedRevealDisplays, healthyAll))
  }
  scheduleCaptureBackendWarm(captureGeneration, revealedDisplays.size >= Math.max(1, expected) ? 320 : 400)
}

function showOverlayWindow(o: Overlay, notifySpace = true) {
  clearShowTimer(o.displayId)
  if (!overlayActive || !framesShown || passthrough || modalDialogOpen() || !isOverlayHealthy(o)) return
  const display = screen.getAllDisplays().find((d) => d.id === o.displayId)
  if (display) syncOverlayBounds(o.win, display.bounds)
  if (typeof o.win.isMinimized === 'function' && o.win.isMinimized()) o.win.restore()
  // 先解除鼠标穿透再设 opacity=0，避免 Windows 下清除 WS_EX_TRANSPARENT 时误清 WS_EX_LAYERED。
  o.win.setIgnoreMouseEvents(false)
  o.win.setOpacity(0)
  o.win.setAlwaysOnTop(true, 'screen-saver')
  const cursor = screen.getCursorScreenPoint()
  const cursorDisplay = screen.getDisplayNearestPoint(cursor).id
  const activeDisplay = (captures.has(cursorDisplay) ? cursorDisplay : captures.keys().next().value) === o.displayId
  if (activeDisplay) {
    rememberForeground()
    o.win.show()
    if (process.platform === 'win32') promoteOverlay(hwndOf(o.win.getNativeWindowHandle()), true)
    else if (isMac && refocus) app.focus({ steal: true })
    refocus = false
    o.win.focus()
    o.win.webContents.focus()
  } else {
    o.win.showInactive()
    if (process.platform === 'win32') promoteOverlay(hwndOf(o.win.getNativeWindowHandle()), false)
  }
  // 主进程兜底：渲染进程 rAF 若被节流或暂停，仍确保窗口不会永久停在 opacity=0
  clearRevealTimer(o.displayId)
  const generation = captureGeneration
  const timer = setTimeout(() => {
    if (generation === captureGeneration) revealOverlay(o, true)
  }, 180)
  timer.unref?.()
  revealTimers.set(o.displayId, timer)
  // The first plain Space can go down before the overlay takes keyboard focus.
  const spaceHeld = notifySpace && activeDisplay && process.platform === 'win32' && plainSpaceHeld()
  o.win.webContents.send('overlay:shown')
  if (spaceHeld) requestScrollAtCursor()
}

/** 渲染进程画好截图后才显示窗口，避免闪出上一帧 */
ipcMain.on('overlay:frame-ready', (e) => {
  const o = overlayOf(e.sender)
  if (process.env.LENS_SHOWTEST && o) console.log('[show] frame-ready display', o.displayId, Date.now() - tHotkey, 'ms')
  if (!o || !overlayActive || !framesShown || !captures.has(o.displayId) || passthrough || modalDialogOpen() || !isOverlayHealthy(o)) return
  if (AUTOTEST) return o.win.webContents.send('overlay:shown')
  const wait = captureRevealAt - Date.now()
  if (wait > 0) {
    clearShowTimer(o.displayId)
    const generation = captureGeneration
    const timer = setTimeout(() => {
      showTimers.delete(o.displayId)
      if (generation === captureGeneration) showOverlayWindow(o)
    }, wait)
    timer.unref?.()
    showTimers.set(o.displayId, timer)
    return
  }
  showOverlayWindow(o)
})

ipcMain.on('overlay:visible', (e) => {
  const o = overlayOf(e.sender)
  if (o) revealOverlay(o)
})

ipcMain.on('overlay:focus', (e) => {
  const o = overlayOf(e.sender)
  if (!o || !overlayActive || passthrough || modalDialogOpen() || !isOverlayHealthy(o) || !o.win.isVisible()) return
  if (process.platform === 'win32') promoteOverlay(hwndOf(o.win.getNativeWindowHandle()), true)
  o.win.focus()
  o.win.webContents.focus()
})

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

function cancelFades() {
  for (const cancel of [...fadeCancels]) cancel()
  fadeCancels.clear()
}

function fadeOut(win: BrowserWindow, ms: number) {
  return new Promise<void>((resolve) => {
    if (win.isDestroyed() || !win.isVisible()) return resolve()
    const from = win.getOpacity()
    if (from <= 0) return resolve()
    const start = nowMs()
    let timer: NodeJS.Timeout | null = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      timer = null
      fadeCancels.delete(finish)
      resolve()
    }
    fadeCancels.add(finish)
    const tick = () => {
      timer = null
      if (done || win.isDestroyed() || !win.isVisible()) return finish()
      const t = Math.min(1, Math.max(0, (nowMs() - start) / ms))
      win.setOpacity(from * (1 - t * t))
      if (t < 1) {
        timer = setTimeout(tick, 16)
        timer.unref?.()
      } else finish()
    }
    tick()
  })
}

function abortOverlayRequests(targets: Overlay[]) {
  for (const ctl of translations.values()) ctl.abort()
  translations.clear()
  for (const o of targets) {
    const wcId = o.win.webContents?.id
    if (wcId === undefined) continue
    replies.get(wcId)?.abort()
    replies.delete(wcId)
  }
}

function hideOneOverlayWindow(o: Overlay) {
  if (!isOverlayWindowAlive(o)) return
  if (o.win.isVisible()) o.win.hide()
  if (process.platform === 'win32' && typeof o.win.getNativeWindowHandle === 'function') {
    hideWindowNative?.(hwndOf(o.win.getNativeWindowHandle()))
  }
}

/**
 * 彻底收起遮罩：保持隐藏态鼠标穿透且非置顶；多屏下先隐藏非焦点屏，
 * 再在当前线程仍持有前台权时把焦点交还给遮罩前的外部窗口，最后隐藏焦点屏，
 * 避免 Windows 把焦点切到副屏隐形遮罩或丢失前台窗口。
 */
function hideOverlayList(targets: Overlay[], restoreFocus: boolean) {
  const alive = targets.filter(isOverlayWindowAlive)
  for (const o of alive) {
    o.win.setIgnoreMouseEvents?.(true)
    if (o.win.isVisible()) o.win.setOpacity?.(0)
    o.win.setAlwaysOnTop?.(false)
  }
  const inactive: Overlay[] = []
  const active: Overlay[] = []
  for (const o of alive) {
    if (o.win.isFocused?.()) active.push(o)
    else inactive.push(o)
  }
  for (const o of inactive) hideOneOverlayWindow(o)
  const target = prevForeground
  prevForeground = 0
  if (restoreFocus && target && process.platform === 'win32') {
    restoreForeground?.(target, overlayHwnds())
  }
  for (const o of active) hideOneOverlayWindow(o)
  for (const o of alive) {
    if (!isOverlayHealthy(o)) continue
    o.win.webContents.send('overlay:reset')
  }
}

function sweepStrayOverlays(restoreFocus = false) {
  const stray = [...overlays.values()].filter((o) => isOverlayWindowAlive(o) && (o.win.isVisible() || isNativeVisible(o)))
  if (!stray.length) {
    if (!restoreFocus) prevForeground = 0
    return
  }
  abortOverlayRequests(stray)
  hideOverlayList(stray, restoreFocus)
}

function hideOverlays(immediate = false, restoreFocus = false) {
  captureGeneration++
  hideGeneration++
  captureRevealAt = 0
  captureDimAt = 0
  expectedRevealDisplays = 0
  clearAllShowTimers()
  clearCaptureWarmTimer()
  revealedDisplays.clear()
  for (const timer of revealTimers.values()) clearTimeout(timer)
  revealTimers.clear()
  cancelFades()
  if (process.platform === 'win32') void winSpace.setCaptureSpace(false)
  if (!overlayActive) {
    sweepStrayOverlays(restoreFocus)
    return hiding ?? Promise.resolve()
  }
  overlayActive = false
  framesShown = false
  editingOverlays.clear()
  overlayHeartbeats.clear()
  if (passthrough?.timer) clearTimeout(passthrough.timer)
  if (passthrough) releasePassKey(passthrough)
  passthrough = null
  refocus = false
  const token = hideGeneration
  hidingToken = token
  hiding = doHide(immediate, restoreFocus, token).finally(() => {
    if (hidingToken === token) hiding = null
  })
  return hiding
}

async function doHide(immediate: boolean, restoreFocus: boolean, token: number) {
  const all = [...overlays.values()].filter(isOverlayWindowAlive)
  abortOverlayRequests(all)
  // 关闭瞬间立即穿透鼠标，即使走淡出路径也绝不拦截点击。
  for (const o of all) o.win.setIgnoreMouseEvents?.(true)
  if (!immediate) {
    const visible = all.filter((o) => o.win.isVisible())
    if (visible.length) await Promise.all(visible.map((o) => fadeOut(o.win, 140)))
    if (token !== hideGeneration || overlayActive) return
  }
  hideOverlayList(all, restoreFocus)
  // 关闭遮罩后立即释放主进程持有的多屏 RGBA 原始截图与选区 OCR 缓存
  if (!overlayActive) {
    captures.clear()
    ocrCache.clear()
  }
}

ipcMain.on('overlay:close', () => void hideOverlays(true, true))

// ------------------------------------------------------------------ 按住空格：遮罩暂时让开
// 只显示选区边框、鼠标穿透。松开空格时，先隐藏边框再重新截图。
// Windows 上键盘钩子跨焦点监听空格，滚动期间把焦点还给鼠标下方的应用。
const PASS_KEY = 'Space'
let passthrough: { timer: NodeJS.Timeout | null; grabbed: boolean; displayId: number; rect: Rect } | null = null
/** 穿透期间用户可能点进了别的软件，回来时要把焦点抢回来 */
let refocus = false

const spaceDown = () => isMac ? macSpaceDown() : winSpace.scrollHeld || keyDown(VK_SPACE)
const plainSpaceHeld = () => spaceDown() === true &&
  (process.platform !== 'win32' || ![0x10, 0x11, 0x12, 0x5b, 0x5c].some((vk) => keyDown(vk)))
const editingOverlays = new Set<number>()
const overlayHeartbeats = new Map<number, number>()

ipcMain.on('overlay:space-editing', (e, editing: boolean) => {
  if (process.platform !== 'win32' || !overlayActive || !framesShown || !overlayOf(e.sender)) return
  if (modalDialogOpen()) return void winSpace.setCaptureSpace(false)
  if (editing) editingOverlays.add(e.sender.id)
  else editingOverlays.delete(e.sender.id)
  const now = Date.now()
  overlayHeartbeats.set(e.sender.id, now)
  // Another healthy monitor must not renew input ownership for a frozen renderer.
  const participants = [...overlays.values()].filter((o) => captures.has(o.displayId) && isOverlayHealthy(o))
  if (!participants.length) return
  // Preserve the initial hold while monitors deliver their first frame. The
  // independent startup lease still expires if a monitor never responds.
  if (!editingOverlays.size && participants.some((o) => !overlayHeartbeats.has(o.win.webContents.id))) return
  const responsive = participants.every((o) => now - (overlayHeartbeats.get(o.win.webContents.id) ?? 0) < 1200)
  void winSpace.setCaptureSpace(responsive && !editingOverlays.size)
})

function requestScrollAtCursor() {
  if (!overlayActive || !framesShown || passthrough || modalDialogOpen() || editingOverlays.size) return
  if (showTimers.size) {
    captureRevealAt = 0
    for (const id of [...showTimers.keys()]) {
      const o = overlays.get(id)
      if (o) showOverlayWindow(o, false)
    }
  }
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const o = overlays.get(display.id)
  if (o?.win.isVisible()) o.win.webContents.send('overlay:space-hold', { x: cursor.x - display.bounds.x, y: cursor.y - display.bounds.y })
}

ipcMain.on('overlay:passthrough', async (e, rect: Rect) => {
  const owner = overlayOf(e.sender)
  if (!owner || !overlayActive || !framesShown || passthrough || hiding) return
  if (isMac && overlayActive && macSpaceDown() === null) {
    // 系统权限提示不能被 screen-saver 级别的截图窗口遮挡。
    await hideOverlays(true)
    await ensureKeyMonitoring()
    return
  }
  // 只认此刻还按着的空格；读不到按键状态（没有 koffi）就不支持
  if (!plainSpaceHeld()) return
  const shown = [...overlays.values()].filter((o) => o.win.isVisible())
  const p = { timer: null as NodeJS.Timeout | null, grabbed: grabPassKey(), displayId: owner.displayId, rect }
  passthrough = p
  for (const o of shown) {
    o.win.webContents.send('overlay:passing', o === owner ? rect : null)
    o.win.setIgnoreMouseEvents(true)
  }
  if (process.platform === 'win32') {
    const pt = screen.dipToScreenPoint(screen.getCursorScreenPoint())
    focusWindowAt(pt.x, pt.y, shown.map((o) => hwndOf(o.win.getNativeWindowHandle())))
  }
  const poll = () => {
    if (passthrough !== p) return
    if (spaceDown()) p.timer = setTimeout(poll, 16)
    else {
      releasePassKey(p)
      void endPassthrough(p)
    }
  }
  p.timer = setTimeout(poll, 16)
})

function grabPassKey(): boolean {
  // Windows uses the independently expiring hook, never a main-thread Space hotkey.
  if (process.platform === 'win32') return false
  try {
    return !globalShortcut.isRegistered(PASS_KEY) && globalShortcut.register(PASS_KEY, () => {})
  } catch (e) {
    logError('passthrough key', e)
    return false
  }
}

function releasePassKey(p: { grabbed: boolean }) {
  if (!p.grabbed) return
  p.grabbed = false
  globalShortcut.unregister(PASS_KEY)
}

function mergeCaptureWindows(fresh: DisplayCapture[], base: DisplayCapture[]): DisplayCapture[] {
  const byId = new Map(base.map((c) => [c.display.id, c.windows]))
  return fresh.map((c) => ({ ...c, windows: byId.get(c.display.id) ?? c.windows }))
}

async function endPassthrough(p: NonNullable<typeof passthrough>) {
  // 抓屏前彻底隐藏遮罩窗口（而不仅是 WS_EX_TRANSPARENT 下设 opacity=0），确保合成器绝不会把上一次截图残影拍进新帧
  const prevCap = captures.get(p.displayId)
  for (const o of overlays.values()) {
    if (!isOverlayWindowAlive(o)) continue
    if (o.win.isVisible()) {
      o.win.setOpacity(0)
      o.win.hide()
    }
    if (process.platform === 'win32' && typeof o.win.getNativeWindowHandle === 'function') {
      hideWindowNative?.(hwndOf(o.win.getNativeWindowHandle()))
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 60))
  if (passthrough !== p) return
  try {
    const excluded = new Set(
      process.platform === 'win32'
        ? [...overlays.values()].filter(isOverlayWindowAlive).map((o) => hwndOf(o.win.getNativeWindowHandle()))
        : []
    )
    const capOpts = isMac ? { priorityDisplayId: p.displayId, shouldAbort: () => passthrough !== p } : undefined
    let caps = await captureAll(excluded, false, capOpts)
    if (passthrough !== p) return

    // 轻量翻页/滚轮落稳检测：避免用户刚点「下一页」或滚轮惯性尚未停稳就被 +60ms 的旧画面/半滚画面锁死
    if (prevCap && typeof sameRegionRgba === 'function' && p.rect.w > 0 && p.rect.h > 0) {
      const physRect = clampRect(
        {
          x: p.rect.x * prevCap.scale,
          y: p.rect.y * prevCap.scale,
          w: p.rect.w * prevCap.scale,
          h: p.rect.h * prevCap.scale
        },
        prevCap.width,
        prevCap.height
      )
      const curCap = caps.find((c) => c.display.id === p.displayId)
      if (
        curCap &&
        curCap.width === prevCap.width &&
        curCap.height === prevCap.height &&
        prevCap.rgba.length === prevCap.width * prevCap.height * 4
      ) {
        if (sameRegionRgba(prevCap.rgba, curCap.rgba, prevCap.width, prevCap.height, physRect)) {
          // 首帧仍与穿透前完全一致：可能刚点击翻页按钮正在异步渲染，补等一拍确认
          await new Promise((resolve) => setTimeout(resolve, 120))
          if (passthrough !== p) return
          caps = mergeCaptureWindows(await captureAll(excluded, true, capOpts), caps)
          if (passthrough !== p) return
        } else {
          // 首帧已变化：再补检一次滚轮平滑滚动是否仍在运动，待画面稳定后再上屏翻译
          await new Promise((resolve) => setTimeout(resolve, 90))
          if (passthrough !== p) return
          const settle1 = mergeCaptureWindows(await captureAll(excluded, true, capOpts), caps)
          if (passthrough !== p) return
          const nextCap = settle1.find((c) => c.display.id === p.displayId)
          if (
            nextCap &&
            nextCap.width === curCap.width &&
            nextCap.height === curCap.height &&
            !sameRegionRgba(curCap.rgba, nextCap.rgba, curCap.width, curCap.height, physRect)
          ) {
            await new Promise((resolve) => setTimeout(resolve, 90))
            if (passthrough !== p) return
            caps = mergeCaptureWindows(await captureAll(excluded, true, capOpts), caps)
            if (passthrough !== p) return
          } else {
            caps = settle1
          }
        }
      }
    }

    passthrough = null
    refocus = true
    presentCaptures(caps, true)
  } catch (e) {
    if (passthrough !== p) return
    passthrough = null
    await hideOverlays(true)
    if (isMacTccDenied(e)) {
      void reportScreenCaptureDenied?.()
      return
    }
    logError('capture', e)
  }
}

// ------------------------------------------------------------------ 翻译流程
const translations = new Map<number, AbortController>()
const ocrCache = new Map<string, OcrLine[]>()

ipcMain.on('translate:start', async (e, msg: TranslateRequestMsg) => {
  const sender = e.sender
  if (!overlayActive || !overlayOf(sender)) return
  clearCaptureWarmTimer()
  ;(engine ?? buildEngine(settings.get()))?.warm?.()
  void ensureFreshToken()
  const send = (event: TranslateEvent) => {
    if (!ctl.signal.aborted && !sender.isDestroyed()) sender.send('translate:event', { requestId: msg.requestId, event })
  }
  translations.get(sender.id)?.abort()
  const ctl = new AbortController()
  translations.set(sender.id, ctl)

  const t0 = Date.now()
  try {
    const cap = captures.get(msg.displayId)
    if (!cap) return send({ type: 'error', message: t('err.captureExpired'), code: 'unknown' })
    const rect = clampRect(msg.rect, cap.width, cap.height)
    if (rect.w < 4 || rect.h < 4) return send({ type: 'error', message: t('err.tooSmall'), code: 'no-text' })
    const crop = cropRgba(cap.rgba, cap.width, rect)

    // 1. OCR（GPU）
    const key = `${msg.displayId}:${rect.x},${rect.y},${rect.w},${rect.h}`
    let lines = msg.reuseOcr ? ocrCache.get(key) : undefined
    if (!lines) {
      try {
        lines = await ocr.recognize({ data: crop, width: rect.w, height: rect.h }, ctl.signal)
      } catch (err) {
        return send({ type: 'error', message: t('err.ocr', { msg: String(err) }), code: 'unknown' })
      }
      if (ctl.signal.aborted) return
      if (captures.get(msg.displayId) === cap) ocrCache.set(key, lines)
    }
    if (ctl.signal.aborted) return
    send({ type: 'ocr', lines, ms: Date.now() - t0 })
    if (!lines.length) return send({ type: 'error', message: t('err.noText'), code: 'no-text' })

    // 2. 模型
    const s = settings.get()
    const target = LANGUAGES.find((l) => l.code === msg.targetLang) ?? LANGUAGES[0]
    const ocrOnly = !s.autoTranslate && !msg.manual
    if (ocrOnly || await matchesTargetLanguage(lines, target.code)) {
      if (ctl.signal.aborted) return
      if (!ocrOnly) send({ type: 'lang', code: target.code, name: target.name })
      send({ type: 'recognized', reason: ocrOnly ? 'ocr-only' : 'same-language' })
      pipeline.emit('end', { ok: true, ms: Date.now() - t0, ocrMs: ocr.timing })
      return
    }
    if (ctl.signal.aborted) return
    const signInProblem = await ensureFreshToken()
    if (ctl.signal.aborted) return
    if (signInProblem) return send({ type: 'error', message: signInProblem, code: 'auth' })
    const cur = settings.get()
    const eng = engine ?? buildEngine(cur)
    if (!eng) return send({ type: 'error', message: engineStatus().detail, code: 'config' })

    send({ type: 'translating' })
    const { image, factor } = cur.localTranslate
      ? { image: { base64: '', mediaType: 'image/png' as const, width: rect.w, height: rect.h }, factor: 1 }
      : encodeForModel(crop, rect.w, rect.h)
    const promptLines = factor === 1 ? lines : lines.map((l) => ({ ...l, box: scaleRect(l.box, factor) }))
    const res = await eng.translate(
      { image, lines: promptLines, target, styleHint: cur.styleHint, keepProperNouns: cur.keepProperNouns },
      send,
      ctl.signal
    )
    scheduleSaveModelCaps()
    send({ type: 'done', ms: Date.now() - t0, firstTokenMs: res.firstTokenMs, engine: eng.name, usage: res.usage })
    pipeline.emit('end', { ok: true, ms: Date.now() - t0, ocrMs: ocr.timing, firstTokenMs: res.firstTokenMs, usage: res.usage })
  } catch (err) {
    if (ctl.signal.aborted) return
    scheduleSaveModelCaps()
    const te = err instanceof TranslateError ? err : new TranslateError(String(err), 'unknown')
    const message = (await chatgptAuthProblem(te)) ?? errorText(te)
    if (ctl.signal.aborted) return
    send({ type: 'error', message, code: te.code })
    pipeline.emit('end', { ok: false, error: message })
  } finally {
    if (translations.get(sender.id) === ctl) translations.delete(sender.id)
  }
})

// ------------------------------------------------------------------ 回复助手
const replies = new Map<number, AbortController>()

ipcMain.on('reply:start', async (e, msg: ReplyStartMsg) => {
  const sender = e.sender
  if (overlayOf(sender) ? !overlayActive : quickState?.win.webContents === sender && !quickState.open) return
  const send = (event: ReplyEvent) => {
    if (!sender.isDestroyed()) sender.send('reply:event', { requestId: msg.requestId, event })
  }
  replies.get(sender.id)?.abort()
  const ctl = new AbortController()
  replies.set(sender.id, ctl)
  const signInProblem = await ensureFreshToken()
  if (signInProblem) return send({ type: 'error', message: signInProblem })
  const s = settings.get()
  const eng = engine ?? buildEngine(s)
  if (!eng) return send({ type: 'error', message: engineStatus().detail })
  const t0 = Date.now()
  try {
    await eng.reply(
      {
        text: msg.text,
        from: langFor(msg.from ?? s.targetLang),
        to: langFor(msg.to, msg.toName),
        context: msg.context,
        tone: msg.tone,
        both: msg.both,
        quick: msg.quick
      },
      (d) => send({ type: 'delta', text: d }),
      ctl.signal
    )
    scheduleSaveModelCaps()
    if (!ctl.signal.aborted) send({ type: 'done', ms: Date.now() - t0 })
  } catch (err) {
    if (ctl.signal.aborted) return
    scheduleSaveModelCaps()
    const message = (await chatgptAuthProblem(err)) ?? errorText(err)
    if (ctl.signal.aborted) return
    send({ type: 'error', message })
  } finally {
    if (replies.get(sender.id) === ctl) replies.delete(sender.id)
  }
})

ipcMain.on('reply:cancel', (e) => {
  replies.get(e.sender.id)?.abort()
  replies.delete(e.sender.id)
})

ipcMain.on('translate:cancel', (e) => {
  translations.get(e.sender.id)?.abort()
  translations.delete(e.sender.id)
})

function clampRect(r: Rect, W: number, H: number): Rect {
  const x = Math.max(0, Math.min(W - 1, Math.round(r.x)))
  const y = Math.max(0, Math.min(H - 1, Math.round(r.y)))
  return { x, y, w: Math.max(1, Math.min(W - x, Math.round(r.w))), h: Math.max(1, Math.min(H - y, Math.round(r.h))) }
}

function scaleRect(r: Rect, f: number): Rect {
  return { x: r.x * f, y: r.y * f, w: r.w * f, h: r.h * f }
}

/** 给模型的图片：太大则缩到长边 1568，太小则放大 2 倍；大图用 JPEG 减少上传体积 */
function encodeForModel(rgba: Uint8Array, w: number, h: number) {
  let img = nativeImage.createFromBitmap(rgbaToBgra(rgba), { width: w, height: h })
  const long = Math.max(w, h)
  let factor = 1
  if (long > 1568) factor = 1568 / long
  else if (long < 400) factor = 2
  if (factor !== 1) img = img.resize({ width: Math.round(w * factor), height: Math.round(h * factor), quality: 'best' })
  const size = img.getSize()
  const big = size.width * size.height > 700_000
  const buf = big ? img.toJPEG(90) : img.toPNG()
  return {
    image: { base64: buf.toString('base64'), mediaType: (big ? 'image/jpeg' : 'image/png') as 'image/jpeg' | 'image/png', width: size.width, height: size.height },
    factor
  }
}

// ------------------------------------------------------------------ 其他操作
ipcMain.on('clipboard:text', (_e, text: string) => void clipboard.writeText(text))

ipcMain.handle('image:copy', async (e, rect: Rect) => {
  const o = overlayOf(e.sender)
  if (!o) return false
  const img = await o.win.webContents.capturePage(roundRect(rect))
  await writeClipImage(img)
  return true
})

/** 选区的原始截图（物理像素，不含译文），直接从截图数据里裁 */
ipcMain.handle('image:copy-raw', async (e, rect: Rect) => {
  const o = overlayOf(e.sender)
  const cap = o && captures.get(o.displayId)
  if (!cap) return false
  const r = clampRect(rect, cap.width, cap.height)
  const img = nativeImage.createFromBitmap(rgbaToBgra(cropRgba(cap.rgba, cap.width, r)), { width: r.w, height: r.h })
  await writeClipImage(img)
  return true
})

function writeClipImage(img: Electron.NativeImage) {
  const png = img.toPNG()
  const view = new Uint8Array(png.buffer as ArrayBuffer, png.byteOffset, png.byteLength)
  return clipboard.write([new ClipboardItem({ 'image/png': new Blob([view], { type: 'image/png' }) })])
}

ipcMain.handle('image:save', async (e, rect: Rect) => {
  const o = overlayOf(e.sender)
  if (!o) return false
  const img = await o.win.webContents.capturePage(roundRect(rect))
  if (process.platform === 'win32') void winSpace.setCaptureSpace(false)
  const lowered = [...overlays.values()].filter((item) => isOverlayHealthy(item) && (item === o || item.win.isVisible()))
  for (const item of lowered) item.win.setAlwaysOnTop(false)
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  let res: Electron.SaveDialogReturnValue
  saveDialogOpen = true
  try {
    res = await dialog.showSaveDialog(o.win, {
      title: t('save.title'),
      defaultPath: join(app.getPath('pictures'), `LavaTranslate_${stamp}.png`),
      filters: [{ name: t('save.png'), extensions: ['png'] }]
    })
  } finally {
    saveDialogOpen = false
    for (const item of lowered) {
      if (item === o || !isOverlayHealthy(item) || !overlayActive || !item.win.isVisible()) continue
      item.win.setAlwaysOnTop(true, 'screen-saver')
      if (process.platform === 'win32') promoteOverlay(hwndOf(item.win.getNativeWindowHandle()), false)
    }
    if (isOverlayHealthy(o) && overlayActive && o.win.isVisible()) {
      o.win.setAlwaysOnTop(true, 'screen-saver')
      if (process.platform === 'win32') promoteOverlay(hwndOf(o.win.getNativeWindowHandle()), true)
    }
  }
  if (res.canceled || !res.filePath) return false
  writeFileSync(res.filePath, img.toPNG())
  return true
})

function roundRect(r: Rect) {
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.w), height: Math.round(r.h) }
}

// ------------------------------------------------------------------ 钉图窗口
// 钉好后从选区飞到这块屏幕的左上角，一张张错开排；落位后是普通窗口：显示在最上面，
// 点了别的窗口就会被盖住（钉图上可以打开「始终在最上层」）
const PIN_INSET = 20
const PIN_STEP = 32
const PIN_FLY_MS = 460
interface PinWin {
  win: BrowserWindow
  payload: PinPayload
  displayId: number
  slot: number
  /** 排好的位置（窗口坐标）；拖走后这个位置就空出来给下一张 */
  home: { x: number; y: number }
  fly: NodeJS.Timeout | null
  top: boolean
  /** 收起前的窗口尺寸，包含阴影留白；收起后拖动不改变它。 */
  expandedSize: { width: number; height: number } | null
}
const pins = new Map<number, PinWin>()

/** 左上角往右下错开的第一个空位 */
function pinSlot(area: Electron.Rectangle, displayId: number, w: number, h: number) {
  const pos = (k: number) => ({ x: area.x + PIN_INSET + k * PIN_STEP - PIN_MARGIN, y: area.y + PIN_INSET + k * PIN_STEP - PIN_MARGIN })
  const fit = Math.max(0, Math.floor(Math.min((area.width - w - PIN_INSET * 2) / PIN_STEP, (area.height - h - PIN_INSET * 2) / PIN_STEP)))
  const taken = new Set<number>()
  for (const p of pins.values()) {
    if (p.displayId !== displayId || p.win.isDestroyed()) continue
    const [x, y] = p.win.getPosition()
    // 缩放比例不是整数的屏幕上，位置换算会差一两个像素
    if (p.fly || (Math.abs(x - p.home.x) <= 2 && Math.abs(y - p.home.y) <= 2)) taken.add(p.slot)
  }
  let k = 0
  while (k <= fit && taken.has(k)) k++
  if (k > fit) k = taken.size % (fit + 1)
  return { slot: k, ...pos(k) }
}

/** 落位：不再强制置顶，停在普通窗口的最上面 */
function settlePin(p: PinWin) {
  if (p.fly) clearInterval(p.fly)
  p.fly = null
  if (p.win.isDestroyed() || p.top) return
  p.win.setAlwaysOnTop(false)
  p.win.moveTop()
}

function flyPin(p: PinWin) {
  const b = p.win.getBounds()
  const dx = p.home.x - b.x
  const dy = p.home.y - b.y
  if (Math.hypot(dx, dy) < 4) {
    p.win.setPosition(p.home.x, p.home.y)
    return settlePin(p)
  }
  const t0 = Date.now()
  // 快起慢停（ease-out quint），和界面里的动画一个手感
  const ease = (t: number) => 1 - Math.pow(1 - t, 5)
  let lastX = b.x
  let lastY = b.y
  p.fly = setInterval(() => {
    if (p.win.isDestroyed()) return settlePin(p)
    const t = Math.min(1, (Date.now() - t0) / PIN_FLY_MS)
    const e = ease(t)
    const nx = Math.round(b.x + dx * e)
    const ny = Math.round(b.y + dy * e)
    if (nx !== lastX || ny !== lastY) {
      lastX = nx
      lastY = ny
      p.win.setPosition(nx, ny)
    }
    if (t >= 1) settlePin(p)
  }, 16)
}

ipcMain.on('pin:create', (e, payload: PinPayload) => {
  const o = overlayOf(e.sender)
  const display = (o && screen.getAllDisplays().find((d) => d.id === o.displayId)) ?? screen.getPrimaryDisplay()
  const ox = display.bounds.x
  const oy = display.bounds.y
  const r = payload.screenRect
  const slot = pinSlot(display.workArea, display.id, r.w, r.h)
  const win = new BrowserWindow({
    x: Math.round(ox + r.x - PIN_MARGIN),
    y: Math.round(oy + r.y - PIN_MARGIN),
    width: Math.round(r.w + PIN_MARGIN * 2),
    height: Math.round(r.h + PIN_MARGIN * 2),
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    icon: appIcon,
    alwaysOnTop: true,
    hasShadow: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    webPreferences: { preload, sandbox: false, spellcheck: false }
  })
  win.setAlwaysOnTop(true, 'floating')
  configureMacOverlay(win)
  if (isMac) win.webContents.on('before-input-event', (_event, input) => {
    win.webContents.setIgnoreMenuShortcuts(input.meta && input.key.toLowerCase() === 'c')
  })
  // 窗口销毁后不能再访问 webContents，先记下 id
  const id = win.webContents.id
  const pin: PinWin = { win, payload, displayId: display.id, slot: slot.slot, home: { x: slot.x, y: slot.y }, fly: null, top: false, expandedSize: null }
  pins.set(id, pin)
  win.on('closed', () => {
    if (pin.fly) clearInterval(pin.fly)
    pins.delete(id)
    clearInterval(drags.get(id))
    drags.delete(id)
  })
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return
    win.webContents.send('pin:data', payload)
    // 渲染进程收到数据后释放主进程持有的原图 base64、OCR 行与颜色数组，保留缩放与状态元数据
    pin.payload = { ...payload, image: '', lines: [], colors: {} }
  })
  loadPage(win, 'pin')
  ipcMain.once(`pin:ready:${id}`, () => {
    if (win.isDestroyed()) return
    win.showInactive()
    hideOverlays(true)
    // 先在原处停一拍，再飞去左上角
    setTimeout(() => !win.isDestroyed() && !pin.expandedSize && flyPin(pin), 90)
  })
})

ipcMain.on('pin:top', (e, on: boolean) => {
  const pin = pins.get(e.sender.id)
  if (!pin || pin.win.isDestroyed()) return
  pin.top = on
  if (pin.fly) return
  if (on) pin.win.setAlwaysOnTop(true, 'floating')
  else settlePin(pin)
})

ipcMain.on('pin:ready', (e) => ipcMain.emit(`pin:ready:${e.sender.id}`))
ipcMain.on('pin:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close())

// 拖动：主进程以 60fps 跟随鼠标，比 -webkit-app-region 更跟手且不吞掉鼠标事件
const drags = new Map<number, NodeJS.Timeout>()
ipcMain.on('pin:drag', (e, on: boolean) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) return
  const id = e.sender.id
  clearInterval(drags.get(id))
  drags.delete(id)
  if (!on) return
  const pin = pins.get(id)
  if (pin?.fly) settlePin(pin)
  const start = screen.getCursorScreenPoint()
  const [wx, wy] = win.getPosition()
  let lastX = start.x
  let lastY = start.y
  drags.set(
    id,
    setInterval(() => {
      if (win.isDestroyed()) return clearInterval(drags.get(id))
      const p = screen.getCursorScreenPoint()
      if (p.x === lastX && p.y === lastY) return
      lastX = p.x
      lastY = p.y
      win.setPosition(wx + p.x - start.x, wy + p.y - start.y)
    }, 16)
  )
})

ipcMain.on('pin:compact', (e, on: boolean) => {
  const pin = pins.get(e.sender.id)
  if (!pin || pin.win.isDestroyed() || !!pin.expandedSize === on) return
  clearInterval(drags.get(e.sender.id))
  drags.delete(e.sender.id)
  settlePin(pin)
  const bounds = pin.win.getBounds()
  if (on) {
    pin.expandedSize = { width: bounds.width, height: bounds.height }
    pin.win.setBounds({ ...bounds, width: PIN_COMPACT_SIZE + PIN_MARGIN * 2, height: PIN_COMPACT_SIZE + PIN_MARGIN * 2 })
  } else {
    const size = pin.expandedSize!
    const area = screen.getDisplayMatching(bounds).workArea
    // 小方块可以拖动；在当前位置展开，靠近屏幕边缘时移回可见区域。
    const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - size.width))
    const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - size.height))
    pin.expandedSize = null
    pin.win.setBounds({ x, y, ...size })
  }
})

ipcMain.on('pin:zoom', (e, factor: number) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  const pin = pins.get(e.sender.id)
  if (!win || !pin || pin.expandedSize || !Number.isFinite(factor)) return
  if (pin.fly) settlePin(pin)
  const r = pin.payload.screenRect
  const b = win.getBounds()
  const w = Math.round(r.w * factor + PIN_MARGIN * 2)
  const h = Math.round(r.h * factor + PIN_MARGIN * 2)
  const cursor = screen.getCursorScreenPoint()
  // 以鼠标为中心缩放
  const fx = (cursor.x - b.x) / b.width
  const fy = (cursor.y - b.y) / b.height
  win.setBounds({ x: Math.round(cursor.x - fx * w), y: Math.round(cursor.y - fy * h), width: w, height: h })
})

// ------------------------------------------------------------------ 实时区域动态翻译（按需懒加载，零冷启动开销）
type LiveCtrl = import('./live').LiveTranslationController
let liveController: LiveCtrl | null = null
let liveControllerLoading: Promise<LiveCtrl> | null = null

async function ensureLiveController(): Promise<LiveCtrl> {
  if (liveController) return liveController
  liveControllerLoading ??= import('./live').then((m) => {
    liveController = new m.LiveTranslationController({
      preload,
      appIcon,
      isAutotest: AUTOTEST,
      loadPage: (win, page, query) => loadPage(win, page, query),
      getSettings: () => settings.get(),
      getEngine: () => engine ?? buildEngine(settings.get()),
      engineDetail: () => engineStatus().detail,
      ensureFreshToken: () => ensureFreshToken(),
      chatgptAuthProblem: (err) => chatgptAuthProblem(err),
      errorText: (err) => errorText(err),
      t: (id, vars) => t(id, vars),
      ocr,
      setLocalPinned: (on) => localModel?.setPinned?.(on),
      isOverlayActive: () => overlayActive,
      hideOverlays: () => hideOverlays(true, true),
      onActiveChanged: () => updateTray(),
      scheduleSaveModelCaps: () => scheduleSaveModelCaps(),
      logError: (ctx, err) => logError(ctx, err)
    })
    return liveController
  })
  return liveControllerLoading
}

ipcMain.on('live:start', (_e, payload: LiveStartPayload) => {
  void ensureLiveController().then((ctrl) => ctrl.start(payload)).catch((err) => logError('live:start', err))
})

ipcMain.on('live:ready', (e) => {
  liveController?.markRendererReady(e.sender.id)
})

ipcMain.on('live:patch', (_e, patch: LiveConfigPatch) => {
  const sPatch: SettingsPatch = {}
  if (patch.targetLang) sPatch.targetLang = patch.targetLang
  if (patch.mode) sPatch.liveMode = patch.mode
  if (typeof patch.bilingual === 'boolean') sPatch.liveBilingual = patch.bilingual
  if (typeof patch.fontSize === 'number' && Number.isFinite(patch.fontSize)) sPatch.liveFontSize = patch.fontSize
  if (typeof patch.slowTyping === 'boolean') sPatch.liveSlowTyping = patch.slowTyping
  liveController?.applyPatch(patch)
  if (Object.keys(sPatch).length > 0) settings.update(sPatch)
  if (typeof patch.locked === 'boolean') updateTray()
})

ipcMain.on('live:pill-layout', (_e, msg: LivePillLayoutMsg) => {
  liveController?.onPillLayout(msg)
})

ipcMain.on('live:pill-hover', (_e, hovered: boolean) => {
  liveController?.onPillHover(Boolean(hovered))
})

ipcMain.on('live:subtitle-height', (_e, height: number) => {
  liveController?.onSubtitleHeight(height)
})

ipcMain.on('live:pointer-begin', (_e, msg: LivePointerBeginMsg) => {
  liveController?.beginPointer(msg)
})

ipcMain.on('live:pointer-end', () => {
  liveController?.endPointer()
})

ipcMain.on('live:close', () => {
  liveController?.stop()
})

// ------------------------------------------------------------------ 设置窗口
function openSettings() {
  void hideOverlays(true)
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show()
    settingsWin.focus()
    return
  }
  settingsWin = new BrowserWindow({
    width: 820,
    height: 620,
    minWidth: 720,
    minHeight: 540,
    show: false,
    title: 'LavaTranslate',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 16 }, vibrancy: 'under-window' as const, visualEffectState: 'active' as const }
      : { titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e8e8ee' : '#3a3a44', height: 48 }, backgroundMaterial: 'mica' as const }),
    backgroundColor: '#00000000',
    icon: appIcon,
    webPreferences: { preload, sandbox: false, spellcheck: false }
  })
  settingsWin.setMenu(null)
  settingsWin.once('ready-to-show', () => settingsWin?.show())
  settingsWin.on('closed', () => {
    settingsWin = null
    if (!quitting) void registerHotkey(settings.get().hotkey)
  })
  loadPage(settingsWin, 'settings')
}

nativeTheme.on('updated', () => {
  if (!isMac) settingsWin?.setTitleBarOverlay({ color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e8e8ee' : '#3a3a44', height: 48 })
})

ipcMain.handle('settings:get', () => settings.public())
let openingOfflineSurvey: Promise<{ ok: boolean }> | null = null
ipcMain.handle('survey:offline', (e) => {
  if (!settingsWin || e.sender !== settingsWin.webContents) return { ok: false }
  if (openingOfflineSurvey) return openingOfflineSurvey
  openingOfflineSurvey = (async () => {
    try {
      await submitOfflineVote()
      return { ok: true }
    } catch (error) {
      logError('offline survey', error)
      return { ok: false }
    } finally { openingOfflineSurvey = null }
  })()
  return openingOfflineSurvey
})
// 界面语言：各窗口加载时同步取一次（首帧就是对的语言），之后有变化再推送
ipcMain.on('ui:lang', (e) => (e.returnValue = uiLang()))
let sentLang = ''
function broadcastUiLang() {
  const lang = uiLang()
  if (lang === sentLang) return
  sentLang = lang
  updateMacMenu()
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('ui:lang', lang)
  // 更新状态里的提示语也换成新语言
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('update:state', updateState())
}
ipcMain.handle('settings:set', (_e, patch: SettingsPatch) => {
  settings.update(patch)
  return settings.public()
})
ipcMain.handle('engine:status', () => engineStatus())
ipcMain.handle('local:state', () => currentLocalState())
ipcMain.handle('local:download', async (_e, autoEnable = true) => {
  if (!localModel) return { ok: false, message: t('local.noEngine') }
  const res = await localModel.download()
  if (res.ok && autoEnable) {
    settings.update({ localTranslate: true })
  }
  return res
})
ipcMain.on('local:cancel', () => localModel?.cancelDownload())
ipcMain.handle('local:unload', () => {
  localModel?.unload()
  return currentLocalState()
})
ipcMain.handle('local:delete', () => {
  localModel?.deleteModel()
  const cur = settings.get()
  if (cur.localTranslate || cur.localModelPath) {
    settings.update({ localTranslate: false, localModelPath: '' })
  }
  return currentLocalState()
})
ipcMain.handle('local:import', async (): Promise<{ ok: boolean; canceled?: boolean; message?: string }> => {
  if (!localModel) return { ok: false, message: t('local.noEngine') }
  const owner = settingsWin && !settingsWin.isDestroyed() ? settingsWin : undefined
  const res = owner
    ? await dialog.showOpenDialog(owner, {
        title: t('local.importTitle'),
        properties: ['openFile'],
        filters: [{ name: 'GGUF Model', extensions: ['gguf'] }]
      })
    : await dialog.showOpenDialog({
        title: t('local.importTitle'),
        properties: ['openFile'],
        filters: [{ name: 'GGUF Model', extensions: ['gguf'] }]
      })
  if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true }
  const picked = res.filePaths[0]
  if (!localModel.validateImportPath(picked)) {
    return { ok: false, message: t('local.importInvalid') }
  }
  localModel.unload()
  settings.update({ localModelPath: picked, localTranslate: true })
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('local:state', currentLocalState())
  return { ok: true }
})
ipcMain.handle('mac:settings-status', () => macSettingsStatus())
ipcMain.handle('mac:open-settings', (_event, pane: string) => openMacSettings(pane))
ipcMain.handle('mac:reset-permission', (_event, kind: string) => resetMacPermission(kind))
/** 本机已有的 OpenAI 兼容凭据（Codex 配置、CC Switch），可一键导入 */
ipcMain.handle('openai:sources', (): OpenAISource[] =>
  findOpenAISources().map((f) => ({ id: f.id, label: f.label, baseURL: f.baseURL, hasKey: !!f.apiKey, model: f.model }))
)
ipcMain.handle('openai:import', (_e, id: string) => {
  const src = findOpenAISources().find((f) => f.id === id)
  if (!src) return settings.public()
  settings.update({ localTranslate: false, provider: 'custom', providers: { custom: { baseUrl: src.baseURL, key: src.apiKey, model: '' } } })
  return settings.public()
})
/** 打开服务商的网页（获取 Key、文档）；只允许 https */
ipcMain.on('shell:open', (_e, url: string) => {
  if (/^https:[/][/]/.test(url)) void shell.openExternal(url)
})
/** 拉取服务端模型列表，按一次翻译的估算费用从低到高排序（价格来自 models.dev） */
ipcMain.handle('models:list', async (_e, id?: ProviderId): Promise<{ ok: boolean; models: ModelInfo[]; message?: string }> => {
  const signInProblem = await ensureFreshToken(id)
  if (signInProblem) return { ok: false, models: [], message: signInProblem }
  const s = settings.get()
  const r = resolveProvider(s, id ?? s.provider)
  if (!r) return { ok: false, models: [], message: id === 'chatgpt' ? t('models.signInFirst') : t('models.keyFirst') }
  const bundled = join(resources, 'model-prices.json')
  try {
    // 价格库在后台刷新，不拖慢列表；这次先用缓存或安装包内置的价格
    void refreshPrices(bundled)
    if (r.info.id === 'chatgpt') {
      // 会员额度内使用，不按 token 计费：不显示价格
      const ids = await listPlanModels(r.apiKey)
      return { ok: true, models: ids.map((m) => ({ id: m, input: null, output: null, vision: null, perCall: null })) }
    }
    const ids = await new OpenAIEngine({ baseURL: r.baseURL, apiKey: r.apiKey }, 'x').listModels()
    return { ok: true, models: sortByPrice(ids, bundled) }
  } catch (e) {
    return { ok: false, models: [], message: errorText(e) }
  }
})
/** 识别 Key 属于哪家服务 */
ipcMain.handle('key:detect', (_e, key: string) => detectProvider(key))

/** 用 ChatGPT 账号登录：打开浏览器，等待回调 */
ipcMain.handle('chatgpt:signin', async (): Promise<{ ok: boolean; message?: string }> => {
  try {
    const s = settings.get()
    const sess = await signInChatGPT(s.installId, chatgptSession(s))
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.focus()
    settings.update({ localTranslate: false, provider: 'chatgpt', providers: { chatgpt: { key: JSON.stringify(sess), label: sess.email ?? '', baseUrl: '', expired: false } } })
    return { ok: true }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
})
ipcMain.on('chatgpt:cancel', () => cancelSignIn())
ipcMain.handle('chatgpt:signout', () => {
  settings.update({ providers: { chatgpt: { key: '', label: '', expired: false } } })
  return settings.public()
})

ipcMain.handle('app:info', () => ({ version: app.getVersion() }))
ipcMain.handle('update:state', () => updateState())
ipcMain.handle('update:check', () => checkUpdate())
ipcMain.on('update:install', () => {
  if (!updateState().manualInstall) quitting = true
  installNow()
})
ipcMain.handle('ocr:info', () => {
  const ep = typeof ocr.expectedProvider === 'function' ? ocr.expectedProvider() : ocr.provider
  return ep === 'dml' ? t('ocr.gpu') : t('ocr.cpu')
})
ipcMain.on('capture:start', () => void startCapture())
ipcMain.on('settings:open', () => {
  hideOverlays(true)
  openSettings()
})

ipcMain.handle('engine:test', async () => {
  const signInProblem = await ensureFreshToken()
  if (signInProblem) return { ok: false, message: signInProblem }
  const s = settings.get()
  const eng = engine ?? buildEngine(s)
  if (!eng) return { ok: false, message: engineStatus().detail }
  const t0 = Date.now()
  const ctl = new AbortController()
  // 一张写着 "Good morning!" 的小图走一遍完整流程（不用 Hello, world：模型常把它当成代码里的固定写法原样保留）
  const img = nativeImage.createFromPath(join(resources, 'test.png'))
  const size = img.getSize()
  try {
    let got = ''
    await eng.translate(
      {
        image: { base64: img.toPNG().toString('base64'), mediaType: 'image/png', width: size.width, height: size.height },
        lines: [{ id: 1, text: 'Good morning!', score: 1, box: { x: 8, y: 8, w: size.width - 16, h: size.height - 16 } }],
        target: LANGUAGES.find((l) => l.code === s.targetLang) ?? LANGUAGES[0],
        styleHint: ''
      },
      (ev) => {
        if (ev.type === 'block') got = ev.block.translation
      },
      ctl.signal
    )
    scheduleSaveModelCaps()
    return { ok: true, message: t('test.result', { got, s: ((Date.now() - t0) / 1000).toFixed(1) }) }
  } catch (err) {
    scheduleSaveModelCaps()
    return { ok: false, message: (await chatgptAuthProblem(err)) ?? errorText(err) }
  }
})

// ------------------------------------------------------------------ 快捷键 / 托盘
let registeredHotkey = ''
const winSpace = new WinSpaceHotkey()
const hotkeyLabel = (value: string) => acceleratorLabel(value, process.platform, uiLang())
async function registerHotkey(hotkey: string): Promise<boolean> {
  if (registeredHotkey) globalShortcut.unregister(registeredHotkey)
  registeredHotkey = ''
  if (process.platform === 'win32' && hotkey === 'Super+Space') {
    await winSpace.setMode(0)
    return winSpace.setMode(1)
  }
  void winSpace.setMode(0)
  try {
    if (globalShortcut.register(hotkey, onHotkey)) {
      registeredHotkey = hotkey
      return true
    }
  } catch {
    /* 非法组合 */
  }
  return false
}

ipcMain.handle('hotkey:set', async (_e, hotkey: string) => {
  const prev = settings.get().hotkey
  if (await registerHotkey(hotkey)) {
    settings.update({ hotkey })
    updateTray()
    return { ok: true }
  }
  await registerHotkey(prev)
  return { ok: false, message: t('hotkey.taken') }
})

ipcMain.handle('hotkey:suspend', (_e, on: boolean) => {
  // 录制快捷键时暂停全局热键
  if (on) {
    globalShortcut.unregisterAll()
    return winSpace.setMode(2)
  } else return registerHotkey(settings.get().hotkey)
})

function updateTray() {
  if (!tray) return
  tray.setToolTip(`LavaTranslate · ${hotkeyLabel(settings.get().hotkey)}`)
  tray.setContextMenu(Menu.buildFromTemplate(trayMenu()))
}

function trayMenu(): Electron.MenuItemConstructorOptions[] {
  const s = settings.get()
  const u = updateState()
  const upd: Electron.MenuItemConstructorOptions =
    u.state === 'ready'
      ? { label: u.manualInstall ? `${macUpdateText(uiLang(), 'open')} (v${u.next})` : t('tray.updateReady', { v: u.next }), click: () => { if (!u.manualInstall) quitting = true; installNow() } }
      : u.state === 'downloading' || u.state === 'available'
        ? { label: t('tray.updateDownloading', { v: u.next, p: u.percent }), enabled: false }
        : {
            label: u.state === 'checking' ? t('tray.updateChecking') : t('tray.updateCheck', { v: u.version }),
            enabled: u.state !== 'checking' && u.state !== 'disabled',
            click: () => void checkUpdate()
          }
  // 子菜单标题带上英文：误选了看不懂的语言也找得回来
  const langLabel = uiLang() === 'en' ? t('tray.language') : `${t('tray.language')} · Language`
  const pick = (code: string) => () => void settings.update({ uiLang: code })
  const liveActive = liveController?.isActive() ?? false
  const liveLocked = liveController?.isLocked() ?? true
  return [
    // 快捷键用 accelerator 显示（右对齐）；不在这里注册，全局热键另有 globalShortcut。
    // 这一层不放勾选项：有勾选项时 Windows 会在左侧预留一整列空白（语言的单选在子菜单里，不影响这一层）
    { label: t('tray.capture'), accelerator: s.hotkey, registerAccelerator: false, click: () => void startCapture() },
    { label: t('tray.quick'), click: () => startQuick() },
    ...(liveActive
      ? ([
          { type: 'separator' },
          {
            label: t(liveLocked ? 'tray.liveUnlock' : 'tray.liveLock'),
            click: () => liveController?.toggleLock()
          },
          {
            label: t('tray.liveStop'),
            click: () => liveController?.stop()
          }
        ] satisfies Electron.MenuItemConstructorOptions[])
      : []),
    { type: 'separator' },
    { label: t('tray.settings'), click: openSettings },
    {
      label: langLabel,
      submenu: [
        { label: t('tray.langSystem'), type: 'radio', checked: !UI_LANGS.some((l) => l.code === s.uiLang), click: pick('auto') },
        { type: 'separator' },
        ...UI_LANGS.map((l): Electron.MenuItemConstructorOptions => ({ label: l.native, type: 'radio', checked: s.uiLang === l.code, click: pick(l.code) }))
      ]
    },
    isMac && u.state === 'disabled'
      ? { label: uiLang().startsWith('zh') ? '查看版本发布…' : 'View releases…', click: () => { void shell.openExternal('https://github.com/chengcczzjj/LavaTranslate/releases') } }
      : upd,
    { type: 'separator' },
    { label: t('tray.quit'), click: () => app.quit() }
  ]
}

function notify(title: string, body: string) {
  // 未打包时 Electron 发通知会在开始菜单自动建一个指向 electron.exe 的 Electron.lnk，测试时不发
  if (!app.isPackaged) return console.log('[notify]', title, body)
  if (Notification.isSupported()) new Notification({ title, body, icon: join(resources, 'icon.png') }).show()
}

// ------------------------------------------------------------------ 启动
/** 系统显示语言里第一个能当目标语言的 */
function systemTarget() {
  for (const l of app.getPreferredSystemLanguages()) {
    const hit = LANGUAGES.find((x) => langBase(x.code) === langBase(l))
    if (hit) return hit.code
  }
  return settings.get().targetLang
}

app.on('second-instance', () => openSettings())
app.on('activate', () => {
  if (app.isReady() && !overlayActive) openSettings()
})
app.on('child-process-gone', (_event, details) => {
  logError(`child-process-gone (${details.type})`, `${details.reason} exitCode=${details.exitCode}`)
  if (process.platform === 'win32' && details.type === 'GPU' && !quitting) {
    void hideOverlays(true).then(() => rebuildAllOverlays())
  }
})

function updateMacMenu() {
  if (!isMac) return
  // macOS 的标准 Edit 菜单为设置页、回复输入框提供 Command+C/V/A/Z。
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'LavaTranslate', submenu: [
      { role: 'about' },
      { label: t('tray.settings'), accelerator: 'Command+,', click: openSettings },
      { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' }, { role: 'quit' }
    ] },
    { role: 'editMenu' },
    { role: 'windowMenu' }
  ]))
}

/**
 * 旧名称「Lens 截图翻译」的配置搬到新目录。
 * Key 不搬：safeStorage 的密钥存在各自数据目录的 Local State 里，换了目录就解不开，需要重新填写。
 * 格式转换（engine / openaiKey → providers）由 settings.load() 统一处理。
 */
function migrateLegacy() {
  if (AUTOTEST || process.env.LENS_ENGINE_TEST || process.env.LENS_SIGNIN_TEST) return
  const dir = app.getPath('userData')
  const legacy = join(app.getPath('appData'), 'Lens 截图翻译', 'settings.json')
  if (existsSync(join(dir, 'settings.json')) || !existsSync(legacy)) return
  try {
    const old = JSON.parse(readFileSync(legacy, 'utf8')) as Record<string, unknown>
    for (const k of ['apiKey', 'openaiKey']) if (String(old[k] ?? '').startsWith('enc:')) old[k] = ''
    // 「Claude 账号」登录已移除（Anthropic 不允许第三方软件使用订阅登录）
    if (old.engine === 'claude-code') delete old.engine
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(old, null, 2))
  } catch (e) {
    logError('migrate', e)
  }
}

let idlePreloadTimer: NodeJS.Timeout | null = null

export const startup = app.whenReady().then(async () => {
  migrateLegacy()
  let s = settings.load()
  if (!s.installId) s = settings.update({ installId: `urn:uuid:${randomUUID()}` })
  if (process.env.LENS_REVIEW || process.env.LENS_MOCK || process.env.LENS_PASSTEST) {
    const dev = await import('./devtest')
    if (process.env.LENS_REVIEW) fixtureEngine = new dev.FixtureEngine()
    mockEngine = fixtureEngine ?? new dev.MockEngine()
    if (mockEngine instanceof dev.MockEngine) {
      const m = mockEngine
      mockTranslateCalls = () => m.translateCalls
    }
  }

  // 最优先启动遮罩窗口预热与全局快捷键注册，让刚启动应用后的首次按键能够立即响应
  syncOverlays()
  screen.on('display-added', syncOverlays)
  screen.on('display-removed', syncOverlays)
  screen.on('display-metrics-changed', syncOverlays)

  const onWinSpacePress = (recording: boolean) => {
    if (recording) settingsWin?.webContents.send('hotkey:recorded', 'Super+Space')
    else onHotkey()
  }
  const onWinSpaceExpired = () => {
    if (quitting) return
    if (overlayActive) logError('overlay expired', `framesShown=${framesShown} heartbeats=${overlayHeartbeats.size}/${captures.size}`)
    void hideOverlays(true, true)
  }
  if (typeof winSpace.configure === 'function') {
    winSpace.configure(onWinSpacePress, requestScrollAtCursor, onWinSpaceExpired)
  } else {
    await winSpace.start(onWinSpacePress, requestScrollAtCursor, onWinSpaceExpired)
  }
  const hotkeyReady = registerHotkey(s.hotkey)
  if (isMac) void prepareMacPermissions?.()

  loadModelCaps()
  sentLang = uiLang()
  updateMacMenu()
  if (isMac) app.dock?.setIcon(nativeImage.createFromPath(appIcon))
  buildEngine(s)
  // OCR loads on the first capture/settings request, not during Windows sign-in.

  const trayImage = nativeImage.createFromPath(join(resources, 'tray.png'))
  tray = new Tray(isMac ? trayImage.resize({ width: 18, height: 18 }) : trayImage)
  // 单击截图、双击打开设置：单击要等过双击间隔才动作，否则双击会先触发一次截图
  let clickTimer: NodeJS.Timeout | null = null
  let lastDouble = 0
  tray.on('click', () => {
    if (isMac) return // macOS 左键直接打开菜单，由菜单项启动截图。
    if (Date.now() - lastDouble < 600) return
    if (clickTimer) clearTimeout(clickTimer)
    clickTimer = setTimeout(() => {
      clickTimer = null
      void startCapture()
    }, 280)
  })
  tray.on('double-click', () => {
    if (isMac) return
    lastDouble = Date.now()
    if (clickTimer) clearTimeout(clickTimer)
    clickTimer = null
    void hideOverlays(true)
    openSettings()
  })
  updateTray()

  initUpdater({
    enabled: () => settings.get().autoUpdate,
    onChange: (st) => {
      if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('update:state', st)
      updateTray()
      if (st.state === 'ready') {
        notify(t('notify.updateReadyTitle'), st.manualInstall ? macUpdateText(uiLang(), 'install') : t('notify.updateReadyBody', { v: st.next }))
      }
    }
  })

  const ok = await hotkeyReady
  if (!AUTOTEST) {
    idlePreloadTimer = setTimeout(() => {
      idlePreloadTimer = null
      if (quitting) return
      if (process.platform === 'win32') warmWin32?.()
      preloadCapture?.(isMac && screenPermissionGranted())
    }, 120)
    idlePreloadTimer.unref?.()
  }
  if (process.platform === 'win32') {
    const releaseInput = () => { void hideOverlays(true); void winSpace.setMode(0) }
    powerMonitor.on('lock-screen', releaseInput)
    powerMonitor.on('suspend', releaseInput)
    powerMonitor.on('unlock-screen', () => {
      void registerHotkey(settings.get().hotkey)
      syncOverlays()
    })
    powerMonitor.on('resume', () => {
      void registerHotkey(settings.get().hotkey)
      rebuildAllOverlays()
    })
  }
  settings.onChange((next, prev) => {
    if (prev.localTranslate && !next.localTranslate) localModel?.unload()
    if (next.localModelPath !== prev.localModelPath) localModel?.unload()
    if (
      next.localTranslate !== prev.localTranslate ||
      next.localModelPath !== prev.localModelPath ||
      next.provider !== prev.provider ||
      JSON.stringify(next.providers[next.provider]) !== JSON.stringify(prev.providers[prev.provider])
    ) {
      buildEngine(next)
      if (next.localTranslate && (!prev.localTranslate || next.localModelPath !== prev.localModelPath)) {
        engine?.warm?.()
      }
    }
    if (next.launchAtLogin !== prev.launchAtLogin) app.setLoginItemSettings({ openAtLogin: next.launchAtLogin })
    if (next.autoUpdate !== prev.autoUpdate) setAutoUpdate(next.autoUpdate)
    if (next.uiLang !== prev.uiLang) broadcastUiLang()
    updateTray()
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings:changed', settings.public())
    if (next.autoTranslate !== prev.autoTranslate) {
      for (const o of overlays.values()) if (!o.win.isDestroyed()) o.win.webContents.send('settings:changed', settings.public())
    }
    if (next.replyTone !== prev.replyTone && isQuickHealthy(quickState)) {
      quickState.win.webContents.send('settings:changed', settings.public())
    }
    if (liveController?.isActive()) {
      const lp: LiveConfigPatch = {}
      if (next.liveMode !== prev.liveMode) lp.mode = next.liveMode
      if (next.liveBilingual !== prev.liveBilingual) lp.bilingual = next.liveBilingual
      if (next.liveFontSize !== prev.liveFontSize) lp.fontSize = next.liveFontSize
      if (next.liveSlowTyping !== prev.liveSlowTyping) lp.slowTyping = next.liveSlowTyping
      if (next.targetLang !== prev.targetLang) lp.targetLang = next.targetLang
      if (Object.keys(lp).length > 0) liveController.applyPatch(lp)
    }
  })

  if (process.env.LENS_SHOWTEST) {
    for (const [at, fn] of [
      [2500, () => void startCapture()],
      [4000, () => void hideOverlays()],
      [5000, () => void startCapture()],
      [6500, () => void hideOverlays()],
      [7500, () => void startCapture()],
      [9000, () => void hideOverlays().then(() => app.quit())]
    ] as [number, () => void][])
      setTimeout(fn, at)
    return
  }

  if (process.env.LENS_PASSTEST) {
    const { runPassTest } = await import('./devtest')
    setTimeout(() => void runPassTest({ hide: () => hideOverlays(), overlays: () => [...overlays.values()].map((o) => o.win), modelCalls: () => mockTranslateCalls?.() ?? 0 }), 1500)
    return
  }

  // LENS_DETECT_TEST=<Key1,Key2…>：只测识别 Key 属于哪家（不打印 Key 本身）
  if (process.env.LENS_DETECT_TEST) {
    for (const k of process.env.LENS_DETECT_TEST.split(',')) console.log('[detect]', k.slice(0, 7) + '…', JSON.stringify(await detectProvider(k)))
    return app.quit()
  }

  // LENS_SIGNIN_TEST=1：ChatGPT 登录刷新与设置保存（令牌接口用假响应，不需要真账号）
  if (process.env.LENS_SIGNIN_TEST) {
    const { runSignInTest } = await import('./devtest')
    return void runSignInTest({ ensure: ensureFreshToken, authProblem: chatgptAuthProblem, status: engineStatus })
  }

  if (process.env.LENS_ENGINE_TEST) {
    const { fakeModelServer, runEngineTest } = await import('./devtest')
    const img = nativeImage.createFromPath(join(process.env.LENS_AUTOTEST_ROOT || app.getAppPath(), '.scratch', process.env.LENS_ENGINE_IMAGE ?? 'test1.png'))
    const size = img.getSize()
    const bgra = img.toBitmap()
    const rgba = new Uint8Array(bgra.length)
    for (let i = 0; i < bgra.length; i += 4) {
      rgba[i] = bgra[i + 2]
      rgba[i + 1] = bgra[i + 1]
      rgba[i + 2] = bgra[i]
      rgba[i + 3] = 255
    }
    const lines = await ocr.recognize({ data: rgba, width: size.width, height: size.height })
    const enc = encodeForModel(rgba, size.width, size.height)
    // LENS_PROVIDER=<服务商> + LENS_PROVIDER_KEY：直接测某家服务；
    // LENS_OPENAI_SOURCE=ccs:<名称> / codex：用本机 Codex / CC Switch 的凭据，按自定义服务测（自测数据目录里没有 Key）；
    // LENS_OPENAI_FAKE=1：本地假服务（只有 Chat Completions），检查接口自动回退
    const fake = process.env.LENS_OPENAI_FAKE ? await fakeModelServer() : null
    const all = process.env.LENS_OPENAI_SOURCE ? findOpenAISources() : []
    const src = all.find((f) => f.id === process.env.LENS_OPENAI_SOURCE)
    if (process.env.LENS_OPENAI_SOURCE && !src) console.log('[engine] sources:', all.map((f) => f.id).join(', '))
    const id = (process.env.LENS_PROVIDER as ProviderId | undefined) ?? (fake || src ? 'custom' : s.provider)
    const conf = fake
      ? { baseUrl: fake.url, key: 'sk-test-0000' }
      : src
        ? { baseUrl: src.baseURL, key: src.apiKey }
        : { key: process.env.LENS_PROVIDER_KEY ?? '', baseUrl: '' }
    const model = process.env.LENS_OPENAI_MODEL ?? s.providers[id]?.model ?? ''
    // 只在内存里拼一份配置（Key 明文，不写盘）：resolveProvider 解密时明文原样返回
    const eng = engineFor({ ...s, provider: id, providers: { ...s.providers, [id]: { ...conf, model } } })
    if (!eng) {
      console.log('[engine] no api credentials')
      return app.quit()
    }
    void runEngineTest(eng, lines, enc.image)
    return
  }

  if (process.env.LENS_REVIEW) {
    const { runReview } = await import('./devtest')
    await ocr.init()
    const display = screen.getPrimaryDisplay()
    setTimeout(() => {
      void runReview({
        display,
        mock: null,
        engine: fixtureEngine! as any,
        scenarios: process.env.LENS_REVIEW === '1' ? [] : process.env.LENS_REVIEW!.split(','),
        setTarget: (code) => settings.update({ targetLang: code }),
        setSettings: (p) => {
          settings.update(p)
        },
        openSettings: () => {
          openSettings()
          return settingsWin!
        },
        overlayWin: () => overlays.get(display.id)!.win,
        inject: async (cap, refresh) => {
          syncOverlays()
          presentCaptures([cap], refresh)
        },
        waitDone: () => new Promise((resolve) => pipeline.once('end', () => resolve()))
      })
    }, 1500)
    return
  }

  if (AUTOTEST) {
    const dev = await import('./devtest')
    const mock = mockEngine instanceof dev.MockEngine ? mockEngine : null
    await ocr.init()
    const display = screen.getPrimaryDisplay()
    if (process.env.LENS_I18N) {
      const langs = process.env.LENS_I18N === 'all' ? UI_LANGS.map((l) => l.code) : process.env.LENS_I18N.split(',')
      setTimeout(
        () =>
          void dev.runI18nShots(
            {
              display,
              openSettings: () => {
                openSettings()
                return settingsWin!
              },
              mock,
              setSettings: (p) => {
                settings.update(p)
              },
              overlayWin: () => overlays.get(display.id)!.win,
              inject: async (cap, refresh) => {
                syncOverlays()
                presentCaptures([cap], refresh)
              },
              waitDone: () => new Promise((resolve) => pipeline.once('end', () => resolve())),
              trayMenu
            },
            langs
          ),
        1500
      )
      return
    }
    setTimeout(() => {
      void dev.runAutotest({
        display,
        openSettings: () => {
          openSettings()
          return settingsWin!
        },
        mock,
        setSettings: (p) => {
          settings.update(p)
        },
        quick: () => startQuick(),
        overlayWin: () => (quickState?.open && isQuickHealthy(quickState) ? quickState.win : overlays.get(display.id)!.win),
        inject: async (cap, refresh) => {
          syncOverlays()
          presentCaptures([cap], refresh)
        },
        waitDone: () =>
          new Promise((resolve) =>
            pipeline.once('end', (r) => {
              console.log('[autotest] pipeline', JSON.stringify(r))
              resolve()
            })
          )
      })
    }, 1500)
    return
  }

  if (!s.firstRunDone) {
    // 第一次运行：默认译成系统语言
    settings.update({ firstRunDone: true, targetLang: systemTarget() })
    openSettings()
  } else if (!ok) {
    notify(t('notify.hotkeyFailedTitle'), t('notify.hotkeyFailedBody', { key: hotkeyLabel(s.hotkey) }))
    openSettings()
  } else {
    notify(t('notify.runningTitle'), t('notify.runningBody', { key: hotkeyLabel(s.hotkey) }))
  }
})

app.on('window-all-closed', () => {
  /* 常驻托盘 */
})

app.on('before-quit', () => {
  quitting = true
  if (idlePreloadTimer) {
    clearTimeout(idlePreloadTimer)
    idlePreloadTimer = null
  }
  cancelFades()
  clearCaptureWarmTimer()
  clearQuickRevealTimer()
  clearQuickWarmTimer()
  stopQuickDrag()
  liveController?.destroy()
  flushModelCaps()
  engine?.dispose()
  localModel?.dispose()
  globalShortcut.unregisterAll()
  winSpace.stop()
  ocr.stop()
})

