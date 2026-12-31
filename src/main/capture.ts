// 屏幕截图（Windows：node-screenshots DXGI/GDI；macOS：ScreenCaptureKit 无光标原生动态库 + 单次窗口枚举）
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { screen, type Display } from 'electron'
import type { Monitor as MonitorType, Window as WindowType } from 'node-screenshots'
import type { Rect } from '../shared/types'
import { windowOnCapture } from './capture-geometry'

let nsMod: typeof import('node-screenshots') | null = null
function getScreenshots() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (nsMod ??= require('node-screenshots') as typeof import('node-screenshots'))
}

let winApiMod: typeof import('./winapi') | null = null
function getWinApi() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (winApiMod ??= require('./winapi') as typeof import('./winapi'))
}

interface MacNativeCapture {
  warm: {
    (): void
    async: (cb: (err: Error | null) => void) => void
  }
  endSession: (sessionId: number) => void
  listWindows: (selfPid: number, outRects: Int32Array, maxWindows: number) => number
  captureDisplay: {
    (
      displayId: number,
      sessionId: number,
      bx: number,
      by: number,
      bw: number,
      bh: number,
      tw: number,
      th: number,
      outRgba: Buffer,
      outCap: number,
      outWh: Int32Array
    ): number
    async: (
      displayId: number,
      sessionId: number,
      bx: number,
      by: number,
      bw: number,
      bh: number,
      tw: number,
      th: number,
      outRgba: Buffer,
      outCap: number,
      outWh: Int32Array,
      cb: (err: Error | null, rc: number) => void
    ) => void
  }
}

let macNative: MacNativeCapture | null | undefined
let macSessionSeq = 0

function resolveMacCaptureDylib(): string | null {
  const candidates: string[] = []
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resPath === 'string' && resPath) {
    candidates.push(join(resPath, 'mac', 'liblavacapture.dylib'))
  }
  candidates.push(join(__dirname, '../../resources/mac/liblavacapture.dylib'))
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return null
}

function getMacCapture(): MacNativeCapture | null {
  if (process.platform !== 'darwin') return null
  if (macNative !== undefined) return macNative
  const dylib = resolveMacCaptureDylib()
  if (!dylib) {
    macNative = null
    return null
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { load } = require('koffi') as typeof import('koffi')
    const lib = load(dylib)
    macNative = {
      warm: lib.func('void lava_mac_warm()') as MacNativeCapture['warm'],
      endSession: lib.func('void lava_mac_end_session(uint32_t session_id)'),
      listWindows: lib.func('int32_t lava_mac_list_windows(int32_t self_pid, _Out_ int32_t *out_rects, int32_t max_windows)'),
      captureDisplay: lib.func(
        'int32_t lava_mac_capture_display(uint32_t display_id, uint32_t session_id, double bx, double by, double bw, double bh, int32_t tw, int32_t th, _Out_ uint8_t *out_rgba, size_t out_cap, _Out_ int32_t *out_wh)'
      ) as MacNativeCapture['captureDisplay']
    }
  } catch {
    macNative = null
  }
  return macNative
}

function captureMacDisplayAsync(
  mac: MacNativeCapture,
  displayId: number,
  sessionId: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  tw: number,
  th: number,
  outRgba: Buffer,
  outWh: Int32Array
): Promise<number> {
  return new Promise((resolve, reject) => {
    mac.captureDisplay.async(displayId, sessionId, bx, by, bw, bh, tw, th, outRgba, outRgba.byteLength, outWh, (err, rc) => {
      if (err) reject(err)
      else resolve(rc)
    })
  })
}

/** 启动空闲期预加载原生截图扩展；canWarmScreen 为真（已获 macOS 录屏权限）时顺带后台预热 replayd XPC 连接 */
export function preloadCapture(canWarmScreen = false): void {
  try {
    if (process.platform === 'darwin') {
      const mac = getMacCapture()
      if (mac) {
        if (canWarmScreen) mac.warm.async(() => {})
        return
      }
    }
    getScreenshots()
  } catch {
    /* 留待实际截图时按常规流程报错 */
  }
}

