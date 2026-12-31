// macOS 系统权限与全局空格状态；只在 Mac 上加载系统框架。
import { app, dialog, shell, systemPreferences, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { uiLang } from './i18n'

export const isMac = process.platform === 'darwin'

const SETTINGS_PANES = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  input: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
  login: 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
  keyboard: 'x-apple.systempreferences:com.apple.Keyboard-Settings.extension'
} as const

const TCC_SERVICES = {
  screen: 'ScreenCapture',
  input: 'ListenEvent'
} as const

type PermissionPane = keyof typeof TCC_SERVICES
type TccService = (typeof TCC_SERVICES)[PermissionPane]

const DEFAULT_MAC_BUNDLE_ID = 'com.lavatranslate.app'
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const TCC_STATE_FILE = 'mac-tcc-state.json'

interface MacTccState {
  /** 已检查过的打包构建指纹；同一构建再次启动时跳过额外探测与重置 */
  checkedBuild?: string
  /** 已执行过 ScreenCapture 自动重置的构建指纹 */
  screenResetBuild?: string
  /** 已执行过 ListenEvent 自动重置的构建指纹 */
  inputResetBuild?: string
}

let permissionPrep: Promise<void> | null = null
const autoResetServices = new Set<TccService>()
const requestedAfterReset = new Set<TccService>()

function statSignature(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return ''
  }
}

function resolveMacBundleId(): string {
  try {
    const execPath = process.execPath
    if (execPath) {
      const plist = readFileSync(join(dirname(execPath), '..', 'Info.plist'), 'utf8')
      const m = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/.exec(plist)
      if (m?.[1] && BUNDLE_ID_RE.test(m[1])) return m[1]
    }
  } catch {
    /* 打包应用缺少或无法读取 Info.plist 时回退到固定 Bundle ID */
  }
  return DEFAULT_MAC_BUNDLE_ID
}

function currentBuildFingerprint(): string | null {
  const version = typeof app.getVersion === 'function' ? app.getVersion() : ''
  const execPath = process.execPath || ''
  const execSig = execPath ? statSignature(execPath) : ''
  const codeResSig = execPath ? statSignature(join(dirname(execPath), '..', '_CodeSignature', 'CodeResources')) : ''
  if (!version && !execSig) return null
  return `${version}|${execSig}|${codeResSig}`
}

function tccStatePath(): string | null {
  if (typeof app.getPath !== 'function') return null
  try {
    return join(app.getPath('userData'), TCC_STATE_FILE)
  } catch {
    return null
  }
}

function readTccState(): MacTccState {
  const file = tccStatePath()
  if (!file || !existsSync(file)) return {}
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw as MacTccState : {}
  } catch {
    return {}
  }
}

function writeTccState(next: MacTccState): void {
  const file = tccStatePath()
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    const json = JSON.stringify(next, null, 2)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, json, { flush: true, mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* 忽略非 POSIX 权限错误 */ }
    try {
      renameSync(tmp, file)
    } catch {
      writeFileSync(file, json, { mode: 0o600 })
      try { chmodSync(file, 0o600) } catch { /* 忽略 */ }
      rmSync(tmp, { force: true })
    }
  } catch (e) {
    console.error('macOS TCC state write failed', e)
  }
}

function runTccReset(service: TccService): Promise<{ ok: boolean; error?: string }> {
  if (!isMac) return Promise.resolve({ ok: false, error: 'unsupported' })
  if (!app.isPackaged) return Promise.resolve({ ok: false, error: 'dev-mode' })
  const bundleId = resolveMacBundleId()
  if (!BUNDLE_ID_RE.test(bundleId)) return Promise.resolve({ ok: false, error: 'invalid-bundle-id' })
  return new Promise((resolve) => {
    execFile('/usr/bin/tccutil', ['reset', service, bundleId], { timeout: 4000 }, (err) => {
      if (err) {
        console.error('macOS tccutil reset failed', service, err)
        resolve({ ok: false, error: err.message })
        return
      }
      resolve({ ok: true })
    })
  })
}

/**
 * 打包版更新/重装后，ad-hoc 签名变化会导致旧 TCC 记录失效但系统设置开关仍显示为“已开启”。
 * 若当前构建指纹变化且对应权限检测未生效，自动执行一次 `tccutil reset` 清理旧记录；
 * 若已使用 Developer ID 签名且权限自动继承为 granted，则不会触发重置。
 */
