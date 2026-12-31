import { AnimatePresence, motion } from 'motion/react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_SETTINGS,
  LANGUAGES,
  type BlockColors,
  type CaptureFrame,
  type ErrorCode,
  type OcrLine,
  type Phase,
  type Rect,
  type Settings,
  type TranslatedBlock,
  type TranslateEvent
} from '@shared/types'
import { TranslationLayer } from '../components/TranslationLayer'
import { sampleTextRegions } from '../lib/text-regions'
import { sampleColors } from '../lib/colors'
import { clampQuickDrag, initialQuickOrigin, quickArea, resolveQuickLayout, type QuickOrigin } from '../lib/quick-layout'
import { langBase, ReplyComposer } from './ReplyComposer'
import { Toolbar } from './Toolbar'
import { currentI18n, useI18n } from '../lib/i18n'
import { isMac, primaryModifier } from '../lib/desktop'
import { acceleratorLabel } from '@shared/hotkeys'

/** quick：连按两次快捷键，不框选，直接输入一句话翻译 */
type Stage = 'hidden' | 'idle' | 'drawing' | 'selected' | 'quick'
type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
type Drag =
  | { kind: 'pending'; x0: number; y0: number }
  | { kind: 'draw'; x0: number; y0: number }
  | { kind: 'press'; x0: number; y0: number; rect: Rect; block: string | null }
  | { kind: 'move'; x0: number; y0: number; rect: Rect }
  | { kind: 'resize'; x0: number; y0: number; rect: Rect; edge: Edge; started?: boolean }
  | { kind: 'quick'; x0: number; y0: number; x: number; y: number; w: number; h: number }

interface FrameMeta {
  displayId: number
  width: number
  height: number
  scale: number
  windows: Rect[]
}

