import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { QuickBoxMsg, QuickShowMsg, Settings } from '@shared/types'
import { ReplyComposer } from '../overlay/ReplyComposer'

const QUICK_DRAG_SKIP = 'button, textarea, input, .rp-langs, .rp-text, .rp-back-text, .rp-back-tag'

interface QuickSession {
  id: number
  tone: Settings['replyTone']
}

function sameBox(a: QuickBoxMsg | null, b: QuickBoxMsg) {
  return !!a &&
    a.cardLeft === b.cardLeft &&
    a.cardTop === b.cardTop &&
    a.cardWidth === b.cardWidth &&
    a.menuUp === b.menuUp &&
    a.menuMaxH === b.menuMaxH
}

export function QuickApp() {
  const [session, setSession] = useState<QuickSession | null>(null)
  const [box, setBox] = useState<QuickBoxMsg | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const draft = useRef('')
  const lastLayout = useRef('')
  const readySentFor = useRef(0)

  const focusInput = useCallback(() => {
    const el = cardRef.current?.querySelector<HTMLTextAreaElement>('.rp-input')
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  useEffect(() => {
    const offShow = window.lens.onQuickShow((msg: QuickShowMsg) => {
      draft.current = ''
      lastLayout.current = ''
      setMenuOpen(false)
      setDragging(false)
      setBox({
        cardLeft: msg.cardLeft,
        cardTop: msg.cardTop,
        cardWidth: msg.cardWidth,
        menuUp: msg.menuUp,
        menuMaxH: msg.menuMaxH
      })
      setSession({ id: msg.sessionId, tone: msg.tone })
    })
    const offBox = window.lens.onQuickBox((next) => {
      setBox((prev) => (sameBox(prev, next) ? prev : next))
    })
    const offFocus = window.lens.onQuickFocus(() => {
      focusInput()
    })
    const offReset = window.lens.onQuickReset(() => {
      draft.current = ''
      lastLayout.current = ''
      setMenuOpen(false)
      setDragging(false)
      setSession(null)
    })
    const offSettings = window.lens.onSettings((s) => {
      setSession((prev) => (prev && prev.tone !== s.replyTone ? { ...prev, tone: s.replyTone } : prev))
    })
    window.lens.quickLoaded()
    return () => {
      offShow()
      offBox()
      offFocus()
      offReset()
      offSettings()
    }
  }, [focusInput])

  useLayoutEffect(() => {
    if (!session) return
    const card = cardRef.current
    if (!card) return
    let raf = 0
    const report = () => {
      const height = card.offsetHeight
      const menuEl = menuOpen ? card.querySelector<HTMLElement>('.rp-langs') : null
      const menuHeight = menuEl ? menuEl.offsetHeight : 0
      const key = `${height}|${menuOpen ? 1 : 0}|${menuHeight}`
      if (key !== lastLayout.current && height > 0) {
        lastLayout.current = key
        window.lens.quickLayout({ height, menuOpen, menuHeight })
      }
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(card)
    const menuEl = menuOpen ? card.querySelector<HTMLElement>('.rp-langs') : null
    if (menuEl) ro.observe(menuEl)
    if (menuOpen && !menuEl) {
      raf = requestAnimationFrame(() => {
        raf = 0
        report()
        const mounted = card.querySelector<HTMLElement>('.rp-langs')
        if (mounted) ro.observe(mounted)
      })
    }
    let readyRaf = 0
    if (readySentFor.current !== session.id) {
      const sid = session.id
      readyRaf = requestAnimationFrame(() => {
        readyRaf = 0
        report()
        if (readySentFor.current !== sid) {
          readySentFor.current = sid
          window.lens.quickReady()
        }
      })
    }
    return () => {
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
      if (readyRaf) cancelAnimationFrame(readyRaf)
    }
  }, [session?.id, menuOpen])

  useEffect(() => {
    if (!dragging) return
    const stop = () => {
      setDragging(false)
      window.lens.quickDrag(false)
    }
    window.addEventListener('mouseup', stop)
    window.addEventListener('blur', stop)
    return () => {
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('blur', stop)
    }
  }, [dragging])

  useEffect(() => {
    if (!session) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.key !== 'Escape') return
      e.preventDefault()
      if (menuOpen) {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        return
      }
      window.lens.quickClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [session, menuOpen])

  const startDrag = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest(QUICK_DRAG_SKIP)) return
    e.preventDefault()
    setDragging(true)
    window.lens.quickDrag(true)
  }, [])

  const changeTone = useCallback((tone: Settings['replyTone']) => {
    setSession((prev) => (prev ? { ...prev, tone } : prev))
    void window.lens.setSettings({ replyTone: tone })
  }, [])

  const close = useCallback(() => {
    window.lens.quickClose()
  }, [])

  const onCopied = useCallback((shouldClose: boolean) => {
    if (shouldClose) window.lens.quickClose()
  }, [])

  const cardStyle: CSSProperties | undefined = box
    ? ({
        left: box.cardLeft,
        top: box.cardTop,
        width: box.cardWidth,
        '--quick-menu-max': `${box.menuMaxH}px`
      } as CSSProperties)
    : undefined

  return (
    <div className="quick-root">
      {session && box && cardStyle && (
        <ReplyComposer
          key={session.id}
          ref={cardRef}
          quick
          draggable
          dragging={dragging}
          onDragStart={startDrag}
          onMenuChange={setMenuOpen}
          style={cardStyle}
          menuUp={box.menuUp}
          peer={null}
          context=""
          tone={session.tone}
          draft={draft}
          onTone={changeTone}
          onCollapse={close}
          onExit={close}
          onCopied={onCopied}
        />
      )}
    </div>
  )
}