export function prepareMacPermissions(): Promise<void> {
  if (!isMac || !app.isPackaged || typeof app.getPath !== 'function') return Promise.resolve()
  if (permissionPrep) return permissionPrep
  const build = currentBuildFingerprint()
  if (!build) return Promise.resolve()
  const state = readTccState()
  if (state.checkedBuild === build) return Promise.resolve()

  const screenOk = hasScreenCapturePermission()
  const inputOk = listenGranted || (api()?.canListen() ?? false)
  if (inputOk) listenGranted = true

  const resetScreen = !screenOk && state.screenResetBuild !== build
  const resetInput = !inputOk && state.inputResetBuild !== build

  // 先同步落盘标记再执行 tccutil，防止系统重置权限时终止进程导致重启循环。
  writeTccState({
    checkedBuild: build,
    screenResetBuild: resetScreen ? build : state.screenResetBuild,
    inputResetBuild: resetInput ? build : state.inputResetBuild
  })

  if (!resetScreen && !resetInput) return Promise.resolve()

  permissionPrep = (async () => {
    if (resetScreen) {
      const res = await runTccReset('ScreenCapture')
      if (res.ok) autoResetServices.add('ScreenCapture')
    }
    if (resetInput) {
      const res = await runTccReset('ListenEvent')
      if (res.ok) autoResetServices.add('ListenEvent')
    }
  })().finally(() => {
    permissionPrep = null
  })
  return permissionPrep
}

export async function openMacSettings(pane: string): Promise<void> {
  if (!isMac || !Object.hasOwn(SETTINGS_PANES, pane)) return
  if (permissionPrep) await permissionPrep
  // 自动重置清掉旧条目后，用户若直接从设置页点击“打开设置”，先向系统发起一次请求以便应用重新出现在列表（关闭态）。
  if (pane === 'screen' && autoResetServices.has('ScreenCapture') && !requestedAfterReset.has('ScreenCapture') && !hasScreenCapturePermission()) {
    api()?.requestCapture()
    requestedAfterReset.add('ScreenCapture')
  } else if (pane === 'input' && autoResetServices.has('ListenEvent') && !requestedAfterReset.has('ListenEvent') && !listenGranted && !(api()?.canListen() ?? false)) {
    api()?.requestListen()
    requestedAfterReset.add('ListenEvent')
  }
  await shell.openExternal(SETTINGS_PANES[pane as keyof typeof SETTINGS_PANES])
}

export async function resetMacPermission(kind: string): Promise<{ ok: boolean; error?: string }> {
  if (!isMac || !Object.hasOwn(TCC_SERVICES, kind)) return { ok: false, error: 'unsupported' }
  if (!app.isPackaged) return { ok: false, error: 'dev-mode' }
  if (permissionPrep) await permissionPrep
  const pane = kind as PermissionPane
  const service = TCC_SERVICES[pane]
  if (pane === 'screen') screenGranted = false
  else listenGranted = false
  requestedAfterReset.delete(service)

  const res = await runTccReset(service)
  if (!res.ok) return res

  autoResetServices.add(service)
  if (pane === 'screen') api()?.requestCapture()
  else api()?.requestListen()
  requestedAfterReset.add(service)
  await shell.openExternal(SETTINGS_PANES[pane])
  return { ok: true }
}

export function macSettingsStatus() {
  if (!isMac) return null
  return {
    screen: systemPreferences.getMediaAccessStatus('screen') === 'granted',
    input: api()?.canListen() ?? false,
    launchAtLogin: app.getLoginItemSettings().openAtLogin
  }
}

interface Quartz {
  requestCapture: () => boolean
  canListen: () => boolean
  requestListen: () => boolean
  keyState: (source: number, key: number) => boolean
}

let quartz: Quartz | null | undefined
function api(): Quartz | null {
  if (!isMac) return null
  if (quartz !== undefined) return quartz
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { load } = require('koffi') as typeof import('koffi')
    const cg = load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    quartz = {
      requestCapture: cg.func('bool CGRequestScreenCaptureAccess()'),
      canListen: cg.func('bool CGPreflightListenEventAccess()'),
      requestListen: cg.func('bool CGRequestListenEventAccess()'),
      keyState: cg.func('bool CGEventSourceKeyState(int stateID, uint16_t key)')
    }
  } catch (e) {
    console.error('macOS CoreGraphics unavailable', e)
    quartz = null
  }
  return quartz
}

let macBtnFn: ((stateId: number, button: number) => boolean) | null | undefined

/** macOS 全局鼠标左键物理按下状态（用于免激活小窗拖拽防丢 mouseup 兜底；不可用时返回 null） */
export function macMouseButtonDown(): boolean | null {
  if (!isMac) return null
  if (macBtnFn === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { load } = require('koffi') as typeof import('koffi')
      const cg = load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
      macBtnFn = cg.func('bool CGEventSourceButtonState(int stateID, uint32_t button)')
    } catch {
      macBtnFn = null
    }
  }
  if (!macBtnFn) return null
  try {
    return Boolean(macBtnFn(0, 0))
  } catch {
    return null
  }
}

const chinese = () => uiLang().startsWith('zh')
let permissionDialog: Promise<void> | null = null
let beforePermissionDialog: (() => void | Promise<void>) | null = null

export function onBeforePermissionDialog(fn: () => void | Promise<void>) {
  beforePermissionDialog = fn
}

export function isPermissionDialogOpen(): boolean {
  return permissionDialog !== null
}