const MIN_SIZE = 6
/** 回复框宽度、预留高度（按展开后的高度预留位置，避免输出变长时跳位） */
const RP_W = 520
const RP_RESERVE = 220
const QUICK_DRAG_SKIP = 'button, textarea, input, .rp-langs, .rp-text, .rp-back-text, .rp-back-tag'
const EDGES: Edge[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
/** 按住多久才生效（空格让遮罩让开 / Alt 看原文）：Alt+C 这类组合键、误碰一下空格都不会触发 */
const HOLD_MS = 150
/** 选区里变化的像素不超过这么多，就算画面没变（闪烁的输入光标之类） */
const SAME_LIMIT = 40

export function Overlay() {
  const i = useI18n()
  const canvas = useRef<HTMLCanvasElement>(null)
  /** 按住空格穿透前仅拍下当前选区小图，用于返回后比对选区画面是否变化，不再常驻整屏 31.6MB 像素数组 */
  const prevSelCrop = useRef<{ rect: Rect; data: Uint8ClampedArray } | null>(null)
  const [meta, setMeta] = useState<FrameMeta | null>(null)
  const [workArea, setWorkArea] = useState<Rect | null>(null)
  const [stage, setStage] = useState<Stage>('hidden')
  const [shown, setShown] = useState(false)
  const [dimmed, setDimmed] = useState(false)
  const dimTimer = useRef(0)
  const dimAnchor = useRef<{ x: number; y: number } | null>(null)
  const [sel, setSel] = useState<Rect | null>(null)
  const [snap, setSnap] = useState<Rect | null>(null)
  const [adjusting, setAdjusting] = useState(false)
  const drag = useRef<Drag | null>(null)
  const [vw, setVw] = useState(window.innerWidth)
  const [vh, setVh] = useState(window.innerHeight)

  // 翻译状态
  const reqId = useRef(0)
  const selPhys = useRef<Rect>({ x: 0, y: 0, w: 0, h: 0 })
  const [lines, setLines] = useState<OcrLine[]>([])
  const [recognized, setRecognized] = useState<'ocr-only' | 'same-language' | null>(null)
  const [blocks, setBlocks] = useState<TranslatedBlock[]>([])
  const [colors, setColors] = useState<Record<number, BlockColors>>({})
  const [phase, setPhase] = useState<Phase>('idle')
  const [lang, setLang] = useState<{ code: string; name: string; chat?: boolean } | null>(null)
  const [error, setError] = useState<{ message: string; code?: ErrorCode } | null>(null)
  const [target, setTarget] = useState('zh-Hans')
  const [autoTranslate, setAutoTranslate] = useState(DEFAULT_SETTINGS.autoTranslate)
  const [autoTranslateBusy, setAutoTranslateBusy] = useState(false)
  const autoTranslateSaving = useRef(false)
  const [mode, setMode] = useState<'overlay' | 'side'>('overlay')
  const [hoverKey, setHoverKey] = useState<string | null>(null)
  const [tipKey, setTipKey] = useState<string | null>(null)
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null)
  const [capturing, setCapturing] = useState(false)
  const [hotkey, setHotkey] = useState(isMac ? 'Alt+Space' : DEFAULT_SETTINGS.hotkey)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [tbSize, setTbSize] = useState({ w: 520, h: 46 })

  // 回复助手
  const [replyOpen, setReplyOpen] = useState(false)
  const [replyAssist, setReplyAssist] = useState(true)
  const [replyTone, setReplyTone] = useState<Settings['replyTone']>('auto')
  const replyDraft = useRef('')
  const replyPick = useRef<string | null>(null)
  const quickDraft = useRef('')
  /** 快速输入：本屏是否显示输入框（多显示器时只在鼠标所在的屏显示） */
  const [quickHere, setQuickHere] = useState(false)
  const [quickCursor, setQuickCursor] = useState<{ x: number; y: number } | null>(null)
  const [quickDragged, setQuickDragged] = useState<QuickOrigin | null>(null)
  const [quickDragging, setQuickDragging] = useState(false)
  /** 用户手动收起过：这次框选里不再自动弹出 */
  const replyDismissed = useRef(false)
  const replyRef = useRef<HTMLDivElement>(null)
  const [rpH, setRpH] = useState(0)

  /** 每来一帧截图加一，并排面板据此重画 */
  const [frameNo, setFrameNo] = useState(0)
  const scrollSelection = useRef<Rect | null>(null)
  const [passing, setPassing] = useState(false)
  /** 有选区时按住 Alt：显示原文，翻译暂停 */
  const [altPeek, setAltPeek] = useState(false)
  /** 暂停期间收到的翻译事件，松开 Alt 后按顺序补上；不暂停时为 null */
  const held = useRef<TranslateEvent[] | null>(null)
  const applyRef = useRef<(e: TranslateEvent) => void>(() => {})
  const pendingBlocks = useRef<TranslatedBlock[]>([])
  const blockRaf = useRef(0)
  const selRaf = useRef(0)
  const pendingSel = useRef<Rect | null>(null)
  const quickDragRaf = useRef(0)
  const pendingQuickDrag = useRef<QuickOrigin | null>(null)
  const qArea = useMemo(() => quickArea(vw, vh, workArea), [vw, vh, workArea])
  const altChipRef = useRef<HTMLDivElement>(null)
  const [altChipW, setAltChipW] = useState(0)
  /** 原文 / 译文每切换一次加一：选区上扫过一道光 */
  const [sweepN, setSweepN] = useState(0)
  /** 帧与指针回调只注册一次，靠它读当前状态 */
  const live = useRef({ stage, sel, snap, meta, vw, vh, adjusting, qArea, phase, blocksCount: blocks.length, recognized })
  live.current = { stage, sel, snap, meta, vw, vh, adjusting, qArea, phase, blocksCount: blocks.length, recognized }

  const scale = meta?.scale ?? window.devicePixelRatio

  const flushBlocks = useCallback(() => {
    if (blockRaf.current) {
      cancelAnimationFrame(blockRaf.current)
      blockRaf.current = 0
    }
    if (!pendingBlocks.current.length) return
    const batch = pendingBlocks.current
    pendingBlocks.current = []
    setBlocks((bs) => [...bs, ...batch])
  }, [])

  const clearPendingBlocks = useCallback(() => {
    if (blockRaf.current) {
      cancelAnimationFrame(blockRaf.current)
      blockRaf.current = 0
    }
    pendingBlocks.current = []
  }, [])

  const cancelSelRaf = useCallback(() => {
    if (selRaf.current) {
      cancelAnimationFrame(selRaf.current)
      selRaf.current = 0
    }
    pendingSel.current = null
    if (quickDragRaf.current) {
      cancelAnimationFrame(quickDragRaf.current)
      quickDragRaf.current = 0
    }
    pendingQuickDrag.current = null
  }, [])

  const scheduleQuickDrag = useCallback((origin: QuickOrigin) => {
    pendingQuickDrag.current = origin
    if (!quickDragRaf.current) {
      quickDragRaf.current = requestAnimationFrame(() => {
        quickDragRaf.current = 0
        if (pendingQuickDrag.current) {
          const next = pendingQuickDrag.current
          pendingQuickDrag.current = null
          setQuickDragged(next)
        }
      })
    }
  }, [])

  const scheduleSel = useCallback((r: Rect) => {
    pendingSel.current = r
    if (!selRaf.current) {
      selRaf.current = requestAnimationFrame(() => {
        selRaf.current = 0
        if (pendingSel.current) {
          const next = pendingSel.current
          pendingSel.current = null
          setSel(next)
        }
      })
    }
  }, [])

  const beginTranslate = useCallback(
    (
      rect: Rect,
      frameMeta: FrameMeta,
      defaultTarget: string,
      opts: { reuseOcr?: boolean; lang?: string; manual?: boolean } = {}
    ) => {
      const id = ++reqId.current
      const s = frameMeta.scale
      const phys = {
        x: Math.round(rect.x * s),
        y: Math.round(rect.y * s),
        w: Math.round(rect.w * s),
        h: Math.round(rect.h * s)
      }
      selPhys.current = phys
      // 按着 Alt 时重新开始翻译（换语言、重试）：仍然暂停，丢掉旧请求攒下的结果
      if (held.current) held.current = []
      clearPendingBlocks()
      setPhase('ocr')
      setBlocks([])
      if (!opts.reuseOcr) setColors({})
      setError(null)
      setRecognized(null)
      setLang(null)
      setHoverKey(null)
      setTipKey(null)
      if (!opts.reuseOcr) {
        setLines([])
      }
      window.lens.translate({
        requestId: id,
        displayId: frameMeta.displayId,
        rect: phys,
        targetLang: opts.lang ?? defaultTarget,
        reuseOcr: !!opts.reuseOcr,
        manual: opts.manual
      })
    },
    [clearPendingBlocks]
  )

  // ------------------------------------------------------------ 帧
  const clearDimTimer = useCallback(() => {
    if (dimTimer.current) {
      clearTimeout(dimTimer.current)
      dimTimer.current = 0
    }
  }, [])

  const revealDim = useCallback(() => {
    if (dimTimer.current) {
      clearTimeout(dimTimer.current)
      dimTimer.current = 0
    }
    setDimmed(true)
  }, [])

  const reset = useCallback(() => {
    reqId.current++
    window.lens.cancel()
    drag.current = null
    clearDimTimer()
    dimAnchor.current = null
    clearPendingBlocks()
    cancelSelRaf()
    prevSelCrop.current = null
    setStage('hidden')
    setShown(false)
    setDimmed(false)
    setSel(null)
    setSnap(null)
    setAdjusting(false)
    setLines([])
    setRecognized(null)
    setBlocks([])
    setColors({})
    setPhase('idle')
    setLang(null)
    setError(null)
    setHoverKey(null)
    setTipKey(null)
    setToast(null)
    setCapturing(false)
    setReplyOpen(false)
    setQuickCursor(null)
    setQuickDragged(null)
    setQuickDragging(false)
    setRpH(0)
    replyDraft.current = ''
    replyPick.current = null
    replyDismissed.current = false
    scrollSelection.current = null
    setPassing(false)
    held.current = null
    setAltPeek(false)
  }, [clearPendingBlocks, cancelSelRaf])

  /** 松开 Alt：恢复译文，补上暂停期间到达的翻译结果 */
  const endAlt = useCallback(() => {
    const q = held.current
    held.current = null
    setAltPeek(false)
    if (q) {
      for (const ev of q) applyRef.current(ev)
      flushBlocks()
    }
  }, [flushBlocks])

  useEffect(() => {
    let frameReadyTimer = 0
    let revealTimer = 0
    let raf1 = 0
    let raf2 = 0
    const cancelReveal = () => {
      if (frameReadyTimer) {
        clearTimeout(frameReadyTimer)
        frameReadyTimer = 0
      }
      if (revealTimer) {
        clearTimeout(revealTimer)
        revealTimer = 0
      }
      if (raf1) {
        cancelAnimationFrame(raf1)
        raf1 = 0
      }
      if (raf2) {
        cancelAnimationFrame(raf2)
        raf2 = 0
      }
    }
    const scheduleFrameReady = () => {
      if (frameReadyTimer) clearTimeout(frameReadyTimer)
      frameReadyTimer = window.setTimeout(() => {
        frameReadyTimer = 0
        window.lens.frameReady()
      }, 0)
    }
    const syncViewport = () => {
      setVw(window.innerWidth)
      setVh(window.innerHeight)
    }
    window.addEventListener('resize', syncViewport)
    const offFrame = window.lens.onFrame((f: CaptureFrame) => {
      cancelReveal()
      // 按住空格操作完软件回来：这块屏上原来的选区留着；仅当上一轮已完成且选区里的画面确实没变时，译文才原样保留
      const prev = live.current
      const keep = f.refresh && !f.quick && prev.meta?.width === f.width && prev.meta.height === f.height && prev.meta.scale === f.scale
        ? (prev.stage === 'selected' ? prev.sel : scrollSelection.current) : null
      const prevCompleted = prev.phase === 'done' && !prev.adjusting && (prev.blocksCount > 0 || prev.recognized !== null)
      const same = prev.stage === 'selected' && prevCompleted && !!keep && !!prevSelCrop.current && sameCropRegion(prevSelCrop.current, f.pixels, f.width, f.height)
      prevSelCrop.current = null
      scrollSelection.current = null
      setPassing(false)
      const draft = replyDraft.current
      if (!same) reset()
      else endAlt()
      const c = canvas.current
      if (c) {
        if (f.width > 0 && f.height > 0 && f.pixels.byteLength > 0) {
          c.width = f.width
          c.height = f.height
          const ctx = c.getContext('2d', { alpha: false }) ?? c.getContext('2d')
          if (ctx) {
            const view = new Uint8ClampedArray(f.pixels.buffer as ArrayBuffer, f.pixels.byteOffset, f.pixels.byteLength)
            ctx.putImageData(new ImageData(view, f.width, f.height), 0, 0)
          }
        } else {
          c.width = 1
          c.height = 1
        }
      }
      const nextMeta: FrameMeta = { displayId: f.displayId, width: f.width, height: f.height, scale: f.scale, windows: f.windows }
      live.current.meta = nextMeta
      setFrameNo((n) => n + 1)
      setMeta(nextMeta)
      setWorkArea(f.workArea ?? null)
      setTarget(f.targetLang)
      setAutoTranslate(f.autoTranslate)
      setMode(f.displayMode)
      setHotkey(f.hotkey)
      setReplyAssist(f.replyAssist)
      setReplyTone(f.replyTone)
      syncViewport()
      quickDraft.current = ''
      if (f.quick) {
        setQuickCursor(f.cursor)
        setQuickDragged(null)
        setQuickDragging(false)
        setRpH(0)
        setStage('quick')
        setQuickHere(true)
        scheduleFrameReady()
        return
      }
      if (keep) {
        clearDimTimer()
        setDimmed(true)
        if (!same) {
          replyDraft.current = draft
          setSel(keep)
          setStage('selected')
          beginTranslate(keep, nextMeta, f.targetLang)
        }
        scheduleFrameReady()
        return
      }
      setStage('idle')
      if (f.cursor) {
        const s = f.scale
        const w = f.windows.find((r) => inside(f.cursor!.x * s, f.cursor!.y * s, r))
        if (w) setSnap(toCss(w, s))
      }
      clearDimTimer()
      dimAnchor.current = f.cursor ? { x: f.cursor.x, y: f.cursor.y } : null
      const holdMs = !f.refresh && !f.quick ? (f.dimDelayMs ?? 0) : 0
      if (holdMs > 0) {
        setDimmed(false)
        dimTimer.current = window.setTimeout(() => {
          dimTimer.current = 0
          setDimmed(true)
        }, holdMs)
      } else {
        setDimmed(true)
      }
      // 隐藏窗口里 rAF 不会触发：画布已同步写入，直接通知主进程即可；
      // 真正显示前主进程会把窗口透明度设为 0，等可见后的首帧再显示
      scheduleFrameReady()
    })
    const offShown = window.lens.onShown(() => {
      cancelReveal()
      syncViewport()
      let done = false
      const reveal = () => {
        if (done) return
        done = true
        cancelReveal()
        window.lens.visible()
        setShown(true)
      }
      // 休眠唤醒、能效模式或窗口被遮挡时 rAF 可能停滞；超时兜底防止永远卡在 opacity=0
      revealTimer = window.setTimeout(reveal, 120)
      raf1 = requestAnimationFrame(() => {
        raf1 = 0
        raf2 = requestAnimationFrame(() => {
          raf2 = 0
          reveal()
        })
      })
    })
    const offQuick = window.lens.onQuick((msg) => {
      reqId.current++
      clearDimTimer()
      clearPendingBlocks()
      cancelSelRaf()
      prevSelCrop.current = null
      window.lens.cancel()
      drag.current = null
      held.current = null
      setAltPeek(false)
      setSel(null)
      setSnap(null)
      setAdjusting(false)
      setLines([])
      setBlocks([])
      setPhase('idle')
      setHoverKey(null)
      setTipKey(null)
      setToast(null)
      setPassing(false)
      setReplyOpen(false)
      setQuickCursor(msg.cursor ?? null)
      if (msg.workArea !== undefined) setWorkArea(msg.workArea)
      setQuickDragged(null)
      setQuickDragging(false)
      setRpH(0)
      const c = canvas.current
      if (c) {
        c.width = 1
        c.height = 1
      }
      quickDraft.current = ''
      setStage('quick')
      setQuickHere(msg.show)
    })
    const offPassing = window.lens.onPassing((rect) => {
      cancelReveal()
      const c = canvas.current
      const r = selPhys.current
      if (live.current.stage === 'selected' && c && r.w > 0 && r.h > 0 && c.width > 1 && c.height > 1) {
        const ctx = c.getContext('2d')
        if (ctx) {
          const cx = Math.max(0, Math.min(c.width - 1, Math.round(r.x)))
          const cy = Math.max(0, Math.min(c.height - 1, Math.round(r.y)))
          const cw = Math.max(1, Math.min(c.width - cx, Math.round(r.w)))
          const ch = Math.max(1, Math.min(c.height - cy, Math.round(r.h)))
          prevSelCrop.current = { rect: { x: cx, y: cy, w: cw, h: ch }, data: ctx.getImageData(cx, cy, cw, ch).data }
        }
      } else {
        prevSelCrop.current = null
      }
      scrollSelection.current = live.current.stage === 'idle' ? rect : null
      setPassing(true)
    })
    const offReset = window.lens.onReset(() => {
      cancelReveal()
      reset()
      const c = canvas.current
      if (c) {
        c.width = 1
        c.height = 1
      }
    })
    // 启动预热阶段提前初始化 2D 画布上下文与像素管线，消除首次截图时的上下文冷创建开销
    const warmCanvas = canvas.current
    if (warmCanvas) {
      warmCanvas.width = 1
      warmCanvas.height = 1
      const ctx = warmCanvas.getContext('2d', { alpha: false }) ?? warmCanvas.getContext('2d')
      ctx?.putImageData(new ImageData(1, 1), 0, 0)
    }
    window.lens.overlayReady?.()
    return () => {
      cancelReveal()
      clearDimTimer()
      clearPendingBlocks()
      cancelSelRaf()
      window.removeEventListener('resize', syncViewport)
      offFrame()
      offShown()
      offQuick()
      offPassing()
      offReset()
    }
  }, [reset, endAlt, clearDimTimer, clearPendingBlocks, cancelSelRaf, beginTranslate])

  useEffect(() => window.lens.onSettings((s) => setAutoTranslate(s.autoTranslate)), [])

  // ------------------------------------------------------------ 翻译
  const startTranslate = useCallback(
    (rect: Rect, opts: { reuseOcr?: boolean; lang?: string; manual?: boolean } = {}) => {
      const m = live.current.meta ?? meta
      if (!m) return
      beginTranslate(rect, m, target, opts)
    },
    [meta, target, beginTranslate]
  )

  applyRef.current = (event: TranslateEvent) => {
    switch (event.type) {
      case 'ocr': {
        // OCR 一出来就按选区所在的横向条带临时取样颜色，取完即释放，避免常驻整屏像素数组
        const c = canvas.current
        const m = live.current.meta ?? meta
        if (c && m && event.lines.length > 0) {
          const o = selPhys.current
          const bandY = Math.max(0, Math.floor(o.y) - 4)
          const bandBottom = Math.min(m.height, Math.ceil(o.y + o.h) + 4)
          const bandH = bandBottom - bandY
          const ctx = bandH > 0 && o.w > 0 ? c.getContext('2d') : null
          if (ctx) {
            const raw = ctx.getImageData(0, bandY, m.width, bandH).data
            const bandPx = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            const cs: Record<number, BlockColors> = {}
            for (const l of event.lines) {
              cs[l.id] = sampleColors(
                bandPx,
                m.width,
                bandH,
                { x: l.box.x + o.x, y: l.box.y + o.y - bandY, w: l.box.w, h: l.box.h },
                l.box.h
              )
            }
            sampleTextRegions(bandPx, m.width, bandH, { x: o.x, y: o.y - bandY, w: o.w, h: o.h }, event.lines, cs)
            setColors(cs)
          }
        }
        setLines(event.lines)
        break
      }
      case 'translating':
        setPhase('translating')
        break
      case 'lang':
        setLang({ code: event.code, name: event.name, chat: event.chat })
        break
      case 'recognized':
        flushBlocks()
        setRecognized(event.reason)
        setPhase('done')
        break
      case 'block':
        pendingBlocks.current.push(event.block)
        if (!blockRaf.current) blockRaf.current = requestAnimationFrame(flushBlocks)
        break
      case 'done':
        flushBlocks()
        setPhase('done')
        break
      case 'error':
        flushBlocks()
        setPhase('error')
        setError({ message: event.message, code: event.code })
        break
    }
  }

  useEffect(() => {
    return window.lens.onTranslate(({ requestId, event }) => {
      if (requestId !== reqId.current) return
      // 按着 Alt 暂停中：请求照常进行，结果先攒着，松开后一起显示
      if (held.current) held.current.push(event)
      else applyRef.current(event)
    })
  }, [])

  const covered = useMemo(() => new Set(blocks.flatMap((b) => b.lineIds)), [blocks])
  const pending = useMemo(
    () => (phase === 'translating' ? new Set(lines.filter((l) => !covered.has(l.id)).map((l) => l.id)) : null),
    [phase, lines, covered]
  )
  const progress = useMemo(
    () => ({ done: lines.reduce((n, l) => n + (covered.has(l.id) ? 1 : 0), 0), total: lines.length }),
    [lines, covered]
  )

  // ------------------------------------------------------------ 指针交互
  const pointAt = (e: React.MouseEvent | MouseEvent) => ({ x: e.clientX, y: e.clientY })

  const finalize = useCallback(
    (r: Rect) => {
      cancelSelRaf()
      const rect = clampRect(r, vw, vh)
      setSel(rect)
      setStage('selected')
      setAdjusting(false)
      startTranslate(rect)
    },
    [startTranslate, vw, vh, cancelSelRaf]
  )

  const startQuickDrag = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || stage !== 'quick') return
    if ((e.target as HTMLElement).closest(QUICK_DRAG_SKIP)) return
    const el = replyRef.current
    if (!el) return
    e.preventDefault()
    drag.current = { kind: 'quick', x0: e.clientX, y0: e.clientY, x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight }
    setQuickDragging(true)
  }, [stage])

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || stage === 'hidden') return
    if (stage === 'quick') {
      if (!(e.target as HTMLElement).closest('.reply') && !document.querySelector('.rp-langs')) window.lens.close()
      return
    }
    revealDim()
    const p = pointAt(e)
    const t = e.target as HTMLElement
    const edge = t.closest<HTMLElement>('[data-edge]')?.dataset.edge as Edge | undefined
    if (stage === 'selected' && sel) {
      if (edge) {
        drag.current = { kind: 'resize', x0: p.x, y0: p.y, rect: sel, edge }
        return
      }
      if (inside(p.x, p.y, sel)) {
        const block = t.closest<HTMLElement>('[data-block]')?.dataset.block ?? null
        drag.current = { kind: 'press', x0: p.x, y0: p.y, rect: sel, block }
        return
      }
    }
    drag.current = { kind: 'pending', x0: p.x, y0: p.y }
  }

  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    window.lens.close()
  }

  // ------------------------------------------------------------ 操作
  const flash = (text: string) => setToast({ id: Date.now(), text })
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 1500)
    return () => clearTimeout(t)
  }, [toast])

  const translatedText = useMemo(() => blocks.map((b) => b.keep ? b.source : b.translation).join('\n'), [blocks])

  /** 单击一段：复制这段译文；按着 Alt（正在看原文）则复制这段原文 */
  const copyBlock = (key: string, original = false) => {
    const b = blocks.find((x) => x.key === key)
    if (!b) return
    window.lens.copyText(b.keep || original ? b.source : b.translation)
    flash(currentI18n().t(original && !b.keep ? 'ov.copiedSource' : 'ov.copiedBlock'))
  }

  const pointerBridge = useRef({ finalize, copyBlock })
  pointerBridge.current = { finalize, copyBlock }

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const p = pointAt(e)
      const d = drag.current
      const cur = live.current
      if (dimTimer.current && cur.stage === 'idle') {
        if (!dimAnchor.current) {
          dimAnchor.current = p
        } else if (Math.hypot(p.x - dimAnchor.current.x, p.y - dimAnchor.current.y) >= 4) {
          revealDim()
        }
      }
      if (!d) {
        if (cur.stage === 'idle' && cur.meta) {
          const w = cur.meta.windows.find((r) => inside(p.x * cur.meta!.scale, p.y * cur.meta!.scale, r))
          const next = w ? toCss(w, cur.meta.scale) : null
          setSnap((prev) => (sameRect(prev, next) ? prev : next))
        }
        return
      }
      if (d.kind === 'quick') {
        if (e.buttons === 0) {
          drag.current = null
          cancelSelRaf()
          setQuickDragging(false)
          return
        }
        scheduleQuickDrag(clampQuickDrag(d.x + p.x - d.x0, d.y + p.y - d.y0, d.w, d.h, cur.qArea))
        return
      }
      const dist = Math.hypot(p.x - d.x0, p.y - d.y0)
      if (d.kind === 'pending' && dist > 3) {
        drag.current = { kind: 'draw', x0: d.x0, y0: d.y0 }
        reqId.current++
        clearPendingBlocks()
        window.lens.cancel()
        setStage('drawing')
        setReplyOpen(false)
        replyDismissed.current = false
        setSnap(null)
        setLines([])
        setBlocks([])
        setPhase('idle')
        setSel(norm(d.x0, d.y0, p.x, p.y))
      } else if (d.kind === 'draw') {
        scheduleSel(clampRect(norm(d.x0, d.y0, p.x, p.y), cur.vw, cur.vh))
      } else if (d.kind === 'press' && dist > 3) {
        drag.current = { kind: 'move', x0: d.x0, y0: d.y0, rect: d.rect }
        reqId.current++
        clearPendingBlocks()
        window.lens.cancel()
        setAdjusting(true)
        setBlocks([])
        setLines([])
        setPhase('idle')
      } else if (d.kind === 'move') {
        const r = d.rect
        scheduleSel({
          x: Math.max(0, Math.min(cur.vw - r.w, r.x + p.x - d.x0)),
          y: Math.max(0, Math.min(cur.vh - r.h, r.y + p.y - d.y0)),
          w: r.w,
          h: r.h
        })
      } else if (d.kind === 'resize') {
        if (!d.started) {
          d.started = true
          reqId.current++
          clearPendingBlocks()
          window.lens.cancel()
          setAdjusting(true)
          setBlocks([])
          setLines([])
          setPhase('idle')
        }
        scheduleSel(clampRect(resize(d.rect, d.edge, p.x - d.x0, p.y - d.y0), cur.vw, cur.vh))
      }
    }
    const up = (e: MouseEvent) => {
      const d = drag.current
      if (!d || e.button !== 0) return
      drag.current = null
      cancelSelRaf()
      const cur = live.current
      const { finalize: done, copyBlock: copyOne } = pointerBridge.current
      // 用松开时的坐标直接算最终选区：最后一次 mousemove 的状态可能还没渲染
      const p = pointAt(e)
      if (d.kind === 'quick') {
        if (p.x !== d.x0 || p.y !== d.y0) setQuickDragged(clampQuickDrag(d.x + p.x - d.x0, d.y + p.y - d.y0, d.w, d.h, cur.qArea))
        setQuickDragging(false)
      } else if (d.kind === 'pending') {
        if (cur.stage === 'idle' && cur.snap) done(cur.snap)
      } else if (d.kind === 'draw') {
        const r = clampRect(norm(d.x0, d.y0, p.x, p.y), cur.vw, cur.vh)
        if (r.w >= MIN_SIZE && r.h >= MIN_SIZE) done(r)
        else {
          setSel(null)
          setStage('idle')
        }
      } else if (d.kind === 'press') {
        if (d.block) copyOne(d.block, e.altKey)
      } else if (d.kind === 'move') {
        const r = d.rect
        done({
          x: Math.max(0, Math.min(cur.vw - r.w, r.x + p.x - d.x0)),
          y: Math.max(0, Math.min(cur.vh - r.h, r.y + p.y - d.y0)),
          w: r.w,
          h: r.h
        })
      } else if (d.kind === 'resize') {
        done(clampRect(resize(d.rect, d.edge, p.x - d.x0, p.y - d.y0), cur.vw, cur.vh))
      }
    }
    const blur = () => {
      if (drag.current?.kind === 'quick') {
        drag.current = null
        cancelSelRaf()
        setQuickDragging(false)
      }
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('blur', blur)
    }
  }, [revealDim, scheduleSel, scheduleQuickDrag, cancelSelRaf, clearPendingBlocks])

  const copyAll = useCallback(() => {
    if (!blocks.length) return
    window.lens.copyText(translatedText)
    flash(currentI18n().t('ov.copiedAll'))
  }, [blocks, translatedText])

  const copyOriginal = useCallback(() => {
    if (!lines.length) return
    window.lens.copyText(lines.map((line) => line.text).join('\n'))
    flash(currentI18n().t('ov.copiedSource'))
  }, [lines])

  const hasTranslation = phase === 'translating' || blocks.length > 0
  const panel = useMemo(() => (sel && mode === 'side' && hasTranslation ? sidePanel(sel, vw, vh, tbSize.h) : null), [sel, mode, hasTranslation, vw, vh, tbSize.h])

  const captureRect = useCallback(() => {
    if (!sel) return null
    if (mode === 'side' && panel) return { x: panel.x, y: panel.y, w: sel.w * panel.s, h: sel.h * panel.s }
    return sel
  }, [sel, mode, panel])

  const withChromeHidden = useCallback(async (fn: () => Promise<unknown>) => {
    setCapturing(true)
    setHoverKey(null)
    setTipKey(null)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    try {
      return await fn()
    } finally {
      setCapturing(false)
    }
  }, [])

  const copyImage = useCallback(async () => {
    const r = captureRect()
    if (!r || !blocks.length) return
    await withChromeHidden(() => window.lens.copyImage(r))
    flash(currentI18n().t('ov.copiedImage'))
  }, [captureRect, blocks, withChromeHidden])

  const saveImage = useCallback(async () => {
    const r = captureRect()
    if (!r || !blocks.length) return
    const ok = await withChromeHidden(() => window.lens.saveImage(r))
    window.lens.focusOverlay()
    if (ok) flash(currentI18n().t('ov.saved'))
  }, [captureRect, blocks, withChromeHidden])

  /**
   * 双击：像截图工具一样把双击的那块（选区 / 并排面板）按当前看到的样子复制成图片并退出；
   * 还没有译文、正在按住 Alt 看原文、或按着 Alt 双击时复制原图。
   */
  const copyShot = useCallback(
    async (where: 'sel' | 'panel', original: boolean) => {
      if (!sel) return
      const translated = blocks.some((b) => !b.keep)
      const raw = original || !translated || (where === 'sel' && (mode === 'side' || altPeek)) || (where === 'panel' && !panel)
      if (raw) await window.lens.copyRaw(selPhys.current)
      else {
        const r = where === 'panel' && panel ? { x: panel.x, y: panel.y, w: sel.w * panel.s, h: sel.h * panel.s } : sel
        await withChromeHidden(() => window.lens.copyImage(r))
      }
      window.lens.close()
    },
    [sel, blocks, mode, altPeek, panel, withChromeHidden]
  )

  const onDoubleClick = (e: React.MouseEvent) => {
    if (stage !== 'selected' || !sel || adjusting || capturing) return
    const t = e.target as HTMLElement
    if (t.closest('.toolbar, .reply, .handle')) return
    const inPanel = !!t.closest('.side-panel')
    if (!inPanel && !inside(e.clientX, e.clientY, sel)) return
    void copyShot(inPanel ? 'panel' : 'sel', e.altKey)
  }

  /** 钉在桌面；按着 Alt 看原文时钉不翻译的原图（后台线程编码 PNG，不阻塞界面） */
  const pin = useCallback(
    (alt = false) => {
      const original = alt || altPeek
      if (!sel || (!blocks.length && !original) || !canvas.current) return
      const o = { ...selPhys.current }
      const c = document.createElement('canvas')
      c.width = o.w
      c.height = o.h
      c.getContext('2d')!.drawImage(canvas.current, o.x, o.y, o.w, o.h, 0, 0, o.w, o.h)
      const basePayload = {
        screenRect: { x: o.x / scale, y: o.y / scale, w: o.w / scale, h: o.h / scale },
        scale,
        lines,
        blocks: original ? [] : blocks,
        colors,
        langName: lang?.name ?? '',
        targetLang: target,
        targetName: LANGUAGES.find((l) => l.code === target)?.name ?? target,
        original
      }
      if (typeof c.toBlob === 'function') {
        c.toBlob((blob) => {
          if (!blob) return
          const fr = new FileReader()
          fr.onload = () => window.lens.pin({ ...basePayload, image: String(fr.result) })
          fr.readAsDataURL(blob)
        }, 'image/png')
      } else {
        window.lens.pin({ ...basePayload, image: c.toDataURL('image/png') })
      }
    },
    [sel, blocks, lines, colors, lang, target, scale, altPeek]
  )

  /** 一键转入固定区域实时动态翻译：全屏黑屏遮罩立即撤去，选区固定穿透监测，已有识别/译文首帧直接继承上屏 */
  const startLive = useCallback(() => {
    const m = live.current.meta ?? meta
    if (!sel || !m) return
    window.lens.liveStart({
      displayId: m.displayId,
      rect: sel,
      targetLang: target,
      initialLines: lines.length ? lines : undefined,
      initialBlocks: !altPeek && blocks.length ? blocks : undefined,
      initialColors: Object.keys(colors).length ? colors : undefined,
      initialScale: scale
    })
  }, [sel, meta, target, lines, altPeek, blocks, colors, scale])

  const retry = useCallback(() => {
    if (sel) startTranslate(sel, { reuseOcr: lines.length > 0, manual: true })
  }, [sel, startTranslate, lines.length])

  const changeAutoTranslate = useCallback(async (on: boolean) => {
    if (autoTranslateSaving.current) return
    autoTranslateSaving.current = true
    setAutoTranslateBusy(true)
    const request = reqId.current
    try {
      const saved = await window.lens.setSettings({ autoTranslate: on })
      setAutoTranslate(saved.autoTranslate)
      // 保存后才重新处理当前选区：开启即翻译，关闭即只识别。关闭或重选后不重启旧选区。
      if (request === reqId.current && live.current.stage === 'selected' && sel) {
        startTranslate(sel, { reuseOcr: true })
      }
    } catch {
      flash(currentI18n().t('tb.autoTranslateFailed'))
    } finally {
      autoTranslateSaving.current = false
      setAutoTranslateBusy(false)
    }
  }, [sel, startTranslate])

  const changeTarget = useCallback(
    (code: string) => {
      setTarget(code)
      void window.lens.setSettings({ targetLang: code })
      if (sel) startTranslate(sel, { reuseOcr: true, lang: code })
    },
    [sel, startTranslate]
  )

  const changeMode = useCallback((m: 'overlay' | 'side') => {
    setMode(m)
    void window.lens.setSettings({ displayMode: m })
  }, [])

  // ------------------------------------------------------------ 回复助手
  const replyContext = useMemo(() => {
    const t = blocks.map((b) => b.source).join('\n')
    // 对话的最新消息一般在底部，太长时保留后半段
    return t.length > 3000 ? t.slice(-3000) : t
  }, [blocks])

  const focusReply = () => replyRef.current?.querySelector('textarea')?.focus()

  const toggleReply = useCallback(
    (fromKey = false) => {
      if (replyOpen && fromKey && !replyRef.current?.contains(document.activeElement)) return focusReply()
      replyDismissed.current = replyOpen
      setReplyOpen(!replyOpen)
    },
    [replyOpen]
  )

  const changeTone = useCallback((t: Settings['replyTone']) => {
    setReplyTone(t)
    void window.lens.setSettings({ replyTone: t })
  }, [])

  // 翻译完成后自动打开：开着「回复助手」、截图是外语、且模型判断是可以回复的对话
  useEffect(() => {
    if (phase !== 'done' || !replyAssist || replyDismissed.current) return
    if (!blocks.some((b) => !b.keep)) return
    if (lang && langBase(lang.code) === langBase(target)) return
    if (lang?.chat === false) return
    setReplyOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])

  // ------------------------------------------------------------ 键盘
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if (e.key === 'Escape') {
        if (el instanceof HTMLInputElement && el.type !== 'checkbox') return
        e.preventDefault()
        window.lens.close()
        return
      }
      if (stage === 'hidden') return
      if (el instanceof HTMLInputElement && (el.type !== 'checkbox' || e.key === ' ' || e.key === 'Tab')) return
      // Option+C 在 Mac 上会产生 ç；组合键按物理字母键识别。
      const k = isMac && e.altKey && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : e.key.toLowerCase()
      // 回复框只会把「空白时的空格/Enter/Tab」和 Ctrl 组合键冒泡上来
      const inReply = el.tagName === 'TEXTAREA'
      if (inReply && primaryModifier(e) && k === 'c') {
        const ta = el as HTMLTextAreaElement
        if (ta.selectionStart !== ta.selectionEnd) return
      }
      if (stage !== 'selected') return
      if (k === 'r' && !e.ctrlKey && !e.altKey && !e.metaKey && !inReply) {
        e.preventDefault()
        toggleReply(true)
      } else if (e.key === 'Tab') {
        e.preventDefault()
        changeMode(mode === 'overlay' ? 'side' : 'overlay')
      } else if (primaryModifier(e) && e.shiftKey && k === 'c') {
        e.preventDefault()
        void copyImage()
      } else if (primaryModifier(e) && k === 'c') {
        e.preventDefault()
        copyAll()
      } else if (primaryModifier(e) && k === 's') {
        e.preventDefault()
        void saveImage()
      } else if (e.key === 'F3' || (primaryModifier(e) && k === 't')) {
        e.preventDefault()
        pin(e.altKey)
      } else if (e.key === 'F4' || (primaryModifier(e) && k === 'l')) {
        e.preventDefault()
        startLive()
      } else if ((primaryModifier(e) && k === 'r') || e.key === 'F5') {
        e.preventDefault()
        retry()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (blocks.length) {
          window.lens.copyText(translatedText)
          window.lens.close()
        }
      } else if (e.altKey && k === 'c') {
        e.preventDefault()
        copyOriginal()
      }
    }
    window.addEventListener('keydown', down)
    return () => window.removeEventListener('keydown', down)
  }, [stage, mode, blocks, translatedText, copyAll, copyImage, copyOriginal, saveImage, pin, startLive, retry, changeMode, toggleReply])

  // Windows captures plain Space at the keyboard hook while selecting. Release it
  // for editable fields and quick translation so typing keeps its usual behavior.
  useEffect(() => {
    if (isMac || stage === 'hidden') return
    const sync = (el: Element | null) => window.lens.setSpaceEditing(stage === 'quick' || (document.hasFocus() && isTypingSpace(el)))
    const active = () => sync(document.activeElement)
    const leave = (e: FocusEvent) => sync(e.relatedTarget as Element | null)
    active()
    // Renew capture only while this renderer responds. Worker expiry restores typing.
    const heartbeat = window.setInterval(active, 250)
    document.addEventListener('focusin', active)
    document.addEventListener('focusout', leave)
    document.addEventListener('input', active)
    window.addEventListener('focus', active)
    window.addEventListener('blur', active)
    return () => {
      window.clearInterval(heartbeat)
      document.removeEventListener('focusin', active)
      document.removeEventListener('focusout', leave)
      document.removeEventListener('input', active)
      window.removeEventListener('focus', active)
      window.removeEventListener('blur', active)
    }
  }, [stage])

  // Keep the outline in place while the pointer operates the app beneath it.
  useEffect(() => {
    let timer = 0
    let nativeHold = false
    const cancel = () => {
      clearTimeout(timer)
      timer = 0
      nativeHold = false
    }
    const arm = (point?: { x: number; y: number }) => {
      if (timer && (!point || nativeHold)) return
      cancel()
      nativeHold = !!point
      timer = window.setTimeout(() => {
        timer = 0
        const { stage, sel, snap, meta } = live.current
        if (!meta || drag.current || (document.hasFocus() && isTypingSpace(document.activeElement))) return
        const hovered = point && meta.windows.find((w) => inside(point.x * meta.scale, point.y * meta.scale, w))
        const region = point ? (hovered && toCss(hovered, meta.scale)) : snap
        const rect = stage === 'selected' ? sel : stage === 'idle' ? region ?? { x: 0, y: 0, w: meta.width / meta.scale, h: meta.height / meta.scale } : null
        if (rect) window.lens.passthrough(rect)
      }, HOLD_MS)
    }
    const down = (e: KeyboardEvent) => {
      if (e.key !== ' ') return cancel()
      const { stage } = live.current
      if ((stage !== 'idle' && stage !== 'selected') || isTypingSpace(e.target as Element)) return
      if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return
      e.preventDefault()
      arm()
    }
    const up = (e: KeyboardEvent) => {
      if (e.key !== ' ') return
      cancel()
    }
    const offHold = window.lens.onSpaceHold(arm)
    const blur = () => { if (!nativeHold) cancel() }
    // 捕获阶段：回复框会拦下大部分按键，这里也要看到
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', blur)
    return () => {
      cancel()
      offHold()
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', blur)
    }
  }, [])

  // 有选区时按住 Alt：显示原文、暂停翻译，松开恢复译文并接着显示；按着 Alt 双击复制原图
  useEffect(() => {
    if (stage !== 'selected') return
    let timer = 0
    const cancel = () => {
      clearTimeout(timer)
      timer = 0
    }
    const down = (e: KeyboardEvent) => {
      if (e.key !== 'Alt') return cancel()
      if (e.repeat || timer || e.ctrlKey || e.shiftKey || e.metaKey) return
      // 在输入框里打字时 Alt 常用来切输入法
      if ((e.target as HTMLElement).closest?.('input, textarea')) return
      timer = window.setTimeout(() => {
        timer = 0
        if (drag.current) return
        held.current ??= []
        setAltPeek(true)
      }, HOLD_MS)
    }
    const up = (e: KeyboardEvent) => {
      if (e.key !== 'Alt') return
      cancel()
      endAlt()
    }
    // 切走（Alt+Tab 之类）收不到 keyup，当作松开
    const blur = () => {
      cancel()
      endAlt()
    }
    // 捕获阶段：回复框会拦下大部分按键，这里也要看到，好及时取消
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', blur)
    return () => {
      cancel()
      endAlt()
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', blur)
    }
  }, [stage, endAlt])

  // ------------------------------------------------------------ 布局
  const tbPos = useMemo(() => {
    if (!sel) return null
    const gap = 10
    let x = sel.x + sel.w - tbSize.w
    x = Math.max(8, Math.min(vw - tbSize.w - 8, x))
    let y = sel.y + sel.h + gap
    let up = false
    if (y + tbSize.h > vh - 8) {
      y = sel.y - tbSize.h - gap
      up = true
      if (y < 8) {
        y = sel.y + sel.h - tbSize.h - gap
        up = true
      }
    }
    // 语言面板向哪边展开：工具条在下方且下方空间不足时向上
    const pickerUp = up || y + tbSize.h + 330 > vh
    return { x, y, pickerUp }
  }, [sel, tbSize, vw, vh])

  const working = phase === 'ocr' || phase === 'translating'
  const maskRect = stage === 'idle' ? snap : sel
  const scrollRect = passing && (sel ?? scrollSelection.current)
  const showToolbar = stage === 'selected' && !adjusting && !capturing && tbPos
  const hasToolbar = Boolean(showToolbar)

  useLayoutEffect(() => {
    if (!hasToolbar) return
    const el = toolbarRef.current
    if (!el) return
    const sync = () => {
      const w = el.offsetWidth
      const h = el.offsetHeight
      setTbSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasToolbar])

  useLayoutEffect(() => {
    const el = replyRef.current
    if (!el) return
    const sync = () => {
      const h = el.offsetHeight
      setRpH((prev) => (prev === h ? prev : h))
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [replyOpen, quickHere, shown, stage, adjusting, capturing])

  const rpPos = useMemo(() => (sel && tbPos ? replyPlace(sel, tbPos, tbSize, Math.max(rpH, RP_RESERVE), vw, vh) : null), [sel, tbPos, tbSize, rpH, vw, vh])
  const quickOrigin = useMemo(() => quickDragged ?? initialQuickOrigin(quickCursor, qArea), [quickDragged, quickCursor, qArea])
  const quickPos = useMemo(() => resolveQuickLayout(quickOrigin, rpH, vw, vh, qArea), [quickOrigin, rpH, vw, vh, qArea])
  const showReply = !!showToolbar && replyOpen && !!rpPos
  const s = scale
  const tbStyle = useMemo(() => (tbPos ? { left: tbPos.x, top: tbPos.y } : { left: 0, top: 0 }), [tbPos?.x, tbPos?.y])
  const openSettingsCb = useCallback(() => window.lens.openSettings(), [])
  const closeOverlayCb = useCallback(() => window.lens.close(), [])
  const toggleToolbarReply = useCallback(() => toggleReply(), [toggleReply])

  // 按住 Alt 时的说明条：放在选区上方或下方，和工具条错开；都放不下就贴在选区里顶部
  const showAltChip = altPeek && stage === 'selected' && !adjusting && !capturing && !!sel

  // 原位覆盖时切换原文 / 译文：和译文从上到下依次切换同步，选区上扫过一道光
  const viewOriginal = altPeek
  const lastView = useRef(viewOriginal)
  useEffect(() => {
    if (lastView.current === viewOriginal) return
    lastView.current = viewOriginal
    if (mode === 'overlay' && blocks.some((b) => !b.keep)) setSweepN((n) => n + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewOriginal])
  useLayoutEffect(() => {
    if (showAltChip && altChipRef.current) setAltChipW(altChipRef.current.offsetWidth)
  }, [showAltChip, phase])
  const altChipPos = useMemo(() => {
    if (!sel) return null
    const H = 30
    const g = 8
    const m = 6
    const tbAbove = !!tbPos && tbPos.y + tbSize.h <= sel.y + 1
    const tbBelow = !!tbPos && tbPos.y >= sel.y + sel.h - 1
    let top = sel.y + g
    if (!tbAbove && sel.y - g - H >= m) top = sel.y - g - H
    else if (!tbBelow && sel.y + sel.h + g + H <= vh - m) top = sel.y + sel.h + g
    return { left: Math.max(m, Math.min(vw - altChipW - m, sel.x)), top }
  }, [sel, tbPos, tbSize.h, altChipW, vw, vh])

  // 悬停原文提示
  useEffect(() => {
    if (!hoverKey || mode !== 'overlay') {
      setTipKey(null)
      return
    }
    const t = setTimeout(() => setTipKey(hoverKey), 420)
    return () => clearTimeout(t)
  }, [hoverKey, mode])
  const tipBlock = tipKey ? blocks.find((b) => b.key === tipKey) : null
  const tipRect = tipBlock && sel ? blockCss(tipBlock, lines, s, sel) : null
  const hoverBlock = hoverKey && mode === 'side' ? blocks.find((b) => b.key === hoverKey) : null
  const hoverRect = hoverBlock && sel ? blockCss(hoverBlock, lines, s, sel) : null
  const showMask = shown && (dimmed || stage !== 'idle')

  return (
    <div
      className={`overlay stage-${stage}${shown ? ' is-shown' : ''}${capturing ? ' capturing' : ''}${passing ? ' passing' : ''}`}
      onMouseDown={onMouseDown}
      onContextMenu={onContextMenu}
      onDoubleClick={onDoubleClick}
    >
      <canvas ref={canvas} className="bg" />
      {scrollRect && (
        <div className="scroll-outline" style={{ left: scrollRect.x, top: scrollRect.y, width: scrollRect.w, height: scrollRect.h }} />
      )}

      {/* 遮罩：选区/窗口之外压暗；双击观察期内保持 0 透明（原亮度定格 + 十字准星就绪），避免连按两下闪黑屏 */}
      {stage !== 'quick' && (
        <motion.div
          className="mask"
          initial={false}
          animate={
            maskRect
              ? { left: maskRect.x, top: maskRect.y, width: maskRect.w, height: maskRect.h, opacity: showMask ? 1 : 0 }
              : { left: vw / 2, top: vh / 2, width: 0, height: 0, opacity: showMask ? 1 : 0 }
          }
          transition={
            stage === 'drawing' || drag.current?.kind === 'move' || drag.current?.kind === 'resize'
              ? { duration: 0 }
              : { type: 'spring', stiffness: 520, damping: 42, opacity: { duration: 0.14 } }
          }
        />
      )}

      {/* 窗口吸附高亮 */}
      <AnimatePresence>
        {stage === 'idle' && snap && shown && dimmed && (
          <motion.div
            className="snap"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, left: snap.x, top: snap.y, width: snap.w, height: snap.h }}
            exit={{ opacity: 0 }}
            transition={{ type: 'spring', stiffness: 520, damping: 42, opacity: { duration: 0.14 } }}
          />
        )}
      </AnimatePresence>

      {sel && stage === 'selected' && !adjusting && (
        <div className="sel-hit" style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h }} />
      )}

      {/* 原位覆盖译文 */}
      {sel && mode === 'overlay' && stage === 'selected' && !adjusting && (
        <div className="layer-host" style={{ left: selPhys.current.x / s, top: selPhys.current.y / s }}>
          <TranslationLayer
            lines={lines}
            blocks={blocks}
            colors={colors}
            scale={s}
            width={selPhys.current.w / s}
            height={selPhys.current.h / s}
            targetLang={target}
            peek={altPeek}
            pending={altPeek ? null : pending}
            hoverKey={capturing ? null : hoverKey}
            onHover={setHoverKey}
          />
        </div>
      )}

      {/* 并排对照：在选区旁边复刻一份 */}
      <AnimatePresence>
        {sel && panel && stage === 'selected' && !adjusting && (
          <SidePanel
            key="side"
            panel={panel}
            sel={sel}
            phys={selPhys.current}
            source={canvas.current}
            version={frameNo}
            capturing={capturing}
          >
            <TranslationLayer
              lines={lines}
              blocks={blocks}
              colors={colors}
              scale={s}
              width={selPhys.current.w / s}
              height={selPhys.current.h / s}
              targetLang={target}
              peek={altPeek}
              pending={altPeek ? null : pending}
              hoverKey={capturing ? null : hoverKey}
              onHover={setHoverKey}
            />
          </SidePanel>
        )}
      </AnimatePresence>
      {sweepN > 0 && sel && mode === 'overlay' && stage === 'selected' && !adjusting && !capturing && (
        <div className="peek-sweep" style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h }}>
          <motion.div
            key={sweepN}
            className="peek-sweep-line"
            initial={{ y: 0, opacity: 1 }}
            animate={{ y: sel.h + 40, opacity: [1, 1, 0] }}
            transition={{ duration: Math.min(0.42, 0.26 + sel.h / 4000), ease: [0.4, 0, 0.2, 1], opacity: { times: [0, 0.7, 1] } }}
          />
        </div>
      )}
      {hoverRect && !capturing && <div className="hover-outline" style={{ left: hoverRect.x - 3, top: hoverRect.y - 3, width: hoverRect.w + 6, height: hoverRect.h + 6 }} />}

      {/* 选区框 */}
      {sel && (stage === 'drawing' || stage === 'selected') && !capturing && (
        <div className={`sel-frame${phase === 'translating' ? ' working' : ''}${working && altPeek ? ' paused' : ''}${phase === 'done' && !recognized ? ' done' : ''}`} style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h }}>
          <div className="sel-glow" />
          {stage === 'selected' && EDGES.map((ed) => <div key={ed} className={`handle h-${ed}`} data-edge={ed} />)}
        </div>
      )}

      {/* 尺寸 */}
      <AnimatePresence>
        {sel && (stage === 'drawing' || adjusting) && (
          <motion.div
            className="size-chip"
            style={{ left: sel.x, top: sel.y - 30 < 4 ? sel.y + 6 : sel.y - 30 }}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            {Math.round(sel.w * s)} × {Math.round(sel.h * s)}
          </motion.div>
        )}
      </AnimatePresence>

      {/* 原文提示 */}
      <AnimatePresence>
        {tipBlock && tipRect && !altPeek && !capturing && (
          <motion.div
            key={tipBlock.key}
            className="orig-tip"
            style={tipPos(tipRect, vw, vh)}
            initial={{ opacity: 0, y: 4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.1 } }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="orig-label">{i.t('ov.origLabel')}</div>
            <div className="orig-text">{tipBlock.source}</div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 按住 Alt：看原文 */}
      <AnimatePresence>
        {showAltChip && altChipPos && (
          <motion.div
            ref={altChipRef}
            className="alt-chip"
            style={altChipPos}
            initial={{ opacity: 0, y: 4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.12 } }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <span className="alt-badge">{working ? i.t('ov.altPaused') : i.t('ov.altOriginal')}</span>
            <span>{i.t('ov.altCopy')}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 工具条 */}
      <AnimatePresence>
        {showToolbar && (
          <Toolbar
            ref={toolbarRef}
            style={tbStyle}
            phase={phase}
            recognized={recognized}
            error={error}
            target={target}
            autoTranslate={autoTranslate}
            autoTranslateBusy={autoTranslateBusy}
            progress={progress}
            mode={mode}
            paused={altPeek}
            pickerUp={tbPos!.pickerUp}
            onTarget={changeTarget}
            onAutoTranslate={changeAutoTranslate}
            onMode={changeMode}
            onCopy={copyAll}
            onCopySource={copyOriginal}
            onCopyImage={copyImage}
            onPin={pin}
            onLive={startLive}
            onSave={saveImage}
            onRetry={retry}
            onSettings={openSettingsCb}
            onClose={closeOverlayCb}
            reply={replyOpen}
            onReply={toggleToolbarReply}
          />
        )}
      </AnimatePresence>

      {/* 快速输入翻译 */}
      <AnimatePresence>
        {stage === 'quick' && quickHere && shown && (
          <ReplyComposer
            key="quick"
            ref={replyRef}
            quick
            draggable
            dragging={quickDragging}
            onDragStart={startQuickDrag}
            style={quickPos.style}
            menuUp={quickPos.menuUp}
            peer={null}
            context=""
            tone={replyTone}
            draft={quickDraft}
            onTone={changeTone}
            onCollapse={() => window.lens.close()}
            onExit={() => window.lens.close()}
            onCopied={(close) => {
              if (close) window.lens.close()
            }}
          />
        )}
      </AnimatePresence>

      {/* 回复助手 */}
      <AnimatePresence>
        {showReply && (
          <ReplyComposer
            key="reply"
            ref={replyRef}
            style={rpPos!.style}
            menuUp={rpPos!.menuUp}
            peer={lang}
            context={replyContext}
            tone={replyTone}
            draft={replyDraft}
            pick={replyPick}
            onTone={changeTone}
            onCollapse={() => {
              replyDismissed.current = true
              setReplyOpen(false)
            }}
            onExit={() => window.lens.close()}
            onCopied={(close) => {
              if (close) window.lens.close()
            }}
          />
        )}
      </AnimatePresence>

      {/* 顶部提示 */}
      <AnimatePresence>
        {stage === 'idle' && shown && dimmed && (
          <motion.div
            className="hint"
            initial={{ opacity: 0, y: -10, x: '-50%' }}
            animate={{ opacity: 1, y: 0, x: '-50%' }}
            exit={{ opacity: 0, y: -8, x: '-50%', transition: { duration: 0.15 } }}
            transition={{ delay: 0.02, type: 'spring', stiffness: 420, damping: 32 }}
          >
            <span className="hint-mark" />
            <span>{i.t('ov.hintDrag')}</span>
            <span className="hint-dot" />
            <span>{i.t('ov.hintClick')}</span>
            <span className="hint-dot" />
            <span>{i.rich('ov.hintPass', { k: <kbd>Space</kbd> })}</span>
            <span className="hint-dot hint-quick" />
            <span className="hint-quick">{i.rich('ov.hintQuick', { k: <kbd>{acceleratorLabel(hotkey, isMac ? 'darwin' : 'win32', i.lang)}</kbd> })}</span>
            <span className="hint-dot" />
            <span>{i.rich('ov.hintExit', { k: <kbd>Esc</kbd> })}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 提示 toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.id}
            className="toast"
            style={toastPos(sel, tbPos, tbSize, vw, showReply)}
            initial={{ opacity: 0, y: 8, scale: 0.94, x: '-50%' }}
            animate={{ opacity: 1, y: 0, scale: 1, x: '-50%' }}
            exit={{ opacity: 0, y: -6, x: '-50%', transition: { duration: 0.15 } }}
            transition={{ type: 'spring', stiffness: 560, damping: 30 }}
          >
            <span className="toast-check" />
            {toast.text}
          </motion.div>
        )}
      </AnimatePresence>
      <span className="sr-only">{acceleratorLabel(hotkey, isMac ? 'darwin' : 'win32', i.lang)}</span>
    </div>
  )
}

