// 实时区域动态翻译专用局部抓屏与防自拍窗口保护：
// - Windows：koffi 直调 GDI GetDC(0) + BitBlt(SRCCOPY) + GetDIBits 局部抓取（<0.8ms，零 33MB 整屏拷贝），
//   配合 SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE, Win10 2004+) 在 DWM 合成层无黑框剔除自身悬浮窗，
//   并为迷你控制胶囊窗注入 WS_EX_NOACTIVATE 防止点击抢夺底层全屏游戏/播放器焦点；
// - macOS：调用 liblavacapture.dylib 的 lava_mac_capture_region（ScreenCaptureKit sourceRect + self_pid 应用级排除，
//   规避 macOS 15/26 ScreenCaptureKit 忽略 NSWindow.sharingType 的问题）；旧版动态库自动回退单屏裁剪。
import { existsSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import { screen, type BrowserWindow, type Display } from 'electron'
import type { Rect } from '../shared/types'
import { captureAll, cropRgba } from './capture'
import { hwndOf } from './winapi'

const GWL_EXSTYLE = -20
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_NOACTIVATE = 0x08000000
const WDA_NONE = 0x00000000
const WDA_EXCLUDEFROMCAPTURE = 0x00000011
const SRCCOPY = 0x00cc0020
const DIB_RGB_COLORS = 0

interface WinLiveApi {
  GetDC: (hwnd: number) => unknown
  ReleaseDC: (hwnd: number, hdc: unknown) => number
  GetWindowLongW: (hwnd: number, index: number) => number
  SetWindowLongW: (hwnd: number, index: number, value: number) => number
  SetWindowDisplayAffinity: (hwnd: number, affinity: number) => number
  CreateCompatibleDC: (hdc: unknown) => unknown
  DeleteDC: (hdc: unknown) => number
  CreateCompatibleBitmap: (hdc: unknown, w: number, h: number) => unknown
  SelectObject: (hdc: unknown, obj: unknown) => unknown
  DeleteObject: (obj: unknown) => number
  BitBlt: (hdcDst: unknown, x: number, y: number, w: number, h: number, hdcSrc: unknown, sx: number, sy: number, rop: number) => number
  GetDIBits: (hdc: unknown, hbmp: unknown, start: number, lines: number, bits: Buffer, bmi: Buffer, usage: number) => number
}

let winApi: WinLiveApi | null | undefined

function getWinLiveApi(): WinLiveApi | null {
  if (process.platform !== 'win32') return null
  if (winApi !== undefined) return winApi
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { load } = require('koffi') as typeof import('koffi')
    const u32 = load('user32.dll')
    const g32 = load('gdi32.dll')
    winApi = {
      GetDC: u32.func('void * __stdcall GetDC(intptr_t hWnd)'),
      ReleaseDC: u32.func('int __stdcall ReleaseDC(intptr_t hWnd, void *hDC)'),
      GetWindowLongW: u32.func('int32_t __stdcall GetWindowLongW(intptr_t hWnd, int nIndex)'),
      SetWindowLongW: u32.func('int32_t __stdcall SetWindowLongW(intptr_t hWnd, int nIndex, int32_t dwNewLong)'),
      SetWindowDisplayAffinity: u32.func('int __stdcall SetWindowDisplayAffinity(intptr_t hWnd, uint32_t dwAffinity)'),
      CreateCompatibleDC: g32.func('void * __stdcall CreateCompatibleDC(void *hdc)'),
      DeleteDC: g32.func('int __stdcall DeleteDC(void *hdc)'),
      CreateCompatibleBitmap: g32.func('void * __stdcall CreateCompatibleBitmap(void *hdc, int cx, int cy)'),
      SelectObject: g32.func('void * __stdcall SelectObject(void *hdc, void *h)'),
      DeleteObject: g32.func('int __stdcall DeleteObject(void *ho)'),
      BitBlt: g32.func('int __stdcall BitBlt(void *hdc, int x, int y, int cx, int cy, void *hdcSrc, int x1, int y1, uint32_t rop)'),
      GetDIBits: g32.func('int __stdcall GetDIBits(void *hdc, void *hbm, uint32_t start, uint32_t cLines, _Out_ uint8_t *lpvBits, void *lpbmi, uint32_t usage)')
    }
  } catch (err) {
    console.error('win32 live capture api unavailable', err)
    winApi = null
  }
  return winApi
}

