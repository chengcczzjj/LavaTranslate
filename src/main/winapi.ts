// 少量 Win32 调用（koffi）。按住空格穿透遮罩时用户可能点进了别的软件，
// 遮罩收不到 keyup，只能读全局按键状态；回来时也要绕过系统的前台锁把焦点抢回来。

interface User32 {
  GetAsyncKeyState: (vk: number) => number
  GetForegroundWindow: () => number
  GetWindowThreadProcessId: (hwnd: number, pid: null) => number
  AttachThreadInput: (from: number, to: number, attach: number) => number
  SetForegroundWindow: (hwnd: number) => number
  BringWindowToTop: (hwnd: number) => number
  SetWindowPos: (hwnd: number, after: number, x: number, y: number, w: number, h: number, flags: number) => number
  ShowWindow: (hwnd: number, cmd: number) => number
  IsIconic: (hwnd: number) => number
  IsWindow: (hwnd: number) => number
  IsWindowVisible: (hwnd: number) => number
  GetWindowLongW: (hwnd: number, index: number) => number
  WindowFromPoint: (point: bigint) => number
  GetAncestor: (hwnd: number, flags: number) => number
  GetCurrentThreadId: () => number
}

const HWND_TOPMOST = -1
const HWND_NOTOPMOST = -2
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010
const SWP_SHOWWINDOW = 0x0040
const SWP_HIDEWINDOW = 0x0080
const SW_HIDE = 0
const SW_RESTORE = 9
const GWL_EXSTYLE = -20
const WS_EX_TOPMOST = 0x00000008

let api: User32 | null | undefined

function win32(): User32 | null {
  if (process.platform !== 'win32') return null
  if (api !== undefined) return api
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { load } = require('koffi') as typeof import('koffi')
    const u = load('user32.dll')
    const k = load('kernel32.dll')
    api = {
      GetAsyncKeyState: u.func('short __stdcall GetAsyncKeyState(int vKey)'),
      GetForegroundWindow: u.func('intptr_t __stdcall GetForegroundWindow()'),
      GetWindowThreadProcessId: u.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, void *lpdwProcessId)'),
      AttachThreadInput: u.func('int __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, int fAttach)'),
      SetForegroundWindow: u.func('int __stdcall SetForegroundWindow(intptr_t hWnd)'),
      BringWindowToTop: u.func('int __stdcall BringWindowToTop(intptr_t hWnd)'),
      SetWindowPos: u.func('int __stdcall SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int x, int y, int cx, int cy, uint32_t uFlags)'),
      ShowWindow: u.func('int __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)'),
      IsIconic: u.func('int __stdcall IsIconic(intptr_t hWnd)'),
      IsWindow: u.func('int __stdcall IsWindow(intptr_t hWnd)'),
      IsWindowVisible: u.func('int __stdcall IsWindowVisible(intptr_t hWnd)'),
      GetWindowLongW: u.func('int32_t __stdcall GetWindowLongW(intptr_t hWnd, int nIndex)'),
      WindowFromPoint: u.func('intptr_t __stdcall WindowFromPoint(int64_t point)'),
      GetAncestor: u.func('intptr_t __stdcall GetAncestor(intptr_t hWnd, uint32_t flags)'),
      GetCurrentThreadId: k.func('uint32_t __stdcall GetCurrentThreadId()')
    }
  } catch (e) {
    console.error('win32 api unavailable', e)
    api = null
  }
  return api
}

interface WinEnumApi {
  GetTopWindow: (hwnd: number) => number
  GetWindow: (hwnd: number, cmd: number) => number
  IsWindowVisible: (hwnd: number) => number
  IsIconic: (hwnd: number) => number
  GetWindowLongW: (hwnd: number, index: number) => number
  GetWindowThreadProcessId: (hwnd: number, outPid: Uint32Array) => number
  GetWindowRect: (hwnd: number, outRect: Int32Array) => number
  GetClassNameW: (hwnd: number, outName: Uint16Array, maxCount: number) => number
  DwmGetWindowAttribute: (hwnd: number, attr: number, outVal: Int32Array, cbAttr: number) => number
}

const GW_HWNDNEXT = 2
const WS_EX_TRANSPARENT = 0x00000020
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_APPWINDOW = 0x00040000
const WS_EX_LAYERED = 0x00080000
const WS_EX_NOACTIVATE = 0x08000000
const DWMWA_EXTENDED_FRAME_BOUNDS = 9
const DWMWA_CLOAKED = 14
const SKIP_WINDOW_CLASSES = new Set(['Progman', 'WorkerW', 'IME', 'MSCTFIME UI'])

let enumApi: WinEnumApi | null | undefined
const enumPidBuf = new Uint32Array(1)
const enumCloakedBuf = new Int32Array(1)
const enumRectBuf = new Int32Array(4)
const enumClassBuf = new Uint16Array(64)