// ------------------------------------------------------------ 并排面板
function SidePanel({
  panel,
  sel,
  phys,
  source,
  version,
  capturing,
  children
}: {
  panel: { x: number; y: number; s: number; from: 'right' | 'left' | 'below' | 'above' }
  sel: Rect
  phys: Rect
  source: HTMLCanvasElement | null
  /** 截图换了（按住空格回来）要重画 */
  version: number
  capturing: boolean
  children: React.ReactNode
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const c = ref.current
    if (!c || !source) return
    c.width = phys.w
    c.height = phys.h
    c.getContext('2d')!.drawImage(source, phys.x, phys.y, phys.w, phys.h, 0, 0, phys.w, phys.h)
  }, [source, version, phys.x, phys.y, phys.w, phys.h])
  const off = { right: { x: -16, y: 0 }, left: { x: 16, y: 0 }, below: { x: 0, y: -16 }, above: { x: 0, y: 16 } }[panel.from]
  return (
    <motion.div
      className={`side-panel${capturing ? ' capturing' : ''}`}
      style={{ left: panel.x, top: panel.y, width: sel.w * panel.s, height: sel.h * panel.s }}
      initial={{ opacity: 0, x: off.x, y: off.y, scale: 0.97 }}
      animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.12 } }}
      transition={{ type: 'spring', stiffness: 380, damping: 32 }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="side-inner" style={{ width: sel.w, height: sel.h, transform: `scale(${panel.s})` }}>
        <canvas ref={ref} className="side-bg" style={{ width: sel.w, height: sel.h }} />
        {children}
      </div>
    </motion.div>
  )
}