export interface DisplayCapture {
  display: Display
  width: number
  height: number
  scale: number
  rgba: Buffer
  /** 该显示器上可见窗口的区域（物理像素，相对显示器左上角，按 z 序从上到下） */
  windows: Rect[]
}

export interface CaptureAllOptions {
  /** 多显示器时优先抓取并回调该显示器（通常为当前鼠标所在屏幕） */
  priorityDisplayId?: number
  /** 每抓完一块屏幕即刻回调，供 macOS 多屏在首块屏完成瞬间立即亮屏交互 */
  onDisplay?: (cap: DisplayCapture) => void
  /** 多屏串行抓屏间隙检查当前会话是否已取消，避免已关闭的会话继续排队抓剩余屏幕 */
  shouldAbort?: () => boolean
}

interface MonitorInfo {
  m: MonitorType
  id: number
  x: number
  y: number
  w: number
  h: number
}

/** 将截图显示器与 Electron 显示器对应：Windows 物理像素，macOS 点坐标 / CGDisplayID。 */
function matchMonitors(displays: Display[]): Map<number, MonitorInfo> {
  const { Monitor } = getScreenshots()
  const mac = process.platform === 'darwin'
  const monitors: MonitorInfo[] = Monitor.all().map((m) => ({
    m,
    id: mac ? m.id() : 0,
    x: m.x(),
    y: m.y(),
    w: m.width(),
    h: m.height()
  }))
  const result = new Map<number, MonitorInfo>()
  const used = new Set<MonitorInfo>()
  for (const d of displays) {
    let best: MonitorInfo | null = null
    if (mac) {
      best = monitors.find((mi) => !used.has(mi) && mi.id === d.id) ?? null
    }
    if (!best) {
      const pw = Math.round(d.bounds.width * (mac ? 1 : d.scaleFactor))
      const ph = Math.round(d.bounds.height * (mac ? 1 : d.scaleFactor))
      // dipToScreenRect 只在 Windows 提供；Mac 上两边都使用 CoreGraphics 点坐标。
      const phys = process.platform === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds
      let bestScore = Infinity
      for (const mi of monitors) {
        if (used.has(mi)) continue
        const sizeDiff = Math.abs(mi.w - pw) + Math.abs(mi.h - ph)
        const posDiff = Math.abs(mi.x - phys.x) + Math.abs(mi.y - phys.y)
        const score = sizeDiff * 10 + posDiff
        if (score < bestScore) {
          bestScore = score
          best = mi
        }
      }
    }
    if (best) {
      used.add(best)
      result.set(d.id, best)
    }
  }
  return result
}