function explainPermission(kind: TccService) {
  if (permissionDialog) return permissionDialog
  permissionDialog = (async () => {
    // 弹窗打开前必须同步收起任何全屏/置顶遮罩，避免挡住系统或应用模态授权框导致无法点击。
    await beforePermissionDialog?.()
    const zh = chinese()
    const screen = kind === 'ScreenCapture'
    const permission = screen ? (zh ? '录屏与系统录音' : 'Screen & System Audio Recording') : (zh ? '输入监控' : 'Input Monitoring')
    const wasAutoReset = app.isPackaged && autoResetServices.has(kind)
    const detail = wasAutoReset
      ? (zh
        ? `检测到版本更新，已自动清理旧版${permission}记录。请在「系统设置 → 隐私与安全 → ${permission}」中重新允许 LavaTranslate，然后按 ⌘Q 完全退出并重新打开应用。若开关仍显示已开启，请点击「重置旧权限」，或在列表中选中 LavaTranslate 点左下角「−」移除后重试。`
        : `App update detected — the stale ${permission} entry was automatically cleared. Allow LavaTranslate in System Settings → Privacy & Security → ${permission}, then quit (⌘Q) and reopen the app. If the switch still appears on, click "Reset permission" or select LavaTranslate and click "−" to remove it.`)
      : (zh
        ? `${screen ? '截屏翻译需要读取屏幕画面。' : '按住空格操作其他应用、松开后恢复翻译，需要读取全局空格状态；不记录输入内容。'}在「系统设置 → 隐私与安全 → ${permission}」中允许 ${app.isPackaged ? 'LavaTranslate' : 'Electron（开发模式）'}，然后完全退出并重新打开应用。${app.isPackaged ? '若更新后开关已显示开启但仍未生效，可点击「重置旧权限」，或在列表中选中 LavaTranslate 点左下角「−」移除后重新允许。' : ''}`
        : `${screen ? 'Screenshot translation needs access to your screen.' : 'Holding Space to interact with another app requires reading the global Space key state. Typed text is not recorded.'} Allow ${app.isPackaged ? 'LavaTranslate' : 'Electron (development mode)'} in System Settings → Privacy & Security → ${permission}, then quit and reopen the app.${app.isPackaged ? ' If the switch already appears on after an update, click "Reset permission" or select LavaTranslate and click "−" to remove and re-add it.' : ''}`)
    const buttons = app.isPackaged
      ? (zh ? ['打开系统设置', '稍后', '重置旧权限'] : ['Open System Settings', 'Later', 'Reset permission'])
      : (zh ? ['打开系统设置', '稍后'] : ['Open System Settings', 'Later'])
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'LavaTranslate',
      message: zh ? `请允许${permission}` : `Allow ${permission}`,
      detail,
      buttons,
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    const pane: PermissionPane = screen ? 'screen' : 'input'
    if (response === 0) await openMacSettings(pane)
    else if (response === 2 && app.isPackaged) {
      const res = await resetMacPermission(pane)
      if (!res.ok) await openMacSettings(pane)
    }
  })().finally(() => { permissionDialog = null })
  return permissionDialog
}

/** 在创建截图前检查，拒绝时不能继续抓到只有桌面背景的假截图。 */
let screenGranted = false
let listenGranted = false

export function hasScreenCapturePermission(): boolean {
  if (!isMac || screenGranted) return true
  if (systemPreferences.getMediaAccessStatus('screen') === 'granted') {
    screenGranted = true
    return true
  }
  return false
}

export async function ensureScreenCapture(): Promise<boolean> {
  if (hasScreenCapturePermission()) return true
  if (permissionPrep) {
    await permissionPrep
    if (hasScreenCapturePermission()) return true
  }
  // macOS 对「从未申请」也可能报告 denied；必须显式申请，才能出现在系统授权列表。
  api()?.requestCapture()
  if (autoResetServices.has('ScreenCapture')) requestedAfterReset.add('ScreenCapture')
  if (systemPreferences.getMediaAccessStatus('screen') === 'granted') {
    screenGranted = true
    return true
  }
  await explainPermission('ScreenCapture')
  return false
}

/** 运行期或更新后 ScreenCaptureKit 返回 TCC 拒绝（-3801）时复位缓存并弹出权限修复引导 */
export async function reportScreenCaptureDenied(): Promise<void> {
  if (!isMac) return
  screenGranted = false
  await explainPermission('ScreenCapture')
}

/** 只在用户使用空格穿透时申请；普通截图翻译不需要输入监控。 */
export async function ensureKeyMonitoring(): Promise<boolean> {
  if (!isMac || listenGranted) return true
  if (permissionPrep) await permissionPrep
  const cg = api()
  if (cg?.canListen()) {
    listenGranted = true
    return true
  }
  cg?.requestListen()
  if (autoResetServices.has('ListenEvent')) requestedAfterReset.add('ListenEvent')
  if (cg?.canListen()) {
    listenGranted = true
    return true
  }
  await explainPermission('ListenEvent')
  return false
}

export function macSpaceDown(): boolean | null {
  const cg = api()
  if (!cg) return null
  if (!listenGranted) {
    if (!cg.canListen()) return null
    listenGranted = true
  }
  // kCGEventSourceStateHIDSystemState = 1, kVK_Space = 49.
  return cg.keyState(1, 49)
}

export function configureMacOverlay(win: BrowserWindow) {
  if (isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
}