// ------------------------------------------------------------ 几何工具
function inside(x: number, y: number, r: Rect) {
  return x >= r.x && y >= r.y && x <= r.x + r.w && y <= r.y + r.h
}

function isTypingSpace(el: Element | null) {
  return el instanceof HTMLInputElement || (el instanceof HTMLTextAreaElement && !!el.value)
}

function norm(x0: number, y0: number, x1: number, y1: number): Rect {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) }
}

function clampRect(r: Rect, vw: number, vh: number): Rect {
  const x = Math.max(0, r.x)
  const y = Math.max(0, r.y)
  return { x, y, w: Math.min(vw - x, r.w - (x - r.x)), h: Math.min(vh - y, r.h - (y - r.y)) }
}

function toCss(r: Rect, s: number): Rect {
  return { x: r.x / s, y: r.y / s, w: r.w / s, h: r.h / s }
}

/** 两帧截图在选区（物理像素）里是否一样；仅用穿透前拍下的选区小图与新帧比对，零星几个像素的变化不算 */
function sameCropRegion(crop: { rect: Rect; data: Uint8ClampedArray }, nextPx: Uint8Array, width: number, height: number) {
  const r = crop.rect
  if (r.x < 0 || r.y < 0 || r.x + r.w > width || r.y + r.h > height) return false
  if (nextPx.length !== width * height * 4) return false
  const a = crop.data
  let diff = 0
  let ai = 0
  for (let y = r.y; y < r.y + r.h; y++) {
    let bi = (y * width + r.x) * 4
    const end = bi + r.w * 4
    for (; bi < end; bi += 4, ai += 4) {
      if (Math.abs(a[ai] - nextPx[bi]) + Math.abs(a[ai + 1] - nextPx[bi + 1]) + Math.abs(a[ai + 2] - nextPx[bi + 2]) > 48 && ++diff > SAME_LIMIT) {
        return false
      }
    }
  }
  return true
}