async function captureAllMacNative(
  mac: MacNativeCapture,
  displays: Display[],
  skipWindows: boolean,
  opts?: CaptureAllOptions
): Promise<DisplayCapture[] | null> {
  if (!displays.length) throw new Error('No displays available for screen capture')
  let wins: Rect[] = []
  if (!skipWindows) {
    try {
      const maxWins = 384
      const rectBuf = new Int32Array(maxWins * 4)
      const count = mac.listWindows(process.pid, rectBuf, maxWins)
      for (let i = 0; i < count; i++) {
        const o = i * 4
        wins.push({ x: rectBuf[o], y: rectBuf[o + 1], w: rectBuf[o + 2], h: rectBuf[o + 3] })
      }
    } catch {
      wins = []
    }
  }

  // macOS ScreenCaptureKit (replayd) 在并发请求多块屏幕时会内部串行并产生显著排队惩罚；
  // 按「鼠标所在屏幕优先」顺序逐块抓取，首块屏幕抓完立刻交由上层亮屏交互。
  const ordered = [...displays]
  if (opts?.priorityDisplayId !== undefined) {
    const idx = ordered.findIndex((d) => d.id === opts.priorityDisplayId)
    if (idx > 0) {
      const [hit] = ordered.splice(idx, 1)
      ordered.unshift(hit)
    }
  }

  const sessionId = (macSessionSeq = (macSessionSeq + 1) >>> 0 || 1)
  const byId = new Map<number, DisplayCapture>()
  try {
    for (const display of ordered) {
      if (opts?.shouldAbort?.()) break
      const b = display.bounds
      if (b.width <= 0 || b.height <= 0) continue
      const sf = display.scaleFactor > 0 ? display.scaleFactor : 1
      let targetW = Math.max(1, Math.round(b.width * sf))
      let targetH = Math.max(1, Math.round(b.height * sf))
      let rgba = Buffer.allocUnsafe(targetW * targetH * 4)
      const wh = new Int32Array(2)
      let rc = await captureMacDisplayAsync(mac, display.id, sessionId, b.x, b.y, b.width, b.height, targetW, targetH, rgba, wh)
      if (rc === -2 && wh[0] > 0 && wh[1] > 0) {
        targetW = wh[0]
        targetH = wh[1]
        rgba = Buffer.allocUnsafe(targetW * targetH * 4)
        rc = await captureMacDisplayAsync(mac, display.id, sessionId, b.x, b.y, b.width, b.height, targetW, targetH, rgba, wh)
      }
      if (rc === -4) {
        const err = new Error('macOS screen capture permission denied') as Error & { code: string }
        err.code = 'MAC_TCC_DENIED'
        throw err
      }
      if (rc !== 0 || wh[0] <= 0 || wh[1] <= 0) {
        if (byId.size === 0) return null
        continue
      }
      const actualW = wh[0]
      const actualH = wh[1]
      const byteLen = actualW * actualH * 4
      const finalRgba = byteLen === rgba.byteLength ? rgba : rgba.subarray(0, byteLen)
      const monRect: Rect = { x: b.x, y: b.y, w: b.width, h: b.height }
      const imgSize = { width: actualW, height: actualH }
      const windows: Rect[] = []
      for (const w of wins) {
        const rect = windowOnCapture(w, monRect, imgSize)
        if (rect) windows.push(rect)
      }
      const cap: DisplayCapture = {
        display,
        width: actualW,
        height: actualH,
        scale: actualW / b.width,
        rgba: finalRgba,
        windows
      }
      byId.set(display.id, cap)
      if (!opts?.shouldAbort?.()) opts?.onDisplay?.(cap)
    }
  } finally {
    try {
      mac.endSession(sessionId)
    } catch {
      /* 忽略清理异常 */
    }
  }

  if (opts?.shouldAbort?.() && byId.size === 0) return []
  const captures = displays.map((d) => byId.get(d.id)).filter((c): c is DisplayCapture => !!c)
  return captures.length ? captures : null
}

/** exclude：不参与窗口吸附的 Windows 句柄（按住空格穿透时，透明遮罩仍在最上面）。 */
export async function captureAll(
  exclude: Set<number> = new Set(),
  skipWindows = false,
  opts?: CaptureAllOptions
): Promise<DisplayCapture[]> {
  const displays = screen.getAllDisplays()
  if (process.platform === 'darwin') {
    const mac = getMacCapture()
    if (mac) {
      const nativeCaps = await captureAllMacNative(mac, displays, skipWindows, opts)
      if (nativeCaps !== null) return nativeCaps
    }
  }

  const map = matchMonitors(displays)
  const ordered =
    opts?.priorityDisplayId !== undefined && displays.length > 1
      ? [
          ...displays.filter((d) => d.id === opts.priorityDisplayId),
          ...displays.filter((d) => d.id !== opts.priorityDisplayId)
        ]
      : displays

  // 先并行发起底层异步抓屏（优先入队鼠标所在屏幕），利用等待 GPU/系统截图的间隙枚举窗口
  const shotById = new Map<number, { display: Display; mi: MonitorInfo; shot: ReturnType<MonitorType['captureImage']> }>()
  for (const display of ordered) {
    const mi = map.get(display.id)
    if (mi) shotById.set(display.id, { display, mi, shot: mi.m.captureImage() })
  }

  let wins: { x: number; y: number; w: number; h: number }[] = []
  if (!skipWindows) {
    const fastWins = process.platform === 'win32' ? getWinApi().listWindowsWin32(exclude) : null
    if (fastWins !== null) {
      wins = fastWins
    } else {
      try {
        const { Window } = getScreenshots()
        wins = (Window.all() as WindowType[])
          .filter((w) => !w.isMinimized() && w.width() > 40 && w.height() > 24 && !exclude.has(w.id()))
          // Mac 的 nativeWindowHandle 是 NSView 指针，不能当作 CGWindowID。
          .filter((w) => process.platform !== 'darwin' || w.pid() !== process.pid)
          .map((w) => ({ z: w.z(), x: w.x(), y: w.y(), w: w.width(), h: w.height() }))
          .sort((a, b) => b.z - a.z)
      } catch {
        wins = []
      }
    }
  }

  const jobs = displays.map(async (display): Promise<DisplayCapture | null> => {
    const entry = shotById.get(display.id)
    if (!entry) return null
    const { mi, shot } = entry
    const img = await shot
    const rgba = await img.toRaw(true)
    const windows: Rect[] = []
    for (const w of wins) {
      const rect = windowOnCapture(w, mi, img)
      if (rect) windows.push(rect)
    }
    return { display, width: img.width, height: img.height, scale: img.width / display.bounds.width, rgba, windows }
  })
  const captures = (await Promise.all(jobs)).filter((c): c is DisplayCapture => !!c)
  if (!captures.length) throw new Error('No displays available for screen capture')
  for (const cap of captures) {
    if (!opts?.shouldAbort?.()) opts?.onDisplay?.(cap)
  }
  return captures
}