/** Windows 10 2004 (Build 19041) 及以上才支持无黑框的 WDA_EXCLUDEFROMCAPTURE */
export function supportsWindowsCaptureExclusion(): boolean {
  if (process.platform !== 'win32') return true
  const build = Number(release().split('.')[2] ?? 0)
  return Number.isFinite(build) && build >= 19041
}

/**
 * 为实时悬浮窗开启系统级防自拍保护与可选的「点击不激活（不抢游戏焦点）」扩展样式。
 */
export function configureLiveWindowNative(win: BrowserWindow, opts: { excludeCapture: boolean; noActivate?: boolean }): void {
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return
  if (process.platform === 'win32') {
    // 注意：Windows 上绝不能调 Electron 的 win.setContentProtection(true)，因为 Chromium 内部使用的是 WDA_MONITOR (0x01)，
    // 会在截屏中产生纯黑遮挡块；必须直接通过 Win32 SetWindowDisplayAffinity 设置 WDA_EXCLUDEFROMCAPTURE (0x11) 实现无黑框透明剔除。
    const canExclude = opts.excludeCapture && supportsWindowsCaptureExclusion()
    const api = getWinLiveApi()
    if (!api || typeof win.getNativeWindowHandle !== 'function') return
    const hwnd = hwndOf(win.getNativeWindowHandle())
    if (!hwnd) return
    api.SetWindowDisplayAffinity(hwnd, canExclude ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE)
    if (opts.noActivate) {
      const cur = api.GetWindowLongW(hwnd, GWL_EXSTYLE)
      const next = cur | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
      if (next !== cur) api.SetWindowLongW(hwnd, GWL_EXSTYLE, next)
    }
    return
  }
  if (process.platform === 'darwin') {
    win.setContentProtection?.(opts.excludeCapture)
  }
}

interface MacRegionDylib {
  endSession: (sessionId: number) => void
  captureRegion: {
    async: (
      displayId: number,
      sessionId: number,
      selfPid: number,
      rx: number,
      ry: number,
      rw: number,
      rh: number,
      tw: number,
      th: number,
      outRgba: Buffer,
      outCap: number,
      outWh: Int32Array,
      cb: (err: Error | null, rc: number) => void
    ) => void
  }
}

let macRegionLib: MacRegionDylib | null | undefined

function getMacRegionLib(): MacRegionDylib | null {
  if (process.platform !== 'darwin') return null
  if (macRegionLib !== undefined) return macRegionLib
  const candidates: string[] = []
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resPath === 'string' && resPath) {
    candidates.push(join(resPath, 'mac', 'liblavacapture.dylib'))
  }
  candidates.push(join(__dirname, '../../resources/mac/liblavacapture.dylib'))
  const file = candidates.find((c) => existsSync(c))
  if (!file) {
    macRegionLib = null
    return null
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { load } = require('koffi') as typeof import('koffi')
    const lib = load(file)
    macRegionLib = {
      endSession: lib.func('void lava_mac_end_session(uint32_t session_id)'),
      captureRegion: lib.func(
        'int32_t lava_mac_capture_region(uint32_t display_id, uint32_t session_id, int32_t self_pid, double rx, double ry, double rw, double rh, int32_t tw, int32_t th, _Out_ uint8_t *out_rgba, size_t out_cap, _Out_ int32_t *out_wh)'
      ) as MacRegionDylib['captureRegion']
    }
  } catch {
    // 若本地开发环境的 dylib 尚未重编出 lava_mac_capture_region 符号，平滑回退到 captureAll + cropRgba
    macRegionLib = null
  }
  return macRegionLib
}

