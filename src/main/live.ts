// 主进程实时区域动态翻译会话管理：
// - 双窗分离架构：
//   1. LiveViewWin（渲染监控选区框、原位 TranslationLayer 覆盖层、或分离式流式双语字幕条）：
//      🔒 锁定态下 100% OS 级鼠标穿透（setIgnoreMouseEvents(true)），零轮询开销、不挡底层游戏/视频任何点击；
//      🔓 解锁态下解除穿透，支持主进程 60fps 流畅拖拽/八方向缩放选区及独立拖拽/拉宽字幕条。
//   2. LivePillWin（紧贴边角的迷你小锁控制胶囊窗）：
//      采用 WS_EX_NOACTIVATE (Win) / panel (Mac) 不抢焦点窗口，点击解锁、切换原位/悬浮、暂停或关闭均不打断全屏游戏焦点；
// - 两个窗口均开启 OS 级防自拍排除（WDA_EXCLUDEFROMCAPTURE / ScreenCaptureKit 进程级排除），绝不套娃重译。
import { BrowserWindow, screen, type Display } from 'electron'
import {
  LANGUAGES,
  type BlockColors,
  type LiveConfigPatch,
  type LiveDisplayMode,
  type LivePillLayoutMsg,
  type LivePointerBeginMsg,
  type LiveRenderUpdate,
  type LiveResizeEdge,
  type LiveSessionState,
  type LiveStartPayload,
  type OcrLine,
  type Phase,
  type Rect,
  type Settings,
  type TranslatedBlock
} from '../shared/types'
import { LiveSubtitleStabilizer, type PreparedBlockItem } from '../core/live-stabilizer'
import { TranslateError, type Engine } from '../core/translator'
import { configureLiveWindowNative, LiveRegionCapturer } from './live-capture'
import { matchesTargetLanguage } from './ocr-language'
import type { OcrClient } from './ocr-client'
import { ensureTopmost, hideWindowNative, hwndOf, mouseButtonDown } from './winapi'
import { configureMacOverlay, isMac, macMouseButtonDown, reportScreenCaptureDenied } from './macos'

function osMouseDown(): boolean | null {
  if (process.platform === 'win32') return typeof mouseButtonDown === 'function' ? mouseButtonDown() : null
  if (isMac) return typeof macMouseButtonDown === 'function' ? macMouseButtonDown() : null
  return null
}

function rectsOverlap(a: Rect, b: Rect, pad = 0): boolean {
  return a.x - pad < b.x + b.w && a.x + a.w + pad > b.x && a.y - pad < b.y + b.h && a.y + a.h + pad > b.y
}

const TICK_NORMAL_MS = 165
const TICK_FAST_MS = 95
const VIEW_PAD = 20
const MIN_REGION_W = 48
const MIN_REGION_H = 24
const MIN_SUB_W = 220
const MIN_SUB_H = 52
const DEFAULT_SUB_H = 88
const DEFAULT_LOCKED_PILL_W = 92
const DEFAULT_LOCKED_PILL_H = 32
const DEFAULT_UNLOCKED_PILL_W = 420
const DEFAULT_UNLOCKED_PILL_H = 40

export interface LiveControllerDeps {
  preload: string
  appIcon: string
  isAutotest: boolean
  loadPage: (win: BrowserWindow, page: 'live', query?: Record<string, string>) => void
  getSettings: () => Settings
  getEngine: () => Engine | null
  engineDetail: () => string
  ensureFreshToken: () => Promise<string | null>
  chatgptAuthProblem: (err: unknown) => Promise<string | null>
  errorText: (err: unknown) => string
  t: (id: any, vars?: Record<string, string | number>) => string
  ocr: OcrClient
  setLocalPinned: (on: boolean) => void
  isOverlayActive: () => boolean
  hideOverlays: () => Promise<void>
  onActiveChanged: () => void
  scheduleSaveModelCaps: () => void
  logError: (ctx: string, err: unknown) => void
}