function sameRect(a: Rect | null, b: Rect | null) {
  if (!a || !b) return a === b
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
}

function union(rs: Rect[]): Rect {
  const x0 = Math.min(...rs.map((r) => r.x))
  const y0 = Math.min(...rs.map((r) => r.y))
  const x1 = Math.max(...rs.map((r) => r.x + r.w))
  const y1 = Math.max(...rs.map((r) => r.y + r.h))
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function resize(r: Rect, edge: Edge, dx: number, dy: number): Rect {
  let { x, y, w, h } = r
  if (edge.includes('w')) {
    x += dx
    w -= dx
  }
  if (edge.includes('e')) w += dx
  if (edge.includes('n')) {
    y += dy
    h -= dy
  }
  if (edge.includes('s')) h += dy
  if (w < 0) {
    x += w
    w = -w
  }
  if (h < 0) {
    y += h
    h = -h
  }
  return { x, y, w: Math.max(MIN_SIZE, w), h: Math.max(MIN_SIZE, h) }
}

function blockCss(b: TranslatedBlock, lines: OcrLine[], s: number, sel: Rect): Rect | null {
  const ls = lines.filter((l) => b.lineIds.includes(l.id))
  if (!ls.length) return null
  const u = union(ls.map((l) => l.box))
  return { x: sel.x + u.x / s, y: sel.y + u.y / s, w: u.w / s, h: u.h / s }
}

function tipPos(r: Rect, vw: number, vh: number): React.CSSProperties {
  const w = Math.min(420, Math.max(220, r.w))
  const left = Math.max(8, Math.min(vw - w - 8, r.x))
  if (r.y > 90) return { left, bottom: vh - r.y + 8, maxWidth: w }
  return { left, top: Math.min(vh - 60, r.y + r.h + 8), maxWidth: w }
}

function sidePanel(sel: Rect, vw: number, vh: number, tbH: number) {
  const gap = 14
  const m = 8
  const opts: { x: number; y: number; s: number; from: 'right' | 'left' | 'below' | 'above' }[] = []
  const fitS = (aw: number, ah: number) => Math.min(1, aw / sel.w, ah / sel.h)
  // 右
  {
    const s = fitS(vw - (sel.x + sel.w + gap) - m, vh - 2 * m)
    opts.push({ x: sel.x + sel.w + gap, y: Math.max(m, Math.min(vh - sel.h * s - m, sel.y)), s, from: 'right' })
  }
  // 左
  {
    const s = fitS(sel.x - gap - m, vh - 2 * m)
    opts.push({ x: sel.x - gap - sel.w * s, y: Math.max(m, Math.min(vh - sel.h * s - m, sel.y)), s, from: 'left' })
  }
  // 下（留出工具条）
  {
    const top = sel.y + sel.h + gap + tbH + gap
    const s = fitS(vw - 2 * m, vh - top - m)
    opts.push({ x: Math.max(m, Math.min(vw - sel.w * s - m, sel.x)), y: top, s, from: 'below' })
  }
  // 上
  {
    const s = fitS(vw - 2 * m, sel.y - gap - m)
    opts.push({ x: Math.max(m, Math.min(vw - sel.w * s - m, sel.x)), y: sel.y - gap - sel.h * s, s, from: 'above' })
  }
  const best = opts.filter((o) => o.s > 0).sort((a, b) => b.s - a.s)[0]
  return best && best.s >= 0.3 ? best : null
}

function toastPos(sel: Rect | null, tb: { x: number; y: number } | null, tbSize: { w: number; h: number }, vw: number, reply: boolean): React.CSSProperties {
  if (tb) {
    // 工具条在选区下方时 toast 放在工具条下面；回复框占了那个位置就换到另一侧
    const below = !!sel && tb.y > sel.y
    return { left: Math.min(vw - 120, tb.x + tbSize.w / 2), top: below !== reply ? tb.y + tbSize.h + 10 : tb.y - 44 }
  }
  return { left: vw / 2, top: 24 }
}

/**
 * 回复框的位置：优先贴着工具条（不挡选区），其次放在选区上/下方、左右两侧，都放不下才压在选区上。
 * 向上展开的位置用 bottom 定位，内容变长时向上长，不会跳位。
 */
function replyPlace(sel: Rect, tb: { x: number; y: number }, tbSize: { w: number; h: number }, H: number, vw: number, vh: number) {
  const g = 8
  const m = 8
  const W = Math.min(RP_W, vw - 2 * m)
  const x = Math.max(m, Math.min(vw - W - m, tb.x + tbSize.w - W))
  const tbAbove = tb.y + tbSize.h <= sel.y + 1
  const tbBelow = tb.y >= sel.y + sel.h - 1
  const down = (top: number, left = x) => ({ style: { left, top, width: W }, top })
  const up = (bottomY: number, left = x) => ({ style: { left, bottom: vh - bottomY, width: W }, top: bottomY - H })
  const fitsDown = (top: number) => top + H <= vh - m
  const fitsUp = (bottomY: number) => bottomY - H >= m

  let pick: { style: React.CSSProperties; top: number } | null = null
  const tbBottom = tb.y + tbSize.h + g
  if (tbBelow && fitsDown(tbBottom)) pick = down(tbBottom)
  else if (tbAbove && fitsUp(tb.y - g)) pick = up(tb.y - g)
  else if (fitsUp(sel.y - g) && !tbAbove) pick = up(sel.y - g)
  else if (fitsDown(sel.y + sel.h + g) && !tbBelow) pick = down(sel.y + sel.h + g)
  else {
    // 选区很高（比如整个聊天窗口）：放在左右两侧，和选区底部（输入框附近）对齐
    const bottomY = Math.min(vh - m, Math.max(H + m, sel.y + sel.h))
    if (vw - (sel.x + sel.w) - g - m >= W) pick = up(bottomY, sel.x + sel.w + g)
    else if (sel.x - g - m >= W) pick = up(bottomY, sel.x - g - W)
    else pick = tb.y > vh / 2 ? up(Math.max(H + m, tb.y - g)) : down(Math.min(vh - m - H, tbBottom))
  }
  // 语言菜单（约 300px）默认从标题栏向下展开，放不下时向上
  const menuUp = pick.top + 340 > vh - m && pick.top - 300 > m
  return { style: pick.style, menuUp }
}
