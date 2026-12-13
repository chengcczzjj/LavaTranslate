// 屏幕截图（node-screenshots：Windows DXGI/GDI、macOS CoreGraphics）与窗口区域枚举
import { screen, type Display } from 'electron'
import type { Monitor as MonitorType, Window as WindowType } from 'node-screenshots'
import type { Rect } from '../shared/types'
import { windowOnCapture } from './capture-geometry'

let nsMod: typeof import('node-screenshots') | null = null
function getScreenshots() {
  return (nsMod ??= require('node-screenshots') as typeof import('node-screenshots'))
}

/** 启动空闲期预加载原生截图扩展（仅载入动态库，不枚举显示器或抓屏，不会触发系统录屏授权） */
export function preloadCapture(): void {
  try {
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

/** exclude：不参与窗口吸附的 Windows 句柄（按住空格穿透时，透明遮罩仍在最上面）。 */
export async function captureAll(exclude: Set<number> = new Set(), skipWindows = false): Promise<DisplayCapture[]> {
  const { Window } = getScreenshots()
  const displays = screen.getAllDisplays()
  const map = matchMonitors(displays)

  // 先并行发起底层异步抓屏，利用等待 GPU/系统截图的间隙枚举窗口，隐藏 Window.all() 的同步耗时
  const rawShots = displays.map((display) => {
    const mi = map.get(display.id)
    return mi ? { display, mi, shot: mi.m.captureImage() } : null
  })

  let wins: { x: number; y: number; w: number; h: number }[] = []
  if (!skipWindows) {
    try {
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

  const jobs = rawShots.map(async (entry): Promise<DisplayCapture | null> => {
    if (!entry) return null
    const { display, mi, shot } = entry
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