export interface RegionCaptureResult {
  display: Display
  width: number
  height: number
  scale: number
  rgba: Uint8Array
}

function bgraToRgbaInPlace(buf: Buffer, byteLen: number): void {
  if (buf.byteOffset % 4 === 0 && byteLen % 4 === 0) {
    const n = byteLen >>> 2
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset, n)
    for (let i = 0; i < n; i++) {
      const v = u32[i]
      u32[i] = (((v & 0x00ff0000) >>> 16) | (v & 0x0000ff00) | ((v & 0x000000ff) << 16) | 0xff000000) >>> 0
    }
    return
  }
  for (let i = 0; i < byteLen; i += 4) {
    const b = buf[i]
    buf[i] = buf[i + 2]
    buf[i + 2] = b
    buf[i + 3] = 255
  }
}

function clampToDisplay(region: Rect, display: Display): Rect | null {
  const b = display.bounds
  const x0 = Math.max(b.x, Math.round(region.x))
  const y0 = Math.max(b.y, Math.round(region.y))
  const x1 = Math.min(b.x + b.width, Math.round(region.x + region.w))
  const y1 = Math.min(b.y + b.height, Math.round(region.y + region.h))
  if (x1 - x0 < 8 || y1 - y0 < 8) return null
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

let macLiveSessionSeq = 0x40000

export class LiveRegionCapturer {
  private hdcMem: unknown = null
  private hbmp: unknown = null
  private bmpW = 0
  private bmpH = 0
  private bmi = Buffer.alloc(44)
  /** 双缓冲交替复用，避免本帧采样比较时覆盖上一帧引用，同时实现常态轮询 0 内存分配 */
  private slots: [Buffer | null, Buffer | null] = [null, null]
  private slotIdx: 0 | 1 = 0
  private macSessionId = (macLiveSessionSeq = ((macLiveSessionSeq + 1) & 0x7fffffff) || 0x40001)

  /** 窗口新建或显隐结构变化时刷新 macOS SCShareableContent 会话缓存 */
  refreshSession(): void {
    const mac = getMacRegionLib()
    if (mac) {
      try {
        mac.endSession(this.macSessionId)
      } catch {
        /* 忽略 */
      }
    }
    this.macSessionId = (macLiveSessionSeq = ((macLiveSessionSeq + 1) & 0x7fffffff) || 0x40001)
  }

  private allocSlot(byteLen: number): Buffer {
    const idx = this.slotIdx
    this.slotIdx = idx === 0 ? 1 : 0
    let buf = this.slots[idx]
    if (!buf || buf.byteLength < byteLen) {
      buf = Buffer.allocUnsafe(byteLen)
      this.slots[idx] = buf
    }
    return buf
  }

  async capture(regionDip: Rect): Promise<RegionCaptureResult | null> {
    const displays = screen.getAllDisplays()
    if (!displays.length) return null
    const matched =
      screen.getDisplayMatching?.({
        x: Math.round(regionDip.x),
        y: Math.round(regionDip.y),
        width: Math.max(1, Math.round(regionDip.w)),
        height: Math.max(1, Math.round(regionDip.h))
      }) ?? displays[0]
    const clamped = clampToDisplay(regionDip, matched)
    if (!clamped) return null

    if (process.platform === 'win32') {
      const winRes = this.captureWinGdi(clamped, matched)
      if (winRes) return winRes
    } else if (process.platform === 'darwin') {
      const macRes = await this.captureMacNative(clamped, matched)
      if (macRes) return macRes
    } else if (process.platform === 'linux') {
      const linuxRes = await this.captureLinuxWindow(clamped, matched)
      if (linuxRes) return linuxRes
    }

    return this.captureFallback(clamped, matched)
  }

  private captureWinGdi(clampedDip: Rect, display: Display): RegionCaptureResult | null {
    const api = getWinLiveApi()
    if (!api) return null
    const dipBox = { x: clampedDip.x, y: clampedDip.y, width: clampedDip.w, height: clampedDip.h }
    const phys =
      typeof screen.dipToScreenRect === 'function'
        ? screen.dipToScreenRect(null, dipBox)
        : {
            x: Math.round(clampedDip.x * display.scaleFactor),
            y: Math.round(clampedDip.y * display.scaleFactor),
            width: Math.round(clampedDip.w * display.scaleFactor),
            height: Math.round(clampedDip.h * display.scaleFactor)
          }
    const w = Math.max(1, phys.width)
    const h = Math.max(1, phys.height)
    const hdcScreen = api.GetDC(0)
    if (!hdcScreen) return null
    try {
      if (!this.hdcMem) {
        this.hdcMem = api.CreateCompatibleDC(hdcScreen)
        if (!this.hdcMem) return null
      }
      if (!this.hbmp || this.bmpW !== w || this.bmpH !== h) {
        if (this.hbmp) {
          api.DeleteObject(this.hbmp)
          this.hbmp = null
        }
        this.hbmp = api.CreateCompatibleBitmap(hdcScreen, w, h)
        if (!this.hbmp) return null
        this.bmpW = w
        this.bmpH = h
      }

      const oldObj = api.SelectObject(this.hdcMem, this.hbmp)
      let ok = 0
      try {
        ok = api.BitBlt(this.hdcMem, 0, 0, w, h, hdcScreen, phys.x, phys.y, SRCCOPY)
      } finally {
        if (oldObj) api.SelectObject(this.hdcMem, oldObj)
      }
      if (!ok) return null

      const byteLen = w * h * 4
      const buf = this.allocSlot(byteLen)
      this.bmi.fill(0)
      this.bmi.writeUInt32LE(40, 0) // biSize
      this.bmi.writeInt32LE(w, 4) // biWidth
      this.bmi.writeInt32LE(-h, 8) // biHeight < 0: 顶向下行序
      this.bmi.writeUInt16LE(1, 12) // biPlanes
      this.bmi.writeUInt16LE(32, 14) // biBitCount = 32-bit BGRA
      this.bmi.writeUInt32LE(0, 16) // BI_RGB

      const linesRead = api.GetDIBits(this.hdcMem, this.hbmp, 0, h, buf, this.bmi, DIB_RGB_COLORS)
      if (linesRead <= 0) return null

      bgraToRgbaInPlace(buf, byteLen)
      return {
        display,
        width: w,
        height: h,
        scale: w / clampedDip.w,
        rgba: buf.subarray(0, byteLen)
      }
    } catch {
      return null
    } finally {
      api.ReleaseDC(0, hdcScreen)
    }
  }

  private async captureMacNative(clampedDip: Rect, display: Display): Promise<RegionCaptureResult | null> {
    const mac = getMacRegionLib()
    if (!mac) return null
    const sf = display.scaleFactor > 0 ? display.scaleFactor : 1
    const rx = clampedDip.x - display.bounds.x
    const ry = clampedDip.y - display.bounds.y
    const rw = clampedDip.w
    const rh = clampedDip.h
    let targetW = Math.max(1, Math.round(rw * sf))
    let targetH = Math.max(1, Math.round(rh * sf))
    let buf = this.allocSlot(targetW * targetH * 4)
    const wh = new Int32Array(2)

    const callAsync = (outBuf: Buffer, tw: number, th: number) =>
      new Promise<number>((resolve, reject) => {
        mac.captureRegion.async(
          display.id,
          this.macSessionId,
          process.pid,
          rx,
          ry,
          rw,
          rh,
          tw,
          th,
          outBuf,
          outBuf.byteLength,
          wh,
          (err, rc) => (err ? reject(err) : resolve(rc))
        )
      })

    let rc = await callAsync(buf, targetW, targetH)
    if (rc === -2 && wh[0] > 0 && wh[1] > 0) {
      targetW = wh[0]
      targetH = wh[1]
      buf = this.allocSlot(targetW * targetH * 4)
      rc = await callAsync(buf, targetW, targetH)
    }
    if (rc === -4) {
      const err = new Error('macOS screen capture permission denied') as Error & { code: string }
      err.code = 'MAC_TCC_DENIED'
      throw err
    }
    if (rc !== 0 || wh[0] <= 0 || wh[1] <= 0) return null
    const actualW = wh[0]
    const actualH = wh[1]
    const byteLen = actualW * actualH * 4
    return {
      display,
      width: actualW,
      height: actualH,
      scale: actualW / rw,
      rgba: buf.subarray(0, byteLen)
    }
  }

  private async captureLinuxWindow(clampedDip: Rect, display: Display): Promise<RegionCaptureResult | null> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Window } = require('node-screenshots') as typeof import('node-screenshots')
      const wins = Window.all().filter(
        (w) => w.pid() !== process.pid && !w.isMinimized() && w.width() >= 32 && w.height() >= 24
      )
      const hit = wins.find((w) => {
        const wx = w.x()
        const wy = w.y()
        return (
          clampedDip.x >= wx &&
          clampedDip.y >= wy &&
          clampedDip.x + clampedDip.w <= wx + w.width() &&
          clampedDip.y + clampedDip.h <= wy + w.height()
        )
      })
      if (!hit) return null
      const img = await hit.captureImage()
      const raw = await img.toRaw(true)
      const scale = img.width / Math.max(1, hit.width())
      const rx = Math.max(0, Math.round((clampedDip.x - hit.x()) * scale))
      const ry = Math.max(0, Math.round((clampedDip.y - hit.y()) * scale))
      const rw = Math.max(1, Math.min(img.width - rx, Math.round(clampedDip.w * scale)))
      const rh = Math.max(1, Math.min(img.height - ry, Math.round(clampedDip.h * scale)))
      return {
        display,
        width: rw,
        height: rh,
        scale,
        rgba: cropRgba(raw, img.width, { x: rx, y: ry, w: rw, h: rh })
      }
    } catch {
      return null
    }
  }

  private async captureFallback(clampedDip: Rect, display: Display): Promise<RegionCaptureResult | null> {
    const caps = await captureAll(undefined, true, { priorityDisplayId: display.id })
    const hit = caps.find((c) => c.display.id === display.id) ?? caps[0]
    if (!hit) return null
    const rx = Math.max(0, Math.round((clampedDip.x - hit.display.bounds.x) * hit.scale))
    const ry = Math.max(0, Math.round((clampedDip.y - hit.display.bounds.y) * hit.scale))
    const rw = Math.max(1, Math.min(hit.width - rx, Math.round(clampedDip.w * hit.scale)))
    const rh = Math.max(1, Math.min(hit.height - ry, Math.round(clampedDip.h * hit.scale)))
    const cropped = cropRgba(hit.rgba, hit.width, { x: rx, y: ry, w: rw, h: rh })
    return {
      display: hit.display,
      width: rw,
      height: rh,
      scale: hit.scale,
      rgba: cropped
    }
  }

  dispose(): void {
    const api = getWinLiveApi()
    if (api) {
      if (this.hbmp) {
        try {
          api.DeleteObject(this.hbmp)
        } catch {
          /* 忽略 */
        }
        this.hbmp = null
      }
      if (this.hdcMem) {
        try {
          api.DeleteDC(this.hdcMem)
        } catch {
          /* 忽略 */
        }
        this.hdcMem = null
      }
    }
    this.bmpW = 0
    this.bmpH = 0
    this.slots = [null, null]
    const mac = getMacRegionLib()
    if (mac) {
      try {
        mac.endSession(this.macSessionId)
      } catch {
        /* 忽略 */
      }
    }
  }
}