function unionRect(a: Rect, b: Rect): Rect {
  const x0 = Math.min(a.x, b.x)
  const y0 = Math.min(a.y, b.y)
  const x1 = Math.max(a.x + a.w, b.x + b.w)
  const y1 = Math.max(a.y + a.h, b.y + b.h)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function padRect(r: Rect, pad: number): Rect {
  return {
    x: Math.round(r.x - pad),
    y: Math.round(r.y - pad),
    w: Math.round(r.w + pad * 2),
    h: Math.round(r.h + pad * 2)
  }
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
}

function clamp(v: number, lo: number, hi: number): number {
  if (hi < lo) return lo
  return Math.max(lo, Math.min(hi, v))
}

function displayWorkArea(d: Display): Rect {
  const wa = d.workArea ?? d.bounds
  return { x: wa.x, y: wa.y, w: wa.width, h: wa.height }
}

function defaultSubtitleRect(region: Rect, workArea: Rect): Rect {
  const w = Math.round(clamp(region.w, 300, Math.min(880, workArea.w - 24)))
  const h = DEFAULT_SUB_H
  const x = Math.round(clamp(region.x + (region.w - w) / 2, workArea.x + 12, workArea.x + workArea.w - w - 12))
  const gap = 10
  let y = Math.round(region.y + region.h + gap)
  if (y + h > workArea.y + workArea.h - 8) {
    y = Math.round(region.y - h - gap)
    if (y < workArea.y + 8) {
      y = Math.round(workArea.y + workArea.h - h - 12)
    }
  }
  return { x, y, w, h }
}

const isMacTccDenied = (err: unknown) =>
  isMac && typeof err === 'object' && err !== null && (err as { code?: string }).code === 'MAC_TCC_DENIED'

let blockRunSeq = 0

export class LiveTranslationController {
  private viewWin: BrowserWindow | null = null
  private viewLoaded = false
  private viewReady: Promise<void> = Promise.resolve()
  private markViewReady: () => void = () => {}

  private pillWin: BrowserWindow | null = null
  private pillLoaded = false
  private pillReady: Promise<void> = Promise.resolve()
  private markPillReady: () => void = () => {}

  private active = false
  private sessionId = 0
  private renderSeq = 0
  private locked = true
  private paused = false
  private mode: LiveDisplayMode = 'detached'
  private targetLang = 'zh-Hans'
  private bilingual = false
  private fontSize = 20
  private slowTyping = false

  private region: Rect = { x: 100, y: 100, w: 480, h: 120 }
  private overlayHeight = 0
  private subtitle: Rect = { x: 100, y: 230, w: 480, h: DEFAULT_SUB_H }
  private subtitleCustomPos = false
  private viewBounds: Rect = { x: 80, y: 80, w: 520, h: 260 }

  private pillSize = { w: DEFAULT_LOCKED_PILL_W, h: DEFAULT_LOCKED_PILL_H }
  private pillHovered = false
  private dragging = false

  private phase: Phase = 'idle'
  private error: string | null = null

  private capturer: LiveRegionCapturer | null = null
  private stabilizer = new LiveSubtitleStabilizer()

  private loopTimer: NodeJS.Timeout | null = null
  private loopRunning = false
  private ocrCtl: AbortController | null = null
  private transCtl: AbortController | null = null
  private dragTimer: NodeJS.Timeout | null = null
  private hoverWatchTimer: NodeJS.Timeout | null = null

  /** 缓存最近一次有效帧与译文，供切换「原位 ⇄ 悬浮」或切换目标语言时零等待即时重绘 */
  private lastSnapshot: {
    scale: number
    pixels?: Uint8Array
    pixelWidth?: number
    pixelHeight?: number
    lines: OcrLine[]
    blocks: TranslatedBlock[]
    presetColors?: Record<number, BlockColors>
    sourceText: string
    translatedText: string
    streaming: boolean
  } | null = null

  constructor(private readonly deps: LiveControllerDeps) {}

  isActive(): boolean {
    return this.active
  }

  isLocked(): boolean {
    return this.locked
  }

  async start(payload: LiveStartPayload): Promise<void> {
    const displays = screen.getAllDisplays()
    const display = displays.find((d) => d.id === payload.displayId) ?? screen.getPrimaryDisplay()
    if (!display) return

    // 先收起全屏黑屏截图遮罩，让桌面瞬间恢复原生通透交互
    await this.deps.hideOverlays()

    const sid = ++this.sessionId
    this.stopTimersAndRequests()
    this.capturer?.dispose()
    const saved = this.deps.getSettings()
    this.mode = saved.liveMode === 'overlay' ? 'overlay' : 'detached'
    this.bilingual = Boolean(saved.liveBilingual)
    this.fontSize = typeof saved.liveFontSize === 'number' && Number.isFinite(saved.liveFontSize)
      ? Math.round(clamp(saved.liveFontSize, 14, 34))
      : 20
    this.slowTyping = Boolean(saved.liveSlowTyping)

    this.capturer = new LiveRegionCapturer()
    this.stabilizer = new LiveSubtitleStabilizer()
    this.stabilizer.slowTyping = this.slowTyping

    const wa = displayWorkArea(display)
    const rx = Math.round(display.bounds.x + payload.rect.x)
    const ry = Math.round(display.bounds.y + payload.rect.y)
    const rw = Math.max(MIN_REGION_W, Math.round(payload.rect.w))
    const rh = Math.max(MIN_REGION_H, Math.round(payload.rect.h))
    this.region = { x: rx, y: ry, w: rw, h: rh }
    this.overlayHeight = 0
    this.subtitle = defaultSubtitleRect(this.region, wa)
    this.subtitleCustomPos = false
    this.pillHovered = false
    this.dragging = false

    this.targetLang = payload.targetLang || saved.targetLang || 'zh-Hans'
    this.locked = true
    this.paused = false
    this.phase = 'idle'
    this.error = null
    this.active = true
    this.pillSize = { w: DEFAULT_LOCKED_PILL_W, h: DEFAULT_LOCKED_PILL_H }

    // 开启本地 OCR 与本地离线模型的实时常驻保活
    this.deps.ocr.setPinned(true)
    this.deps.setLocalPinned(true)
    this.deps.getEngine()?.warm?.()
    void this.deps.ensureFreshToken()
    this.deps.onActiveChanged()

    this.recomputeViewBounds()
    const view = this.ensureViewWindow()
    const pill = this.ensurePillWindow()

    await Promise.all([this.viewReady, this.pillReady])
    if (!this.active || sid !== this.sessionId) return

    this.syncWindowsGeometry(true)
    this.showLiveWindows(view, pill)
    // 新窗口上屏后刷新一次 macOS SCShareableContent 会话缓存，确保自身窗口在过滤列表内
    this.capturer?.refreshSession()

    // 若从截图框选阶段已识别出文字或译文，首帧 0ms 直接继承上屏，省去重复请求
    const initLines = payload.initialLines ?? []
    const initBlocks = (payload.initialBlocks ?? []).filter((b) => b.translation || b.source)
    const initScale = payload.initialScale && payload.initialScale > 0 ? payload.initialScale : display.scaleFactor || 1
    if (initLines.length && initBlocks.length) {
      this.stabilizer.seedInitial(this.targetLang, initLines, initBlocks)
      const translatable = initBlocks.filter((b) => !b.keep)
      const srcText = (translatable.length ? translatable : initBlocks).map((b) => b.source).join('\n')
      const dstText = (translatable.length ? translatable : initBlocks).map((b) => (b.keep ? b.source : b.translation)).join('\n')
      this.phase = 'done'
      this.lastSnapshot = {
        scale: initScale,
        lines: initLines,
        blocks: initBlocks,
        presetColors: payload.initialColors,
        sourceText: srcText,
        translatedText: dstText,
        streaming: false
      }
      this.broadcastState()
      this.pushRenderUpdate(this.lastSnapshot)
      this.scheduleTick(TICK_NORMAL_MS)
    } else {
      this.lastSnapshot = null
      this.broadcastState()
      this.scheduleTick(40)
    }
  }

  stop(): void {
    if (!this.active && !this.viewWin && !this.pillWin) return
    this.active = false
    this.overlayHeight = 0
    this.pillHovered = false
    this.dragging = false
    this.sessionId++
    this.stopTimersAndRequests()
    this.deps.ocr.setPinned(false)
    this.deps.setLocalPinned(false)
    this.capturer?.dispose()
    this.capturer = null
    this.lastSnapshot = null
    this.hideLiveWindow(this.viewWin)
    this.hideLiveWindow(this.pillWin)
    if (this.viewWin && !this.viewWin.isDestroyed()) this.viewWin.webContents.send('live:reset')
    if (this.pillWin && !this.pillWin.isDestroyed()) this.pillWin.webContents.send('live:reset')
    this.deps.onActiveChanged()
  }

  destroy(): void {
    this.stop()
    if (this.viewWin && !this.viewWin.isDestroyed()) this.viewWin.destroy()
    if (this.pillWin && !this.pillWin.isDestroyed()) this.pillWin.destroy()
    this.viewWin = null
    this.pillWin = null
  }

  toggleLock(next?: boolean): void {
    if (!this.active) return
    this.applyPatch({ locked: next ?? !this.locked })
  }

  applyPatch(patch: LiveConfigPatch): void {
    if (!this.active) return
    let needRetranslate = false
    let lockChanged = false
    let modeChanged = false

    if (typeof patch.locked === 'boolean' && patch.locked !== this.locked) {
      this.locked = patch.locked
      lockChanged = true
      this.stopPointerDrag()
      this.pillSize = this.locked
        ? { w: DEFAULT_LOCKED_PILL_W, h: DEFAULT_LOCKED_PILL_H }
        : { w: DEFAULT_UNLOCKED_PILL_W, h: DEFAULT_UNLOCKED_PILL_H }
    }

    if (typeof patch.paused === 'boolean' && patch.paused !== this.paused) {
      this.paused = patch.paused
      if (this.paused) {
        this.abortInFlight()
        if (this.phase === 'ocr' || this.phase === 'translating') this.phase = 'idle'
      }
    }

    if (patch.mode && patch.mode !== this.mode) {
      this.mode = patch.mode
      this.overlayHeight = 0
      modeChanged = true
    }

    if (typeof patch.bilingual === 'boolean') {
      this.bilingual = patch.bilingual
    }

    if (typeof patch.fontSize === 'number' && Number.isFinite(patch.fontSize)) {
      this.fontSize = Math.round(clamp(patch.fontSize, 14, 34))
    }

    if (typeof patch.slowTyping === 'boolean') {
      this.slowTyping = patch.slowTyping
      this.stabilizer.slowTyping = patch.slowTyping
    }

    if (patch.targetLang && patch.targetLang !== this.targetLang) {
      this.targetLang = patch.targetLang
      this.abortInFlight()
      this.stabilizer.resetFrameState(true)
      needRetranslate = true
    }

    if (lockChanged || modeChanged) {
      this.recomputeViewBounds()
      this.syncWindowsGeometry(true)
      this.applyMousePassState()
    } else {
      this.syncPillBounds()
    }

    this.broadcastState()

    if (modeChanged && this.lastSnapshot) {
      // 切换原位覆盖 ⇄ 分离字幕条时，若已有译文直接复用重绘；若切到原位覆盖但之前没存像素颜色，立即补采一帧
      this.pushRenderUpdate(this.lastSnapshot)
      if (this.mode === 'overlay' && !this.lastSnapshot.pixels && !this.lastSnapshot.presetColors) {
        this.stabilizer.resetFrameState(true)
        needRetranslate = true
      }
    }

    if (needRetranslate || (lockChanged && this.locked && !this.paused)) {
      if (lockChanged && this.locked) {
        this.stabilizer.resetFrameState(false)
      }
      this.scheduleTick(30)
    } else if (!this.paused && this.locked) {
      this.scheduleTick(TICK_NORMAL_MS)
    }
  }

  onPillLayout(msg: LivePillLayoutMsg): void {
    if (!this.active) return
    const w = Math.max(64, Math.min(1200, Math.ceil(msg.width)))
    const h = Math.max(26, Math.min(480, Math.ceil(msg.height)))
    if (w === this.pillSize.w && h === this.pillSize.h) return
    this.pillSize = { w, h }
    this.syncPillBounds()
  }

  onPillHover(hovered: boolean): void {
    if (!this.active) return
    const next = Boolean(hovered)
    if (!next) this.stopHoverWatch()
    else this.startHoverWatch()
    if (this.pillHovered === next) return
    this.pillHovered = next
    this.broadcastState()
  }

  private startHoverWatch(): void {
    this.stopHoverWatch()
    const enterPt = screen.getCursorScreenPoint()
    this.hoverWatchTimer = setInterval(() => {
      if (!this.active || !this.pillHovered) {
        this.stopHoverWatch()
        return
      }
      if (this.dragTimer !== null) return
      if (!this.pillWin || this.pillWin.isDestroyed() || !this.pillWin.isVisible()) {
        this.pillHovered = false
        this.stopHoverWatch()
        this.broadcastState()
        return
      }
      const cur = screen.getCursorScreenPoint()
      if (cur.x === enterPt.x && cur.y === enterPt.y) return
      const b = this.pillWin.getBounds()
      const pad = 10
      const inside = cur.x >= b.x - pad && cur.x <= b.x + b.width + pad && cur.y >= b.y - pad && cur.y <= b.y + b.height + pad
      if (!inside) {
        this.pillHovered = false
        this.stopHoverWatch()
        this.broadcastState()
      }
    }, 180)
    this.hoverWatchTimer.unref?.()
  }

  private stopHoverWatch(): void {
    if (this.hoverWatchTimer) {
      clearInterval(this.hoverWatchTimer)
      this.hoverWatchTimer = null
    }
  }

  onSubtitleHeight(height: number): void {
    if (!this.active || !Number.isFinite(height)) return
    if (this.mode === 'overlay') {
      const disp = this.matchingRegionDisplay()
      const maxH = Math.max(this.region.h, disp.bounds.height - 12)
      const h = Math.round(clamp(height, this.region.h, maxH))
      const curEffective = Math.max(this.region.h, this.overlayHeight)
      if (Math.abs(h - curEffective) < 2) return
      this.overlayHeight = h
      this.recomputeViewBounds()
      this.syncWindowsGeometry(false)
      this.broadcastState()
      return
    }
    const h = Math.round(clamp(height, MIN_SUB_H, 320))
    if (Math.abs(h - this.subtitle.h) < 2) return
    this.subtitle = { ...this.subtitle, h }
    if (this.mode === 'detached') {
      this.recomputeViewBounds()
      this.syncWindowsGeometry(false)
      this.broadcastState()
    }
  }

  beginPointer(msg: LivePointerBeginMsg): void {
    this.stopPointerDrag()
    if (!this.active) return
    // 锁定态下允许按住迷你小锁胶囊直接整体拖拽移动翻译选区；选区内部保持 100% 穿透不拦截底层点击
    if (this.locked && msg.target !== 'pill') return

    const startCursor = screen.getCursorScreenPoint()
    const startRegion = { ...this.region }
    const startSub = { ...this.subtitle }
    const startedAt = Date.now()
    let seenPhysicalDown = osMouseDown() === true
    let lastX = startCursor.x
    let lastY = startCursor.y

    if (msg.target === 'region' || msg.target === 'pill') {
      this.abortInFlight()
    }

    if (!this.dragging) {
      this.dragging = true
      this.broadcastState()
    }

    this.dragTimer = setInterval(() => {
      if (!this.active) {
        this.stopPointerDrag()
        return
      }
      // 硬件级鼠标松开兜底：即使免激活无框小窗丢失了 mouseup / pointerup，松手后 16ms 内必自动结束拖拽
      const down = osMouseDown()
      if (down === true) {
        seenPhysicalDown = true
      } else if (down === false && (seenPhysicalDown || Date.now() - startedAt >= 80)) {
        this.endPointer()
        return
      }

      const cur = screen.getCursorScreenPoint()
      if (cur.x === lastX && cur.y === lastY) return
      lastX = cur.x
      lastY = cur.y
      const dx = cur.x - startCursor.x
      const dy = cur.y - startCursor.y
      const disp = screen.getDisplayNearestPoint(cur)
      const wa = displayWorkArea(disp)

      if (msg.target === 'subtitle') {
        if (msg.kind === 'resize' && msg.edge) {
          this.subtitle = applyResize(startSub, dx, dy, msg.edge, MIN_SUB_W, MIN_SUB_H, wa, true)
        } else {
          const nx = clamp(startSub.x + dx, wa.x + 4, wa.x + wa.w - startSub.w - 4)
          const ny = clamp(startSub.y + dy, wa.y + 4, wa.y + wa.h - startSub.h - 4)
          this.subtitle = { ...startSub, x: Math.round(nx), y: Math.round(ny) }
        }
        this.subtitleCustomPos = true
        this.recomputeViewBounds()
        this.syncWindowsGeometry(false)
        this.broadcastState()
        return
      }

      // msg.target === 'region' 或 'pill'：小锁胶囊与翻译选区始终一体联动，绝不单独漂移脱离
      if (msg.target === 'region' && msg.kind === 'resize' && msg.edge) {
        this.region = applyResize(startRegion, dx, dy, msg.edge, MIN_REGION_W, MIN_REGION_H, disp.bounds, false)
        this.overlayHeight = 0
      } else {
        const nx = clamp(startRegion.x + dx, disp.bounds.x, disp.bounds.x + disp.bounds.width - startRegion.w)
        const ny = clamp(startRegion.y + dy, disp.bounds.y, disp.bounds.y + disp.bounds.height - startRegion.h)
        this.region = { ...startRegion, x: Math.round(nx), y: Math.round(ny) }
      }
      if (!this.subtitleCustomPos) {
        const prevH = this.subtitle.h
        this.subtitle = { ...defaultSubtitleRect(this.region, wa), h: prevH }
      } else if (msg.target === 'pill') {
        const rdx = this.region.x - startRegion.x
        const rdy = this.region.y - startRegion.y
        this.subtitle = {
          ...startSub,
          x: Math.round(clamp(startSub.x + rdx, wa.x + 4, wa.x + wa.w - startSub.w - 4)),
          y: Math.round(clamp(startSub.y + rdy, wa.y + 4, wa.y + wa.h - startSub.h - 4))
        }
      }
      this.recomputeViewBounds()
      this.syncWindowsGeometry(false)
      this.broadcastState()
    }, 16)
    this.dragTimer.unref?.()
  }

  endPointer(): void {
    const wasDragging = this.dragTimer !== null || this.dragging
    this.stopPointerDrag()
    if (!this.active || !wasDragging) return
    this.keepPillOnTop()
    this.broadcastState()
    this.stabilizer.resetFrameState(true)
    if (this.locked && !this.paused) {
      this.scheduleTick(30)
    }
  }

  markRendererReady(senderId: number): void {
    if (this.viewWin && !this.viewWin.isDestroyed() && this.viewWin.webContents.id === senderId) {
      this.markViewReady()
    }
    if (this.pillWin && !this.pillWin.isDestroyed() && this.pillWin.webContents.id === senderId) {
      this.markPillReady()
    }
  }

  // ------------------------------------------------------------------ 抓帧、防抖与流式翻译主循环
  private scheduleTick(delayMs: number): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer)
      this.loopTimer = null
    }
    if (!this.active || this.paused || !this.locked || this.dragTimer !== null) return
    const sid = this.sessionId
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null
      if (!this.active || sid !== this.sessionId) return
      void this.runTick(sid)
    }, Math.max(16, delayMs))
    this.loopTimer.unref?.()
  }

  private async runTick(sid: number): Promise<void> {
    if (this.loopRunning || !this.active || sid !== this.sessionId || this.paused || !this.locked || this.dragTimer !== null) {
      return
    }
    // 用户正在使用全屏单次截图遮罩时暂时让路，遮罩关闭后自动继续
    if (this.deps.isOverlayActive()) {
      this.scheduleTick(300)
      return
    }

    this.loopRunning = true
    let nextDelay = TICK_NORMAL_MS
    try {
      const cap = await this.capturer?.capture(this.region)
      if (!this.active || sid !== this.sessionId || !cap) return

      const frameDecision = this.stabilizer.evaluateFrame(cap.rgba, cap.width, cap.height, Date.now())
      if (frameDecision.action === 'skip-static' || frameDecision.action === 'skip-bg-motion') {
        return
      }

      // Stage 1/2 放行：复制一份独立快照送入 OCR 工作线程，防止下一轮双缓冲覆写
      const frameRgba = new Uint8Array(cap.rgba)
      this.ocrCtl?.abort()
      const ocrCtl = new AbortController()
      this.ocrCtl = ocrCtl

      const rawLines = await this.deps.ocr.recognize({ data: frameRgba, width: cap.width, height: cap.height }, ocrCtl.signal)
      if (ocrCtl.signal.aborted || !this.active || sid !== this.sessionId || this.paused || !this.locked) return

      const ocrDecision = this.stabilizer.evaluateOcr(
        rawLines,
        this.targetLang,
        { rgba: frameRgba, width: cap.width, height: cap.height },
        Date.now()
      )

      if (ocrDecision.action === 'unchanged') {
        return
      }
      if (ocrDecision.action === 'debounce-typing') {
        nextDelay = Math.max(TICK_FAST_MS, Math.min(TICK_NORMAL_MS, ocrDecision.waitMs))
        return
      }
      if (ocrDecision.action === 'hold-blank') {
        nextDelay = Math.max(TICK_FAST_MS, Math.min(TICK_NORMAL_MS, ocrDecision.remainMs))
        return
      }
      if (ocrDecision.action === 'clear') {
        this.abortTranslation()
        this.phase = 'idle'
        this.error = null
        this.overlayHeight = 0
        this.recomputeViewBounds()
        this.syncWindowsGeometry(false)
        this.lastSnapshot = {
          scale: cap.scale,
          lines: [],
          blocks: [],
          sourceText: '',
          translatedText: '',
          streaming: false
        }
        this.broadcastState()
        this.pushRenderUpdate(this.lastSnapshot)
        return
      }

      // action === 'commit'：若是同语种文字则自动跳过多余翻译，并清掉上一句残留的异语种译文避免遮挡
      const target = LANGUAGES.find((l) => l.code === this.targetLang) ?? LANGUAGES[0]
      if (await matchesTargetLanguage(ocrDecision.lines, target.code)) {
        if (!this.active || sid !== this.sessionId) return
        if (this.lastSnapshot && (this.lastSnapshot.translatedText || this.lastSnapshot.blocks.length > 0)) {
          this.abortTranslation()
          this.phase = 'idle'
          this.error = null
          this.overlayHeight = 0
          this.recomputeViewBounds()
          this.syncWindowsGeometry(false)
          this.lastSnapshot = {
            scale: cap.scale,
            lines: [],
            blocks: [],
            sourceText: '',
            translatedText: '',
            streaming: false
          }
          this.broadcastState()
          this.pushRenderUpdate(this.lastSnapshot)
        }
        return
      }

      // 启动新翻译（异步流式推送，不阻塞抓帧监测——若下一句更快切出可立即抢占 abort）
      void this.translateCommitted(
        sid,
        ocrDecision.lines,
        ocrDecision.items,
        ocrDecision.pendingIndices,
        ocrDecision.combinedSource,
        { rgba: frameRgba, width: cap.width, height: cap.height, scale: cap.scale }
      )
    } catch (err) {
      if (!this.active || sid !== this.sessionId) return
      if (isMacTccDenied(err)) {
        this.stop()
        void reportScreenCaptureDenied?.()
        return
      }
      this.deps.logError('live capture tick', err)
    } finally {
      this.loopRunning = false
      if (this.active && sid === this.sessionId && !this.paused && this.locked) {
        this.scheduleTick(nextDelay)
      }
    }
  }

  private async translateCommitted(
    sid: number,
    lines: OcrLine[],
    items: PreparedBlockItem[],
    pendingIndices: number[],
    combinedSource: string,
    frame: { rgba: Uint8Array; width: number; height: number; scale: number }
  ): Promise<void> {
    this.abortTranslation()
    const ctl = new AbortController()
    this.transCtl = ctl
    const runId = ++blockRunSeq

    const resolved = new Map<number, string>()
    const partials = new Map<number, string>()
    for (const it of items) {
      if (it.cachedTranslation !== undefined) {
        resolved.set(it.index, it.cachedTranslation)
      }
    }

    const buildCurrentBlocks = (): TranslatedBlock[] => {
      const out: TranslatedBlock[] = []
      for (const it of items) {
        const text = resolved.get(it.index)
        if (text === undefined) continue
        const same = it.group.keep || text.replace(/\s+/g, ' ').trim() === it.group.source.replace(/\s+/g, ' ').trim()
        out.push({
          key: `lv${runId}b${it.index}`,
          lineIds: it.group.lineIds,
          source: it.group.source,
          translation: same ? it.group.source : text,
          keep: same || undefined,
          role: it.group.role
        })
      }
      return out
    }

    const buildDisplayTranslation = (): string => {
      const parts: string[] = []
      for (const it of items) {
        if (it.group.keep) continue
        const finalHit = resolved.get(it.index)
        if (finalHit !== undefined) {
          parts.push(finalHit)
        } else {
          const partHit = partials.get(it.index)
          if (partHit) parts.push(partHit)
        }
      }
      return parts.join('\n')
    }

    // 全命中会话整块记忆：0ms 直接完整渲染上屏！
    if (pendingIndices.length === 0) {
      const blocks = buildCurrentBlocks()
      const dstText = buildDisplayTranslation()
      this.phase = 'done'
      this.error = null
      this.lastSnapshot = {
        scale: frame.scale,
        pixels: frame.rgba,
        pixelWidth: frame.width,
        pixelHeight: frame.height,
        lines,
        blocks,
        sourceText: combinedSource,
        translatedText: dstText,
        streaming: false
      }
      this.broadcastState()
      this.pushRenderUpdate(this.lastSnapshot)
      return
    }

    const signInProblem = await this.deps.ensureFreshToken()
    if (ctl.signal.aborted || !this.active || sid !== this.sessionId) return
    if (signInProblem) {
      this.phase = 'error'
      this.error = signInProblem
      this.broadcastState()
      return
    }

    const eng = this.deps.getEngine()
    if (!eng) {
      this.phase = 'error'
      this.error = this.deps.engineDetail()
      this.broadcastState()
      return
    }

    const s = this.deps.getSettings()
    const target = LANGUAGES.find((l) => l.code === this.targetLang) ?? LANGUAGES[0]
    this.phase = 'translating'
    this.error = null
    this.broadcastState()

    // 若已有命中的整块会话记忆则 0ms 立刻先行渲染；否则保留上一句展示直到新句第 1 个流式 token 到达，消除空框与露底闪烁
    if (resolved.size > 0) {
      this.pushRenderUpdate({
        scale: frame.scale,
        pixels: frame.rgba,
        pixelWidth: frame.width,
        pixelHeight: frame.height,
        lines,
        blocks: buildCurrentBlocks(),
        sourceText: combinedSource,
        translatedText: buildDisplayTranslation(),
        streaming: true
      })
    }

    let lastPartialPush = 0
    let carryPixels = true
    const pushSnapshot = (streaming: boolean) => {
      if (ctl.signal.aborted || !this.active || sid !== this.sessionId) return
      const snap = {
        scale: frame.scale,
        pixels: frame.rgba,
        pixelWidth: frame.width,
        pixelHeight: frame.height,
        lines,
        blocks: buildCurrentBlocks(),
        sourceText: combinedSource,
        translatedText: buildDisplayTranslation(),
        streaming
      }
      this.lastSnapshot = snap
      this.pushRenderUpdate(carryPixels ? snap : { ...snap, pixels: undefined })
      carryPixels = false
    }

    try {
      const reqItems = pendingIndices.map((idx) => ({
        index: idx,
        source: items[idx].group.source
      }))

      if (typeof eng.translateSubtitle === 'function') {
        await eng.translateSubtitle(
          {
            items: reqItems,
            target,
            styleHint: s.styleHint,
            keepProperNouns: s.keepProperNouns,
            history: this.stabilizer.recentHistory(2)
          },
          (ev) => {
            if (ctl.signal.aborted || !this.active || sid !== this.sessionId) return
            if (ev.type === 'partial') {
              partials.set(ev.index, ev.text)
              const now = Date.now()
              if (now - lastPartialPush >= 32) {
                lastPartialPush = now
                pushSnapshot(true)
              }
            } else if (ev.type === 'segment') {
              partials.delete(ev.index)
              resolved.set(ev.index, ev.translation)
              this.stabilizer.recordBlockTranslation(this.targetLang, items[ev.index].group.source, ev.translation)
              pushSnapshot(true)
            }
          },
          ctl.signal
        )
      } else {
        // 测试桩 MockEngine / FixtureEngine 兼容回退
        await eng.translate(
          {
            image: { base64: '', mediaType: 'image/png', width: frame.width, height: frame.height },
            lines,
            target,
            styleHint: s.styleHint,
            keepProperNouns: s.keepProperNouns
          },
          (ev) => {
            if (ev.type === 'block') {
              const hit = items.find((it) => it.group.lineIds.some((id) => ev.block.lineIds.includes(id)))
              if (hit) {
                resolved.set(hit.index, ev.block.translation)
                this.stabilizer.recordBlockTranslation(this.targetLang, hit.group.source, ev.block.translation)
              }
            }
          },
          ctl.signal
        )
      }

      if (ctl.signal.aborted || !this.active || sid !== this.sessionId) return
      this.deps.scheduleSaveModelCaps()
      const finalTranslation = buildDisplayTranslation()
      if (finalTranslation) {
        this.stabilizer.pushHistory(combinedSource, finalTranslation)
      }
      this.phase = 'done'
      this.error = null
      carryPixels = true
      pushSnapshot(false)
      this.broadcastState()
    } catch (err) {
      if (ctl.signal.aborted || !this.active || sid !== this.sessionId) return
      this.deps.scheduleSaveModelCaps()
      const te = err instanceof TranslateError ? err : new TranslateError(String(err), 'unknown')
      const msg = (await this.deps.chatgptAuthProblem(te)) ?? this.deps.errorText(te)
      if (ctl.signal.aborted || !this.active || sid !== this.sessionId) return
      this.phase = 'error'
      this.error = msg
      this.broadcastState()
    } finally {
      if (this.transCtl === ctl) this.transCtl = null
    }
  }

  // ------------------------------------------------------------------ 窗口创建与几何同步
  private matchingRegionDisplay(): Display {
    return screen.getDisplayMatching({
      x: Math.round(this.region.x),
      y: Math.round(this.region.y),
      width: Math.max(1, Math.round(this.region.w)),
      height: Math.max(1, Math.round(this.region.h))
    })
  }

  /**
   * 覆盖区域模式下实际渲染卡片的屏幕坐标：
   * 最小高度始终覆盖整个选区 region.h；当按原文字号渲染的完整译文高度超出 region.h 时，
   * 自动向下展开（若紧贴屏幕底边则自动向上收拢保证既完全遮盖原字幕又 100% 在屏幕内完整可见）。
   */
  private currentOverlayRect(): Rect {
    const h = Math.max(this.region.h, this.overlayHeight)
    if (h <= this.region.h) return { ...this.region }
    const disp = this.matchingRegionDisplay()
    const maxBottom = disp.bounds.y + disp.bounds.height - 6
    const y =
      this.region.y + h > maxBottom
        ? Math.round(Math.max(disp.bounds.y + 6, maxBottom - h))
        : this.region.y
    return { x: this.region.x, y, w: this.region.w, h }
  }

  private recomputeViewBounds(): void {
    const extra = this.mode === 'detached' ? this.subtitle : this.currentOverlayRect()
    const base = unionRect(this.region, extra)
    this.viewBounds = padRect(base, VIEW_PAD)
  }

  private computePillBounds(): Rect {
    const disp = this.matchingRegionDisplay()
    const wa = displayWorkArea(disp)
    const pw = Math.min(this.pillSize.w, Math.max(64, wa.w - 8))
    const ph = this.pillSize.h
    const x = Math.round(clamp(this.region.x + this.region.w - pw, wa.x + 4, wa.x + wa.w - pw - 4))
    const hasDetachedSub = this.mode === 'detached'
    const ovRect = hasDetachedSub ? this.region : this.currentOverlayRect()

    const fitsAt = (cy: number): boolean => {
      if (cy < wa.y + 4 || cy + ph > wa.y + wa.h - 4) return false
      const cand: Rect = { x, y: cy, w: pw, h: ph }
      if (rectsOverlap(cand, this.region, 2)) return false
      if (!hasDetachedSub && rectsOverlap(cand, ovRect, 2)) return false
      if (hasDetachedSub && rectsOverlap(cand, this.subtitle, 4)) return false
      return true
    }

    // 1) 首选停靠在翻译选区（或向上托起的覆盖框）右上角上方 6px
    const topAnchorY = Math.min(this.region.y, ovRect.y)
    const botAnchorY = Math.max(this.region.y + this.region.h, ovRect.y + ovRect.h)
    let y = topAnchorY - ph - 6
    if (!fitsAt(y)) {
      // 2) 选区贴顶或上方有自定义字幕条时，停靠在选区/覆盖框下方（若下方有悬浮字幕条则顺延到字幕条下方）
      const yBelowReg = botAnchorY + 6
      const yBelowSub = this.subtitle.y + this.subtitle.h + 6
      const yAboveSub = this.subtitle.y - ph - 6
      if (fitsAt(yBelowReg)) {
        y = yBelowReg
      } else if (hasDetachedSub && fitsAt(yBelowSub)) {
        y = yBelowSub
      } else if (hasDetachedSub && fitsAt(yAboveSub)) {
        y = yAboveSub
      } else {
        y = clamp(topAnchorY - ph - 6 < wa.y + 4 ? yBelowReg : topAnchorY - ph - 6, wa.y + 4, wa.y + wa.h - ph - 4)
      }
    }

    return {
      x,
      y: Math.round(clamp(y, wa.y + 4, wa.y + wa.h - ph - 4)),
      w: pw,
      h: ph
    }
  }

  private keepPillOnTop(): void {
    if (this.deps.isAutotest) return
    if (!this.pillWin || this.pillWin.isDestroyed() || !this.pillWin.isVisible()) return
    if (process.platform === 'win32' && typeof this.pillWin.getNativeWindowHandle === 'function') {
      ensureTopmost(hwndOf(this.pillWin.getNativeWindowHandle()), false)
    } else if (isMac) {
      this.pillWin.moveTop?.()
    }
  }

  private syncWindowsGeometry(force = false): void {
    if (this.viewWin && !this.viewWin.isDestroyed()) {
      const vb = { x: this.viewBounds.x, y: this.viewBounds.y, width: this.viewBounds.w, height: this.viewBounds.h }
      const cur = this.viewWin.getBounds()
      if (force || cur.x !== vb.x || cur.y !== vb.y || cur.width !== vb.width || cur.height !== vb.height) {
        this.viewWin.setBounds(vb)
        if (process.platform === 'win32') this.viewWin.setBounds(vb)
      }
    }
    this.syncPillBounds(force)
  }

  private syncPillBounds(force = false): void {
    if (!this.pillWin || this.pillWin.isDestroyed()) return
    const pb = this.computePillBounds()
    const next = { x: pb.x, y: pb.y, width: pb.w, height: pb.h }
    const cur = this.pillWin.getBounds()
    if (force || cur.x !== next.x || cur.y !== next.y || cur.width !== next.width || cur.height !== next.height) {
      this.pillWin.setBounds(next)
      if (process.platform === 'win32') this.pillWin.setBounds(next)
    }
    this.keepPillOnTop()
  }

  private applyMousePassState(): void {
    if (this.viewWin && !this.viewWin.isDestroyed()) {
      this.viewWin.setIgnoreMouseEvents?.(this.locked)
      configureLiveWindowNative(this.viewWin, { excludeCapture: true, noActivate: true })
      if (process.platform === 'win32' && this.viewWin.isVisible() && typeof this.viewWin.getNativeWindowHandle === 'function') {
        ensureTopmost(hwndOf(this.viewWin.getNativeWindowHandle()), false)
      }
    }
    if (this.pillWin && !this.pillWin.isDestroyed()) {
      this.pillWin.setIgnoreMouseEvents?.(false)
      configureLiveWindowNative(this.pillWin, { excludeCapture: true, noActivate: true })
      this.keepPillOnTop()
    }
  }

  private showLiveWindows(view: BrowserWindow, pill: BrowserWindow): void {
    if (this.deps.isAutotest) return
    view.setIgnoreMouseEvents?.(this.locked)
    view.setAlwaysOnTop(true, 'screen-saver')
    view.setOpacity?.(1)
    if (!view.isVisible()) view.showInactive()
    configureLiveWindowNative(view, { excludeCapture: true, noActivate: true })
    if (process.platform === 'win32' && typeof view.getNativeWindowHandle === 'function') {
      ensureTopmost(hwndOf(view.getNativeWindowHandle()), true)
    }

    pill.setIgnoreMouseEvents?.(false)
    pill.setAlwaysOnTop(true, 'screen-saver')
    pill.setOpacity?.(1)
    if (!pill.isVisible()) pill.showInactive()
    configureLiveWindowNative(pill, { excludeCapture: true, noActivate: true })
    if (process.platform === 'win32' && typeof pill.getNativeWindowHandle === 'function') {
      ensureTopmost(hwndOf(pill.getNativeWindowHandle()), true)
    }
  }

  private hideLiveWindow(win: BrowserWindow | null): void {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return
    win.setIgnoreMouseEvents?.(true)
    if (win.isVisible()) win.setOpacity?.(0)
    win.setAlwaysOnTop?.(false)
    if (win.isVisible()) win.hide()
    if (process.platform === 'win32' && typeof win.getNativeWindowHandle === 'function') {
      hideWindowNative?.(hwndOf(win.getNativeWindowHandle()))
    }
  }

  private ensureViewWindow(): BrowserWindow {
    if (this.viewWin && !this.viewWin.isDestroyed() && !this.viewWin.webContents.isCrashed?.()) {
      return this.viewWin
    }
    if (this.viewWin && !this.viewWin.isDestroyed()) this.viewWin.destroy()

    const win = new BrowserWindow({
      x: this.viewBounds.x,
      y: this.viewBounds.y,
      width: this.viewBounds.w,
      height: this.viewBounds.h,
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
       focusable: false,
      skipTaskbar: true,
      icon: this.deps.appIcon,
      alwaysOnTop: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      roundedCorners: false,
      thickFrame: false,
      webPreferences: {
        preload: this.deps.preload,
        sandbox: false,
        backgroundThrottling: false,
        spellcheck: false,
        offscreen: this.deps.isAutotest
      }
    })
    configureMacOverlay(win)
    configureLiveWindowNative(win, { excludeCapture: true, noActivate: true })
    win.setMenu(null)
    this.viewLoaded = false
    this.viewReady = new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = setTimeout(done, 2000)
      timer.unref?.()
      const self = this
      function done() {
        if (timer) clearTimeout(timer)
        timer = null
        self.viewLoaded = true
        resolve()
      }
      this.markViewReady = done
      win.webContents.once('did-fail-load', done)
      win.webContents.once('render-process-gone', () => {
        done()
        if (this.active) this.stop()
      })
      win.once('closed', () => {
        done()
        if (this.viewWin === win) this.viewWin = null
      })
    })
    win.on('close', (e) => {
      e.preventDefault()
      this.stop()
    })
    this.deps.loadPage(win, 'live', { role: 'view' })
    this.viewWin = win
    return win
  }

  private ensurePillWindow(): BrowserWindow {
    if (this.pillWin && !this.pillWin.isDestroyed() && !this.pillWin.webContents.isCrashed?.()) {
      return this.pillWin
    }
    if (this.pillWin && !this.pillWin.isDestroyed()) this.pillWin.destroy()

    const pb = this.computePillBounds()
    const win = new BrowserWindow({
      x: pb.x,
      y: pb.y,
      width: pb.w,
      height: pb.h,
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
      focusable: false,
      skipTaskbar: true,
      icon: this.deps.appIcon,
      alwaysOnTop: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      roundedCorners: false,
      thickFrame: false,
      webPreferences: {
        preload: this.deps.preload,
        sandbox: false,
        backgroundThrottling: false,
        spellcheck: false,
        offscreen: this.deps.isAutotest
      }
    })
    configureMacOverlay(win)
    configureLiveWindowNative(win, { excludeCapture: true, noActivate: true })
    win.setMenu(null)
    this.pillLoaded = false
    this.pillReady = new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = setTimeout(done, 2000)
      timer.unref?.()
      const self = this
      function done() {
        if (timer) clearTimeout(timer)
        timer = null
        self.pillLoaded = true
        resolve()
      }
      this.markPillReady = done
      win.webContents.once('did-fail-load', done)
      win.webContents.once('render-process-gone', () => {
        done()
        if (this.active) this.stop()
      })
      win.once('closed', () => {
        done()
        if (this.pillWin === win) this.pillWin = null
      })
    })
    win.on('close', (e) => {
      e.preventDefault()
      this.stop()
    })
    this.deps.loadPage(win, 'live', { role: 'pill' })
    this.pillWin = win
    return win
  }

  private currentStateSnapshot(): LiveSessionState {
    return {
      sessionId: this.sessionId,
      locked: this.locked,
      paused: this.paused,
      mode: this.mode,
      targetLang: this.targetLang,
      bilingual: this.bilingual,
      fontSize: this.fontSize,
      slowTyping: this.slowTyping,
      region: { ...this.region },
      overlayRect: this.currentOverlayRect(),
      subtitle: { ...this.subtitle },
      viewBounds: { ...this.viewBounds },
      pillHovered: this.pillHovered,
      dragging: this.dragging,
      phase: this.phase,
      error: this.error
    }
  }

  private broadcastState(): void {
    const st = this.currentStateSnapshot()
    if (this.viewWin && !this.viewWin.isDestroyed() && this.viewLoaded) {
      this.viewWin.webContents.send('live:state', st)
    }
    if (this.pillWin && !this.pillWin.isDestroyed() && this.pillLoaded) {
      this.pillWin.webContents.send('live:state', st)
    }
  }

  private pushRenderUpdate(data: {
    scale: number
    pixels?: Uint8Array
    pixelWidth?: number
    pixelHeight?: number
    lines: OcrLine[]
    blocks: TranslatedBlock[]
    presetColors?: Record<number, BlockColors>
    sourceText: string
    translatedText: string
    streaming: boolean
  }): void {
    if (!this.viewWin || this.viewWin.isDestroyed() || !this.viewLoaded) return
    const msg: LiveRenderUpdate = {
      sessionId: this.sessionId,
      seq: ++this.renderSeq,
      scale: data.scale,
      regionSize: { w: this.region.w, h: this.region.h },
      pixels: data.pixels,
      pixelWidth: data.pixelWidth,
      pixelHeight: data.pixelHeight,
      lines: data.lines,
      blocks: data.blocks,
      presetColors: data.presetColors,
      sourceText: data.sourceText,
      translatedText: data.translatedText,
      streaming: data.streaming,
      targetLang: this.targetLang
    }
    this.viewWin.webContents.send('live:render', msg)
  }

  private stopPointerDrag(): void {
    if (this.dragTimer) {
      clearInterval(this.dragTimer)
      this.dragTimer = null
    }
    this.dragging = false
  }

  private abortTranslation(): void {
    this.transCtl?.abort()
    this.transCtl = null
  }

  private abortInFlight(): void {
    this.ocrCtl?.abort()
    this.ocrCtl = null
    this.abortTranslation()
  }

  private stopTimersAndRequests(): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer)
      this.loopTimer = null
    }
    this.stopHoverWatch()
    this.stopPointerDrag()
    this.abortInFlight()
  }
}

function applyResize(
  start: Rect,
  dx: number,
  dy: number,
  edge: LiveResizeEdge,
  minW: number,
  minH: number,
  bounds: { x: number; y: number; w?: number; h?: number; width?: number; height?: number },
  horizontalOnly: boolean
): Rect {
  const bw = bounds.w ?? bounds.width ?? 1920
  const bh = bounds.h ?? bounds.height ?? 1080
  let left = start.x
  let right = start.x + start.w
  let top = start.y
  let bottom = start.y + start.h

  if (edge.includes('w')) {
    left = clamp(start.x + dx, bounds.x, right - minW)
  }
  if (edge.includes('e')) {
    right = clamp(start.x + start.w + dx, left + minW, bounds.x + bw)
  }
  if (!horizontalOnly) {
    if (edge.includes('n')) {
      top = clamp(start.y + dy, bounds.y, bottom - minH)
    }
    if (edge.includes('s')) {
      bottom = clamp(start.y + start.h + dy, top + minH, bounds.y + bh)
    }
  }
  const next = {
    x: Math.round(left),
    y: Math.round(top),
    w: Math.round(right - left),
    h: Math.round(bottom - top)
  }
  return sameRect(start, next) ? start : next
}