function winEnum32(): WinEnumApi | null {
  if (process.platform !== 'win32') return null
  if (enumApi !== undefined) return enumApi
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { load } = require('koffi') as typeof import('koffi')
    const u = load('user32.dll')
    const d = load('dwmapi.dll')
    enumApi = {
      GetTopWindow: u.func('intptr_t __stdcall GetTopWindow(intptr_t hWnd)'),
      GetWindow: u.func('intptr_t __stdcall GetWindow(intptr_t hWnd, uint32_t uCmd)'),
      IsWindowVisible: u.func('int __stdcall IsWindowVisible(intptr_t hWnd)'),
      IsIconic: u.func('int __stdcall IsIconic(intptr_t hWnd)'),
      GetWindowLongW: u.func('int32_t __stdcall GetWindowLongW(intptr_t hWnd, int nIndex)'),
      GetWindowThreadProcessId: u.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *lpdwProcessId)'),
      GetWindowRect: u.func('int __stdcall GetWindowRect(intptr_t hWnd, _Out_ int32_t *lpRect)'),
      GetClassNameW: u.func('int __stdcall GetClassNameW(intptr_t hWnd, _Out_ uint16_t *lpClassName, int nMaxCount)'),
      DwmGetWindowAttribute: d.func('int32_t __stdcall DwmGetWindowAttribute(intptr_t hwnd, uint32_t dwAttribute, _Out_ int32_t *pvAttribute, uint32_t cbAttribute)')
    }
  } catch {
    enumApi = null
  }
  return enumApi
}

/**
 * 单次按 Z 序从顶向下遍历可见窗口（物理像素），彻底替代 node-screenshots/xcap 在 Windows 上的
 * 1+N 次重复 EnumWindows 遍历与可能被无响应后台程序阻塞的跨进程 GetWindowTextW。
 */
export function listWindowsWin32(
  exclude: Set<number> = new Set(),
  selfPid = process.pid
): { x: number; y: number; w: number; h: number }[] | null {
  const e = winEnum32()
  if (!e) return null
  const out: { x: number; y: number; w: number; h: number }[] = []
  const seen = new Set<number>()
  let hwnd = Number(e.GetTopWindow(0))
  for (let steps = 0; hwnd && steps < 2048; steps++, hwnd = Number(e.GetWindow(hwnd, GW_HWNDNEXT))) {
    if (seen.has(hwnd)) break
    seen.add(hwnd)
    if (exclude.has(hwnd)) continue
    if (!e.IsWindowVisible(hwnd) || e.IsIconic(hwnd)) continue
    const ex = e.GetWindowLongW(hwnd, GWL_EXSTYLE)
    if ((ex & WS_EX_TRANSPARENT) !== 0 && (ex & WS_EX_LAYERED) !== 0) continue
    if (((ex & WS_EX_TOOLWINDOW) !== 0 || (ex & WS_EX_NOACTIVATE) !== 0) && (ex & WS_EX_APPWINDOW) === 0) continue
    enumPidBuf[0] = 0
    e.GetWindowThreadProcessId(hwnd, enumPidBuf)
    if (enumPidBuf[0] === selfPid) continue
    enumCloakedBuf[0] = 0
    if (e.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, enumCloakedBuf, 4) === 0 && enumCloakedBuf[0] !== 0) continue
    const classLen = e.GetClassNameW(hwnd, enumClassBuf, enumClassBuf.length)
    if (classLen > 0) {
      const cls = String.fromCharCode(...enumClassBuf.subarray(0, Math.min(classLen, enumClassBuf.length)))
      if (SKIP_WINDOW_CLASSES.has(cls)) continue
    }
    const gotDwm = e.DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, enumRectBuf, 16) === 0
    if (!gotDwm && !e.GetWindowRect(hwnd, enumRectBuf)) continue
    const x = enumRectBuf[0]
    const y = enumRectBuf[1]
    const w = enumRectBuf[2] - x
    const h = enumRectBuf[3] - y
    if (w > 40 && h > 24) out.push({ x, y, w, h })
  }
  return out
}

/** 启动空闲期预热 Win32 FFI 句柄，避免首次按快捷键时才解析 DLL 符号 */
export function warmWin32() {
  win32()
  winEnum32()
}

export const VK_LBUTTON = 0x01
export const VK_RBUTTON = 0x02
export const VK_SPACE = 0x20

/** 某个键此刻是否按着（全局状态，焦点在别的软件也能读到）；读不到按键状态时返回 null */
export function keyDown(vk: number): boolean | null {
  const u = win32()
  return u ? (u.GetAsyncKeyState(vk) & 0x8000) !== 0 : null
}

