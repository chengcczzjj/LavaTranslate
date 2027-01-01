import {
  Captions,
  Check,
  ChevronDown,
  Gauge,
  Layers,
  Lock,
  LockOpen,
  Minus,
  Pause,
  Play,
  Plus,
  X
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  LANGUAGES,
  type BlockColors,
  type LiveRenderUpdate,
  type LiveResizeEdge,
  type LiveSessionState
} from '@shared/types'
import { sampleColors } from '../lib/colors'
import { isRtl } from '../lib/fit'
import { useI18n } from '../lib/i18n'
import { estimateLiveOverlayStyle } from './overlay-style'

const ALL_EDGES: LiveResizeEdge[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
const SUB_EDGES: LiveResizeEdge[] = ['w', 'e']
const PILL_DRAG_THRESHOLD_PX = 5

export function LiveApp() {
  const role = useMemo(() => new URLSearchParams(window.location.search).get('role') ?? 'view', [])
  return role === 'pill' ? <LivePill /> : <LiveView />
}

// ==================================================================
// 渲染窗（监控选区框 + 选区等字号完整覆盖层 / 分离式悬浮字幕条）
// ==================================================================
function LiveView() {
  const { t } = useI18n()
  const [state, setState] = useState<LiveSessionState | null>(null)
  const [render, setRender] = useState<LiveRenderUpdate | null>(null)
  const [flashing, setFlashing] = useState(false)
  const [welcomeHint, setWelcomeHint] = useState(false)
  const subRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const lastOverlayFontRef = useRef<{ sessionId: number; fontSize: number }>({ sessionId: -1, fontSize: 20 })
  const colorsCache = useRef<{ sessionId: number; key: string; map: Record<number, BlockColors> }>({
    sessionId: -1,
    key: '',
    map: {}
  })
  const prevLockState = useRef<{ sid: number; locked: boolean }>({ sid: -1, locked: false })

  useEffect(() => {
    const offState = window.lens.onLiveState((next) => {
      setState(next)
      const prev = prevLockState.current
      if (next.sessionId !== prev.sid) {
        prevLockState.current = { sid: next.sessionId, locked: next.locked }
        setFlashing(true)
        setWelcomeHint(true)
      } else if (next.locked && !prev.locked) {
        prevLockState.current = { sid: next.sessionId, locked: true }
        setFlashing(true)
      } else {
        prevLockState.current = { sid: next.sessionId, locked: next.locked }
      }
    })
    const offRender = window.lens.onLiveRender((upd) => {
      setRender(upd)
      if (upd.translatedText || upd.blocks.length) {
        setWelcomeHint(false)
      }
    })
    const offReset = window.lens.onLiveReset(() => {
      setState(null)
      setRender(null)
      colorsCache.current = { sessionId: -1, key: '', map: {} }
      lastOverlayFontRef.current = { sessionId: -1, fontSize: 20 }
    })
    window.lens.liveReady()
    return () => {
      offState()
      offRender()
      offReset()
    }
  }, [])

  useEffect(() => {
    if (!flashing) return
    const timer = setTimeout(() => setFlashing(false), 1250)
    return () => clearTimeout(timer)
  }, [flashing, state?.sessionId])

  useEffect(() => {
    if (!welcomeHint) return
    const timer = setTimeout(() => setWelcomeHint(false), 2600)
    return () => clearTimeout(timer)
  }, [welcomeHint, state?.sessionId])

  useEffect(() => {
    const end = () => window.lens.livePointerEnd()
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    window.addEventListener('mouseup', end)
    window.addEventListener('blur', end)
    return () => {
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('mouseup', end)
      window.removeEventListener('blur', end)
    }
  }, [])

  const colors = useMemo((): Record<number, BlockColors> => {
    if (!render || !render.lines.length) return {}
    if (render.presetColors && Object.keys(render.presetColors).length > 0) {
      colorsCache.current = { sessionId: render.sessionId, key: 'preset', map: render.presetColors }
      return render.presetColors
    }
    if (render.pixels && render.pixelWidth && render.pixelHeight && render.pixels.byteLength >= render.pixelWidth * render.pixelHeight * 4) {
      const lineKey = render.lines.map((l) => `${l.id}:${l.box.x},${l.box.y},${l.box.w},${l.box.h}`).join('|')
      if (colorsCache.current.sessionId === render.sessionId && colorsCache.current.key === lineKey) {
        return colorsCache.current.map
      }
      const W = render.pixelWidth
      const H = render.pixelHeight
      const px = render.pixels
      const cs: Record<number, BlockColors> = {}
      for (const l of render.lines) {
        cs[l.id] = sampleColors(px, W, H, l.box, l.box.h)
      }
      colorsCache.current = { sessionId: render.sessionId, key: lineKey, map: cs }
      return cs
    }
    if (colorsCache.current.sessionId === render.sessionId && Object.keys(colorsCache.current.map).length > 0) {
      return colorsCache.current.map
    }
    const fallback: Record<number, BlockColors> = {}
    for (const l of render.lines) {
      fallback[l.id] = {
        bg: '#16161e',
        fg: '#f4f4f8',
        bold: false,
        center: false,
        right: false,
        freeL: 0,
        freeR: 0,
        inkTop: [],
        inkBot: []
      }
    }
    return fallback
  }, [render])

  const activeRender = state && render && render.sessionId === state.sessionId ? render : null

  const overlayText = useMemo(() => {
    if (!activeRender) return ''
    if (activeRender.translatedText && activeRender.translatedText.trim()) {
      return activeRender.translatedText.trim()
    }
    return activeRender.blocks
      .filter((b) => !b.keep && b.translation && b.translation.trim())
      .map((b) => b.translation.trim())
      .join('\n')
  }, [activeRender])

  const overlayParagraphs = useMemo(
    () => (overlayText ? overlayText.split(/\n+/).filter((p) => p.trim().length > 0) : []),
    [overlayText]
  )

  const overlayStyle = useMemo(() => {
    const sid = state?.sessionId ?? -1
    const fallbackFs =
      lastOverlayFontRef.current.sessionId === sid
        ? lastOverlayFontRef.current.fontSize
        : (state?.fontSize ?? 20)
    const st = estimateLiveOverlayStyle({
      lines: activeRender?.lines ?? [],
      colors,
      scale: activeRender?.scale || 1,
      targetLang: state?.targetLang ?? 'zh-Hans',
      regionWidthCss: state?.region.w ?? 360,
      paragraphCount: overlayParagraphs.length || 1,
      fallbackFontSize: fallbackFs
    })
    if (activeRender && activeRender.lines.length > 0) {
      lastOverlayFontRef.current = { sessionId: sid, fontSize: st.fontSize }
    }
    return st
  }, [activeRender, colors, state?.sessionId, state?.targetLang, state?.region.w, state?.fontSize, overlayParagraphs.length])

  // 分离式字幕条与覆盖模式完整卡片均实时上报实际高度，防止同字号多行长译文被透明窗口边界截断
  useLayoutEffect(() => {
    if (!state) return
    const el = state.mode === 'detached' ? subRef.current : overlayRef.current
    if (!el) return
    let lastH = 0
    const sync = () => {
      const h = Math.ceil(el.getBoundingClientRect().height || el.offsetHeight)
      if (h > 0 && Math.abs(h - lastH) >= 2) {
        lastH = h
        window.lens.liveSubtitleHeight(h)
      }
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [
    state?.sessionId,
    state?.mode,
    state?.bilingual,
    state?.fontSize,
    state?.region.w,
    state?.region.h,
    state?.error,
    overlayText,
    overlayStyle.fontSize,
    render?.seq
  ])

  if (!state) return null

  const regLeft = state.region.x - state.viewBounds.x
  const regTop = state.region.y - state.viewBounds.y
  const ovRect = state.overlayRect ?? state.region
  const ovLeft = ovRect.x - state.viewBounds.x
  const ovTop = ovRect.y - state.viewBounds.y
  const subLeft = state.subtitle.x - state.viewBounds.x
  const subTop = state.subtitle.y - state.viewBounds.y

  const showOverlayBox = state.mode === 'overlay' && (overlayParagraphs.length > 0 || Boolean(state.error))
  // 锁定态下鼠标悬停小锁胶囊或按住小锁拖拽移动时，实时亮起橙色虚线框标示翻译选区范围
  const showDashedPreview = state.locked && Boolean(state.pillHovered || state.dragging)
  const showCorners = state.locked && !showDashedPreview && !(showOverlayBox && !flashing)
  const rtl = isRtl(state.targetLang)

  const hasSubText = !!activeRender && Boolean(activeRender.translatedText.trim())
  const showSubHint = !hasSubText && !state.error && (!state.locked || state.paused || welcomeHint || showDashedPreview)
  const hideLockedEmptySub = state.locked && !hasSubText && !state.error && !showSubHint

  return (
    <div className="live-view-root">
      {/* 1a. 覆盖区域模式：识别原文字号，以同等字号直接覆盖选区并完整展示全部译文（不缩放挤压、不省略截断） */}
      {showOverlayBox && (
        <div
          ref={overlayRef}
          className={`live-overlay-box ${overlayStyle.isDarkBg ? 'is-dark' : 'is-light'}`}
          dir={rtl ? 'rtl' : 'ltr'}
          style={{
            left: ovLeft,
            top: ovTop,
            width: state.region.w,
            minHeight: state.region.h,
            backgroundColor: overlayStyle.bg,
            color: overlayStyle.fg,
            fontFamily: overlayStyle.family,
            fontSize: overlayStyle.fontSize,
            fontWeight: overlayStyle.weight,
            textAlign: overlayStyle.align
          }}
        >
          {state.error ? (
            <div className="live-sub-error">{state.error}</div>
          ) : (
            overlayParagraphs.map((para, idx) => {
              const isLast = idx === overlayParagraphs.length - 1
              return (
                <div key={idx} className="live-overlay-para">
                  {para}
                  {isLast && activeRender?.streaming && <span className="live-sub-cursor" aria-hidden="true" />}
                </div>
              )
            })
          )}
        </div>
      )}

      {/* 1b. 监控选区框（角标、悬停虚线框与解锁缩放手柄始终位于覆盖层上方） */}
      <div
        className={`live-region ${state.locked ? 'is-locked' : 'is-unlocked'}${showDashedPreview ? ' is-preview' : ''}${flashing ? ' is-flashing' : ''}`}
        style={{ left: regLeft, top: regTop, width: state.region.w, height: state.region.h }}
        onPointerDown={(e) => {
          if (state.locked || e.button !== 0 || (e.target as HTMLElement).closest('.live-handle')) return
          e.preventDefault()
          try {
            e.currentTarget.setPointerCapture(e.pointerId)
          } catch {
            /* 忽略 */
          }
          window.lens.livePointerBegin({ kind: 'move', target: 'region' })
        }}
        onPointerUp={() => window.lens.livePointerEnd()}
        onPointerCancel={() => window.lens.livePointerEnd()}
        onDoubleClick={(e) => {
          if (state.locked) return
          e.preventDefault()
          window.lens.livePatch({ locked: true })
        }}
      >
        {showCorners && (
          <>
            <span className="live-corner nw" />
            <span className="live-corner ne" />
            <span className="live-corner sw" />
            <span className="live-corner se" />
          </>
        )}

        {!state.locked && <div className="live-region-badge">{t('live.regionHint')}</div>}

        {!state.locked &&
          ALL_EDGES.map((edge) => (
            <div
              key={edge}
              className={`live-handle ${edge}`}
              onPointerDown={(e) => {
                if (e.button !== 0) return
                e.preventDefault()
                e.stopPropagation()
                try {
                  e.currentTarget.setPointerCapture(e.pointerId)
                } catch {
                  /* 忽略 */
                }
                window.lens.livePointerBegin({ kind: 'resize', target: 'region', edge })
              }}
              onPointerUp={() => window.lens.livePointerEnd()}
              onPointerCancel={() => window.lens.livePointerEnd()}
            />
          ))}
      </div>

      {/* 2. 分离式悬浮字幕条 */}
      {state.mode === 'detached' && (
        <div
          ref={subRef}
          className={`live-subtitle ${state.locked ? 'is-locked' : 'is-unlocked'}${hideLockedEmptySub ? ' is-empty-hidden' : ''}`}
          style={{ left: subLeft, top: subTop, width: state.subtitle.w }}
          onPointerDown={(e) => {
            if (state.locked || e.button !== 0 || (e.target as HTMLElement).closest('.live-handle')) return
            e.preventDefault()
            try {
              e.currentTarget.setPointerCapture(e.pointerId)
            } catch {
              /* 忽略 */
            }
            window.lens.livePointerBegin({ kind: 'move', target: 'subtitle' })
          }}
          onPointerUp={() => window.lens.livePointerEnd()}
          onPointerCancel={() => window.lens.livePointerEnd()}
          onDoubleClick={(e) => {
            if (state.locked) return
            e.preventDefault()
            window.lens.livePatch({ locked: true })
          }}
        >
          {state.error ? (
            <div className="live-sub-error">{state.error}</div>
          ) : hasSubText && activeRender ? (
            <>
              {state.bilingual && activeRender.sourceText && (
                <div className="live-sub-source" style={{ fontSize: Math.max(12, Math.round(state.fontSize * 0.74)) }}>
                  {activeRender.sourceText}
                </div>
              )}
              <div className="live-sub-target" dir={rtl ? 'rtl' : 'ltr'} style={{ fontSize: state.fontSize }}>
                {activeRender.translatedText}
                {activeRender.streaming && <span className="live-sub-cursor" aria-hidden="true" />}
              </div>
            </>
          ) : showSubHint ? (
            <div className="live-sub-hint">
              {!state.locked ? t('live.subtitleHint') : state.paused ? t('live.pausedBadge') : t('live.waiting')}
            </div>
          ) : null}

          {!state.locked &&
            SUB_EDGES.map((edge) => (
              <div
                key={edge}
                className={`live-handle ${edge}`}
                onPointerDown={(e) => {
                  if (e.button !== 0) return
                  e.preventDefault()
                  e.stopPropagation()
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId)
                  } catch {
                    /* 忽略 */
                  }
                  window.lens.livePointerBegin({ kind: 'resize', target: 'subtitle', edge })
                }}
                onPointerUp={() => window.lens.livePointerEnd()}
                onPointerCancel={() => window.lens.livePointerEnd()}
              />
            ))}
        </div>
      )}
    </div>
  )
}

// ==================================================================
// 迷你小锁控制胶囊窗（点击不抢焦点，悬停显示翻译选区虚线框，拖拽直接联动移动翻译区域）
// ==================================================================
function LivePill() {
  const i = useI18n()
  const { t } = i
  const [state, setState] = useState<LiveSessionState | null>(null)
  const [langOpen, setLangOpen] = useState(false)
  const measureRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const lastSize = useRef('')
  const dragState = useRef<{ id: number; sx: number; sy: number; active: boolean } | null>(null)
  const suppressLockClick = useRef(false)

  useEffect(() => {
    const offState = window.lens.onLiveState((next) => {
      setState(next)
      if (next.locked) setLangOpen(false)
    })
    const offReset = window.lens.onLiveReset(() => {
      setLangOpen(false)
      lastSize.current = ''
      dragState.current = null
      suppressLockClick.current = false
      setState(null)
    })
    window.lens.liveReady()
    return () => {
      offState()
      offReset()
    }
  }, [])

  const finishPillDrag = useCallback(() => {
    const cur = dragState.current
    dragState.current = null
    if (cur?.active) {
      window.lens.livePointerEnd()
      window.setTimeout(() => {
        suppressLockClick.current = false
      }, 60)
    }
  }, [])

  useEffect(() => {
    const onWinEnd = () => finishPillDrag()
    window.addEventListener('mouseup', onWinEnd)
    window.addEventListener('pointerup', onWinEnd)
    window.addEventListener('pointercancel', onWinEnd)
    window.addEventListener('blur', onWinEnd)
    return () => {
      window.removeEventListener('mouseup', onWinEnd)
      window.removeEventListener('pointerup', onWinEnd)
      window.removeEventListener('pointercancel', onWinEnd)
      window.removeEventListener('blur', onWinEnd)
    }
  }, [finishPillDrag])

  // 动态测量小锁胶囊（及展开的语言菜单）尺寸并同步给主进程调整窗口大小
  useLayoutEffect(() => {
    if (!state) return
    const el = measureRef.current
    if (!el) return
    const report = () => {
      const rect = el.getBoundingClientRect()
      const width = Math.ceil(rect.width || el.offsetWidth)
      const height = Math.ceil(rect.height || el.offsetHeight)
      const key = `${state.sessionId}:${state.locked ? 1 : 0}:${state.mode}:${langOpen ? 1 : 0}:${width}x${height}`
      if (width > 0 && height > 0 && key !== lastSize.current) {
        lastSize.current = key
        window.lens.livePillLayout({ width, height })
      }
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [state?.sessionId, state?.locked, state?.mode, state?.targetLang, langOpen])

  // Modern Web Guidance: 为尚不支持原生 focusgroup 的环境提供方向键单一 Tab 停靠回退
  useEffect(() => {
    const bar = barRef.current
    if (!bar || 'focusGroup' in HTMLElement.prototype) return
    const getItems = () => Array.from(bar.querySelectorAll<HTMLButtonElement>('button'))
    const initItems = getItems()
    initItems.forEach((b, idx) => {
      b.tabIndex = idx === 0 ? 0 : -1
    })
    const onFocusIn = (e: FocusEvent) => {
      const items = getItems()
      const target = e.target as HTMLButtonElement
      if (items.includes(target)) {
        items.forEach((b) => {
          b.tabIndex = b === target ? 0 : -1
        })
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const items = getItems()
      if (!items.length) return
      const cur = items.indexOf(document.activeElement as HTMLButtonElement)
      if (cur < 0) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      let next = -1
      if (e.key === 'ArrowRight') next = (cur + (rtl ? -1 : 1) + items.length) % items.length
      else if (e.key === 'ArrowLeft') next = (cur + (rtl ? 1 : -1) + items.length) % items.length
      else if (e.key === 'Home') next = 0
      else if (e.key === 'End') next = items.length - 1
      if (next >= 0) {
        e.preventDefault()
        items[next].focus()
      }
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onKeyDown)
    }
  }, [state?.locked, state?.mode])

  // 5px 拖拽阈值：轻点 100% 稳定触发解锁/锁定（绝不因手部微抖移动窗口吞掉 click），按住拖动 >=5px 则丝滑整体拖动翻译区域
  const onCapsulePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('[data-no-drag="1"]')) return
    suppressLockClick.current = false
    dragState.current = { id: e.pointerId, sx: e.screenX, sy: e.screenY, active: false }
  }, [])

  const onCapsulePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const cur = dragState.current
    if (!cur || cur.id !== e.pointerId || cur.active) return
    if ((e.buttons & 1) === 0) {
      dragState.current = null
      return
    }
    if (Math.hypot(e.screenX - cur.sx, e.screenY - cur.sy) >= PILL_DRAG_THRESHOLD_PX) {
      cur.active = true
      suppressLockClick.current = true
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* 忽略 */
      }
      window.lens.livePointerBegin({ kind: 'move', target: 'pill' })
    }
  }, [])

  if (!state) return null

  const working = state.phase === 'ocr' || state.phase === 'translating'
  const dotClass = state.error
    ? 'is-error'
    : state.paused
      ? 'is-paused'
      : working
        ? 'is-working'
        : ''
  const targetLabel = i.langLabel(state.targetLang, LANGUAGES.find((l) => l.code === state.targetLang)?.name)

  return (
    <div className="lp-root">
      <div
        ref={measureRef}
        className="lp-measure"
        onPointerEnter={() => window.lens.livePillHover(true)}
        onPointerLeave={() => window.lens.livePillHover(false)}
      >
        <div
          ref={barRef}
          role="toolbar"
          aria-label={t('live.toolbarLabel')}
          {...({ focusgroup: 'toolbar wrap' } as any)}
          className={`lp-capsule ${state.locked ? 'is-locked-idle' : 'is-unlocked'}${state.dragging ? ' is-dragging' : ''}`}
          onPointerDown={onCapsulePointerDown}
          onPointerMove={onCapsulePointerMove}
          onPointerUp={finishPillDrag}
          onPointerCancel={finishPillDrag}
          onLostPointerCapture={finishPillDrag}
        >
          {/* 状态指示圆点（按住胶囊或小锁拖拽可直接整体移动翻译选区） */}
          <div className="lp-grip" title={t('live.dragRegionTip')}>
            <span className={`lp-dot ${dotClass}`} aria-hidden="true" />
          </div>

          {state.locked ? (
            /* 🔒 锁定穿透运行态：点按解锁、拖拽整体移框、点 × 关闭 */
            <div className="lp-group" role="group" aria-label={t('live.toolbarLabel')}>
              <button
                type="button"
                className="lp-btn icon-only"
                aria-pressed="true"
                aria-label={t('live.unlockTip')}
                title={t('live.unlockTip')}
                onClick={() => {
                  if (suppressLockClick.current) return
                  window.lens.livePatch({ locked: false })
                }}
              >
                <Lock size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                data-no-drag="1"
                className="lp-btn icon-only lp-close"
                aria-label={t('live.closeTip')}
                title={t('live.closeTip')}
                onClick={() => window.lens.liveClose()}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          ) : (
            /* 🔓 解锁调整态：展开模式互切、语言、双语、字号、慢速防抖、暂停与锁定按钮 */
            <>
              <button
                type="button"
                className="lp-btn lp-lock-cta"
                aria-pressed="false"
                aria-label={t('live.lockTip')}
                title={t('live.lockTip')}
                onClick={() => {
                  if (suppressLockClick.current) return
                  setLangOpen(false)
                  window.lens.livePatch({ locked: true })
                }}
              >
                <LockOpen size={13} aria-hidden="true" />
                <span>{t('live.lockAndRun')}</span>
              </button>

              <span role="separator" aria-orientation="vertical" className="lp-sep" />

              {/* 展示形态切换：分离悬浮字幕 ⇄ 选区内原位覆盖 */}
              <div className="lp-group" role="group" aria-label={t('live.modeSwitchTip')}>
                <button
                  type="button"
                  data-no-drag="1"
                  className="lp-btn"
                  aria-pressed={state.mode === 'detached'}
                  aria-label={t('live.modeDetached')}
                  title={t('live.modeSwitchTip')}
                  onClick={() => window.lens.livePatch({ mode: 'detached' })}
                >
                  <Captions size={13} aria-hidden="true" />
                  <span>{t('live.modeDetached')}</span>
                </button>
                <button
                  type="button"
                  data-no-drag="1"
                  className="lp-btn"
                  aria-pressed={state.mode === 'overlay'}
                  aria-label={t('live.modeOverlay')}
                  title={t('live.modeSwitchTip')}
                  onClick={() => window.lens.livePatch({ mode: 'overlay' })}
                >
                  <Layers size={13} aria-hidden="true" />
                  <span>{t('live.modeOverlay')}</span>
                </button>
              </div>

              <span role="separator" aria-orientation="vertical" className="lp-sep" />

              {/* 目标语言切换 */}
              <div className="lp-group" role="group" aria-label={t('lp.placeholder')}>
                <button
                  type="button"
                  data-no-drag="1"
                  className="lp-btn"
                  aria-expanded={langOpen}
                  aria-label={`${t('lp.placeholder')} ${targetLabel}`}
                  title={t('lp.placeholder')}
                  onClick={() => setLangOpen((v) => !v)}
                >
                  <span>{targetLabel}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </div>

              {state.mode === 'detached' && (
                <>
                  <span role="separator" aria-orientation="vertical" className="lp-sep" />
                  <div className="lp-group" role="group" aria-label={t('live.bilingualTip')}>
                    <button
                      type="button"
                      data-no-drag="1"
                      className="lp-btn"
                      aria-pressed={state.bilingual}
                      aria-label={t('live.bilingual')}
                      title={t('live.bilingualTip')}
                      onClick={() => window.lens.livePatch({ bilingual: !state.bilingual })}
                    >
                      <span>{t('live.bilingual')}</span>
                    </button>
                    <button
                      type="button"
                      data-no-drag="1"
                      className="lp-btn icon-only"
                      aria-label={t('live.fontDec')}
                      title={t('live.fontDec')}
                      onClick={() => window.lens.livePatch({ fontSize: Math.max(14, state.fontSize - 2) })}
                    >
                      <Minus size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-no-drag="1"
                      className="lp-btn icon-only"
                      aria-label={t('live.fontInc')}
                      title={t('live.fontInc')}
                      onClick={() => window.lens.livePatch({ fontSize: Math.min(34, state.fontSize + 2) })}
                    >
                      <Plus size={12} aria-hidden="true" />
                    </button>
                  </div>
                </>
              )}

              <span role="separator" aria-orientation="vertical" className="lp-sep" />

              {/* 慢速打字防抖 & 暂停/继续 & 关闭 */}
              <div className="lp-group" role="group" aria-label={t('live.toolbarLabel')}>
                <button
                  type="button"
                  data-no-drag="1"
                  className="lp-btn"
                  aria-pressed={state.slowTyping}
                  aria-label={t('live.slowTyping')}
                  title={t('live.slowTypingTip')}
                  onClick={() => window.lens.livePatch({ slowTyping: !state.slowTyping })}
                >
                  <Gauge size={13} aria-hidden="true" />
                  <span>{t('live.slowTyping')}</span>
                </button>
                <button
                  type="button"
                  data-no-drag="1"
                  className="lp-btn icon-only"
                  aria-pressed={state.paused}
                  aria-label={t('live.pause')}
                  title={t(state.paused ? 'live.resume' : 'live.pause')}
                  onClick={() => window.lens.livePatch({ paused: !state.paused })}
                >
                  {state.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  data-no-drag="1"
                  className="lp-btn icon-only lp-close"
                  aria-label={t('live.closeTip')}
                  title={t('live.closeTip')}
                  onClick={() => window.lens.liveClose()}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            </>
          )}
        </div>

        {langOpen && !state.locked && (
          <div className="lp-dropdown" data-no-drag="1" role="group" aria-label={t('lp.placeholder')}>
            {LANGUAGES.map((l) => {
              const label = i.langLabel(l.code, l.name)
              const selected = l.code === state.targetLang
              return (
                <button
                  key={l.code}
                  type="button"
                  data-no-drag="1"
                  className="lp-lang-opt"
                  aria-pressed={selected}
                  onClick={() => {
                    setLangOpen(false)
                    if (l.code !== state.targetLang) {
                      window.lens.livePatch({ targetLang: l.code })
                    }
                  }}
                >
                  <span>{label}</span>
                  {selected && <Check size={12} aria-hidden="true" />}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