/** 从 RGBA 整屏截图中裁出一块 */
export function cropRgba(src: Buffer | Uint8Array, srcW: number, r: Rect): Uint8Array {
  const x = Math.round(r.x)
  const y = Math.round(r.y)
  const w = Math.round(r.w)
  const h = Math.round(r.h)
  const out = new Uint8Array(w * h * 4)
  for (let row = 0; row < h; row++) {
    const s = ((y + row) * srcW + x) * 4
    out.set(src.subarray(s, s + w * 4), row * w * 4)
  }
  return out
}

/** 比对两帧同尺寸整屏 RGBA 截图在物理像素区域 r 内是否一致（容忍闪烁光标等零星像素差异） */
export function sameRegionRgba(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  r: Rect,
  limit = 40
): boolean {
  if (width <= 0 || height <= 0) return false
  if (a.length !== width * height * 4 || b.length !== a.length) return false
  const x0 = Math.max(0, Math.min(width - 1, Math.round(r.x)))
  const y0 = Math.max(0, Math.min(height - 1, Math.round(r.y)))
  const x1 = Math.max(x0 + 1, Math.min(width, Math.round(r.x + r.w)))
  const y1 = Math.max(y0 + 1, Math.min(height, Math.round(r.y + r.h)))
  let diff = 0
  for (let y = y0; y < y1; y++) {
    let i = (y * width + x0) * 4
    const end = (y * width + x1) * 4
    for (; i < end; i += 4) {
      if (
        Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 48 &&
        ++diff > limit
      ) {
        return false
      }
    }
  }
  return true
}

/** RGBA → BGRA（Electron nativeImage 需要 BGRA；32 位字交换加速 3~4 倍） */
export function rgbaToBgra(src: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(src.length)
  if (src.byteOffset % 4 === 0 && out.byteOffset % 4 === 0 && src.byteLength % 4 === 0) {
    const n = src.byteLength >>> 2
    const s32 = new Uint32Array(src.buffer, src.byteOffset, n)
    const d32 = new Uint32Array(out.buffer, out.byteOffset, n)
    for (let i = 0; i < n; i++) {
      const v = s32[i]
      d32[i] = (((v & 0x00ff0000) >>> 16) | (v & 0x0000ff00) | ((v & 0x000000ff) << 16) | 0xff000000) >>> 0
    }
    return out
  }
  for (let i = 0; i < src.length; i += 4) {
    out[i] = src[i + 2]
    out[i + 1] = src[i + 1]
    out[i + 2] = src[i]
    out[i + 3] = 255
  }
  return out
}