/** 鼠标按键此刻是否按着（同时兼容左右手互换鼠标主键设置；无法读取时返回 null） */
export function mouseButtonDown(): boolean | null {
  const l = keyDown(VK_LBUTTON)
  if (l === null) return null
  return l || Boolean(keyDown(VK_RBUTTON))
}

/** BrowserWindow.getNativeWindowHandle() → HWND（窗口句柄只用低 32 位） */
export function hwndOf(handle: Buffer): number {
  return handle.readUInt32LE(0)
}

/** 窗口当前是否带有 WS_EX_TOPMOST 样式 */
export function isTopmost(hwnd: number): boolean {
  const u = win32()
  return !!u && !!hwnd && (u.GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) !== 0
}

/** 系统层是否仍将窗口标记为可见（WS_VISIBLE） */
export function isWindowVisible(hwnd: number): boolean {
  const u = win32()
  return !!u && !!hwnd && u.IsWindowVisible(hwnd) !== 0
}

/** 当前前台窗口句柄；无法读取或无前台窗口时返回 0 */
export function foregroundWindow(): number {
  const u = win32()
  return u ? Number(u.GetForegroundWindow()) : 0
}

/**
 * 把窗口放到顶置栈最上方。reset=true 时先退回 NOTOPMOST 再置回 TOPMOST，
 * 绕开 Windows 全屏/Win+D/Win11 置顶降级后单次 HWND_TOPMOST 不生效的问题。
 */
export function ensureTopmost(hwnd: number, reset = false) {
  const u = win32()
  if (!u || !hwnd) return
  const flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW
  if (reset || !isTopmost(hwnd)) u.SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags)
  u.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags)
}

/**
 * 兜底隐藏 Win32 窗口：撤掉 HWND_TOPMOST（绝不带 SWP_SHOWWINDOW），
 * 若系统层仍判定可见则强制 SW_HIDE，避免残留全透明顶置窗口拦截鼠标点击。
 */
export function hideWindowNative(hwnd: number) {
  const u = win32()
  if (!u || !hwnd) return
  if (isTopmost(hwnd)) {
    u.SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_HIDEWINDOW)
  }
  if (u.IsWindowVisible(hwnd) !== 0) {
    u.ShowWindow(hwnd, SW_HIDE)
  }
}

/**
 * 遮罩显示后统一提层：先从最小化恢复，再重建顶置层级；主屏额外切到前台，
 * 并在前台锁/高权限窗口拦截焦点后再次确认顶置。
 */
export function promoteOverlay(hwnd: number, activate: boolean) {
  const u = win32()
  if (!u || !hwnd) return
  if (u.IsIconic(hwnd)) u.ShowWindow(hwnd, SW_RESTORE)
  ensureTopmost(hwnd, true)
  if (activate) {
    forceForeground(hwnd, true)
    ensureTopmost(hwnd, false)
  }
}

/**
 * 遮罩关闭时把前台焦点交还给遮罩打开前的外部窗口；
 * 若用户已切到其他外部应用，或原窗口已销毁/隐藏/最小化，则不抢焦点。
 */
export function restoreForeground(target: number, overlayHandles: number[]) {
  const u = win32()
  if (!u || !target || overlayHandles.includes(target)) return
  if (!u.IsWindow(target) || !u.IsWindowVisible(target) || u.IsIconic(target)) return
  const fg = Number(u.GetForegroundWindow())
  if (fg && !overlayHandles.includes(fg)) return
  forceForeground(target, false)
}

/** Once the overlays are click-through, activate the app beneath the pointer
 * so wheel delivery works even when Windows routes wheels to the focused app. */
export function focusWindowAt(x: number, y: number, overlayHandles: number[]) {
  const u = win32()
  if (!u) return
  const hit = u.WindowFromPoint((BigInt(y) << 32n) | BigInt(x >>> 0))
  const root = hit && Number(u.GetAncestor(hit, 2)) // GA_ROOT
  if (root && !overlayHandles.includes(root) && root !== Number(u.GetForegroundWindow())) forceForeground(root)
}

/**
 * 把窗口切到前台。用户刚在别的软件里点过时，这个进程没有收到最近的输入，
 * SetForegroundWindow 会被前台锁拦下；临时挂到前台线程的输入队列上就能切过来。
 */
export function forceForeground(hwnd: number, bringToTop = false) {
  const u = win32()
  if (!u || !hwnd) return
  const me = u.GetCurrentThreadId()
  const fg = u.GetForegroundWindow()
  const other = fg ? u.GetWindowThreadProcessId(fg, null) : 0
  const attached = other && other !== me ? u.AttachThreadInput(me, other, 1) : 0
  try {
    if (bringToTop) u.BringWindowToTop(hwnd)
    u.SetForegroundWindow(hwnd)
  } finally {
    if (attached) u.AttachThreadInput(me, other, 0)
  }
}
