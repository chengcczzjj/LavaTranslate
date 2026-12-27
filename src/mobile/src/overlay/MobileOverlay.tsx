import { AnimatePresence, motion } from 'motion/react'
import { Copy, Languages, MessageSquareReply, Power, RotateCcw, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LANGUAGES, type BlockColors, type ErrorCode, type OcrLine, type Rect, type TranslatedBlock } from '@shared/types'
import { sampleColors } from '@renderer/lib/colors'
import { sampleTextRegions } from '@renderer/lib/text-regions'
import { ReplyComposer } from '@renderer/overlay/ReplyComposer'
import { matchesTargetLanguage } from '../../../main/ocr-language'
import { call, notify, on } from '../bridge'
import { engineFor, engineProblem, type MobileSettings } from '../engine'
import { LiveLayer, type LiveFrame } from './LiveLayer'
import { OrbMenu, type MenuItem } from './OrbMenu'
import { installReplyHost } from './replyHost'

// 盖在应用上面的翻译界面（窗口见原生 OverlayHost，什么时候翻译见 LiveHost）。两部分互不相干：
// - 译文：原生截好一帧发来 open → 取文字识别结果 → 调模型流式翻译 → 译文盖在原文上。这时触摸全部留给下面的应用；
//   手指一碰屏幕，原生立刻把窗口收起并发来 stop，这里扔掉所有结果。不留任何历史译文，每次都重新识别、翻译。
// - 面板：长按悬浮球的菜单、回复框、选语言。这时窗口接触摸，关掉后回到译文。
// 进度不在这里显示：发给原生，由悬浮球和它旁边的提示显示。

interface NativeMsg {
  density: number
  /** 译文状态下窗口的不透明度 */
  alpha: number
  orb: { x: number; y: number; size: number }
  /** 状态栏、底部导航条（CSS 像素） */
  insets: { top: number; bottom: number }
  settings: MobileSettings
  /** 正在自动翻译（没有暂停） */
  active: boolean
}

interface OpenMsg extends NativeMsg {
  frame: { id: number; w: number; h: number; content: Rect }
}

interface OcrResult {
  frame: number
  lines: OcrLine[]
  ms: number
  timing: Record<string, number>
  image: { base64: string; mediaType: 'image/png' | 'image/jpeg'; width: number; height: number; factor: number }
}

type Panel = 'menu' | 'lang' | 'reply' | 'quick'

interface Shot {
  frame: LiveFrame
  density: number
  alpha: number
  target: string
}

const raf = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
const haptic = (kind: 'tick' | 'long' | 'confirm') => notify('haptic', { kind })
const langName = (code: string) => LANGUAGES.find((l) => l.code === code)?.name ?? code
const NONE: OcrLine[] = []

export function MobileOverlay() {
  const settings = useRef<MobileSettings | null>(null)
  const [env, setEnv] = useState<NativeMsg | null>(null)
  const [insets, setInsets] = useState({ top: 24, bottom: 16, ime: 0 })
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight })

  // 译文
  const run = useRef<AbortController | null>(null)
  const [shot, setShot] = useState<Shot | null>(null)
  const [lines, setLines] = useState<OcrLine[]>(NONE)
  const [blocks, setBlocks] = useState<TranslatedBlock[]>([])
  const [colors, setColors] = useState<Record<number, BlockColors>>({})
  const [translating, setTranslating] = useState(false)
  const [lang, setLang] = useState<{ code: string; name: string } | null>(null)

  // 面板
  const [panel, setPanel] = useState<Panel | null>(null)
  const panelRef = useRef<Panel | null>(null)
  const [target, setTarget] = useState('zh-Hans')
  const [tone, setTone] = useState<MobileSettings['replyTone']>('auto')
  const replyDraft = useRef('')
  const replyPick = useRef<string | null>(null)
  const quickDraft = useRef('')

  useEffect(() => installReplyHost(() => settings.current), [])

  const adopt = useCallback((m: NativeMsg) => {
    settings.current = m.settings
    setEnv(m)
    setTarget(m.settings.targetLang)
    setTone(m.settings.replyTone)
    setView({ w: window.innerWidth, h: window.innerHeight })
    setInsets((v) => ({ ...v, top: m.insets.top, bottom: m.insets.bottom }))
  }, [])

  // ------------------------------------------------------------ 译文
  const clear = useCallback(() => {
    run.current?.abort()
    run.current = null
    setShot(null)
    setLines(NONE)
    setBlocks([])
    setColors({})
    setTranslating(false)
    setLang(null)
    replyDraft.current = ''
    replyPick.current = null
  }, [])

  const open = useCallback(
    async (o: OpenMsg) => {
      clear()
      adopt(o)
      const ctl = (run.current = new AbortController())
      const gone = () => ctl.signal.aborted
      const f = o.frame
      const st = o.settings
      const tgt = LANGUAGES.find((l) => l.code === st.targetLang) ?? LANGUAGES[0]
      const progress = (phase: 'ocr' | 'translating' | 'done' | 'none' | 'error', more: object = {}) => {
        if (!gone()) notify('progress', { frame: f.id, phase, ...more })
      }
      const fail = (message: string, code?: ErrorCode) => {
        setTranslating(false)
        progress('error', { message, code })
      }

      progress('ocr')
      const eng = engineFor(st)
      if (!eng) return fail(engineProblem(st) ?? '翻译服务还没有配置', 'config')
      // 识别文字的同时先和翻译服务建立连接
      eng.warm()

      const t0 = performance.now()
      let px: Uint8Array
      let ocr: OcrResult
      try {
        const [buf, r] = await Promise.all([fetch(`/frame/${f.id}`).then((x) => x.arrayBuffer()), call<OcrResult>('ocr', { frame: f.id })])
        px = new Uint8Array(buf)
        ocr = r
      } catch (e) {
        return gone() ? undefined : fail((e as Error).message)
      }
      if (gone()) return
      console.info('[lava] ocr', JSON.stringify({ lines: ocr.lines.length, ms: ocr.ms, ...ocr.timing, wait: Math.round(performance.now() - t0) }))
      if (!ocr.lines.length) return progress('none', { message: '这里没有文字' })
      // 本来就是目标语言：不用调模型
      if (await matchesTargetLanguage(ocr.lines, tgt.code)) return progress('none', { message: `已经是${tgt.name}，不用翻译` })
      if (gone()) return

      const cs: Record<number, BlockColors> = {}
      for (const l of ocr.lines) cs[l.id] = sampleColors(px, f.w, f.h, { x: l.box.x + f.content.x, y: l.box.y + f.content.y, w: l.box.w, h: l.box.h }, l.box.h)
      sampleTextRegions(px, f.w, f.h, f.content, ocr.lines, cs)
      setColors(cs)
      setLines(ocr.lines)
      setTranslating(true)
      setShot({ frame: { ...f, px }, density: o.density, alpha: o.alpha, target: tgt.code })
      notify('shown', { frame: f.id })

      const total = ocr.lines.length
      const covered = new Set<number>()
      let chat = false
      let shownAny = false
      progress('translating', { done: 0, total })
      const { factor, ...image } = ocr.image
      const promptLines = factor === 1 ? ocr.lines : ocr.lines.map((l) => ({ ...l, box: { x: l.box.x * factor, y: l.box.y * factor, w: l.box.w * factor, h: l.box.h * factor } }))
      try {
        const res = await eng.translate(
          { image, lines: promptLines, target: tgt, styleHint: st.styleHint, keepProperNouns: st.keepProperNouns },
          (ev) => {
            if (gone()) return
            if (ev.type === 'lang') {
              setLang({ code: ev.code, name: ev.name })
              chat = !!ev.chat
            } else if (ev.type === 'block') {
              setBlocks((bs) => [...bs, ev.block])
              if (!ev.block.keep) shownAny = true
              ev.block.lineIds.forEach((id) => covered.add(id))
              progress('translating', { done: Math.min(covered.size, total), total })
            }
          },
          ctl.signal
        )
        if (gone()) return
        console.info('[lava] done', JSON.stringify({ total: Math.round(performance.now() - t0), engine: eng.name, ...res }))
        setTranslating(false)
        if (shownAny) progress('done', { chat: chat && st.replyAssist, mine: tgt.name })
        else progress('none', { message: '这里不用翻译' })
      } catch (e) {
        if (gone()) return
        const err = e as Error & { code?: ErrorCode }
        fail(err.message, err.code)
      }
    },
    [adopt, clear]
  )

  const covered = useMemo(() => new Set(blocks.flatMap((b) => b.lineIds)), [blocks])
  const pending = useMemo(() => (translating ? new Set(lines.filter((l) => !covered.has(l.id)).map((l) => l.id)) : null), [translating, lines, covered])
  const onCover = useCallback((rects: [number, number, number, number][]) => notify('cover', { rects }), [])

  // ------------------------------------------------------------ 面板
  /** 画好之后再让窗口接触摸；orb：悬浮球留在屏幕上 */
  const show = useCallback(async (p: Panel) => {
    const first = panelRef.current === null
    panelRef.current = p
    setPanel(p)
    if (first) {
      await raf()
      await raf()
    }
    if (panelRef.current !== p) return
    notify('panel', { open: true, orb: p === 'menu' })
    // 网页里程序聚焦输入框不会弹出键盘，由原生弹
    if (p === 'quick' || p === 'reply') notify('keyboard')
  }, [])

  /** 收起面板；say：收起后悬浮球旁边说一句；then：收起后接着做什么 */
  const close = useCallback(async (opts: { say?: string; then?: 'refresh' } = {}) => {
    if (panelRef.current === null) return
    panelRef.current = null
    setPanel(null)
    ;(window as unknown as { lens?: { replyCancel(): void } }).lens?.replyCancel()
    if (!opts.then) await new Promise((r) => setTimeout(r, 150))
    if (panelRef.current !== null) return
    notify('panel', { open: false })
    if (opts.then) notify(opts.then)
    if (opts.say) notify('say', { text: opts.say })
  }, [])

  // 返回键、点悬浮球：选语言回到菜单，其余收起
  const back = useRef<() => void>(() => {})
  back.current = () => void (panelRef.current === 'lang' ? show('menu') : close())

  useEffect(() => {
    void call('hello').catch(() => {})
    const panelOn = (ev: string, p: Panel) =>
      on<NativeMsg>(ev, (m) => {
        adopt(m)
        void show(p)
      })
    const offs = [
      on<OpenMsg>('open', (o) => void open(o)),
      on('stop', clear),
      panelOn('menu', 'menu'),
      panelOn('reply', 'reply'),
      panelOn('quick', 'quick'),
      on('back', () => back.current()),
      on<{ top: number; bottom: number; ime: number }>('insets', (v) => setInsets(v))
    ]
    const resize = () => setView({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener('resize', resize)
    return () => {
      offs.forEach((f) => f())
      window.removeEventListener('resize', resize)
    }
  }, [open, clear, adopt, show])

  // 调试：在 DevTools 里查看当前识别、翻译结果
  useEffect(() => {
    ;(window as unknown as { __lava: object }).__lava = { lines, blocks, colors, translating }
  }, [lines, blocks, colors, translating])

  const save = (patch: Partial<MobileSettings>) => {
    if (settings.current) settings.current = { ...settings.current, ...patch }
    void call('settings', patch).catch(() => {})
  }

  const active = !!env?.active
  const has = blocks.some((b) => !b.keep)

  // 最常用的放在最下面，拇指最好够到
  const items = useMemo<MenuItem[]>(
    () => [
      { id: 'quit', label: '退出', icon: <Power size={18} />, danger: true },
      { id: 'settings', label: '设置', icon: <Settings2 size={19} /> },
      { id: 'lang', label: `译成${langName(target)}`, icon: <Languages size={19} /> },
      ...(has ? [{ id: 'copy', label: '复制全部译文', icon: <Copy size={18} /> }] : []),
      { id: 'reply', label: has ? '回复对方' : '输入翻译', icon: <MessageSquareReply size={19} /> },
      { id: 'refresh', label: active ? '重新翻译' : '翻译这一屏', icon: <RotateCcw size={18} /> }
    ],
    [target, has, active]
  )

  const pick = (id: string) => {
    haptic('tick')
    switch (id) {
      case 'quit':
        return void call('quit')
      case 'settings':
        panelRef.current = null
        setPanel(null)
        return void call('openSettings')
      case 'lang':
        return void show('lang')
      case 'copy':
        notify('copy', { text: blocks.map((b) => (b.keep ? b.source : b.translation)).join('\n') })
        return void close({ say: '已复制全部译文' })
      case 'reply':
        return void show(has ? 'reply' : 'quick')
      case 'refresh':
        return void close({ then: 'refresh' })
    }
  }

  const changeTarget = (code: string) => {
    setTarget(code)
    save({ targetLang: code })
    void close(active ? { then: 'refresh' } : { say: `以后译成${langName(code)}` })
  }

  const replyContext = useMemo(() => {
    const t = blocks.map((b) => b.source).join('\n')
    return t.length > 3000 ? t.slice(-3000) : t
  }, [blocks])
  const composing = panel === 'reply' || panel === 'quick'

  return (
    <div className="m-root">
      {shot && (
        <LiveLayer
          frame={shot.frame}
          lines={lines}
          blocks={blocks}
          colors={colors}
          scale={shot.density}
          // 面板打开时窗口是完全不透明的，不用补偿
          alpha={panel ? 1 : shot.alpha}
          targetLang={shot.target}
          pending={pending}
          onCover={onCover}
        />
      )}

      <AnimatePresence>
        {panel && (
          <motion.div
            key="scrim"
            className={`m-scrim${panel === 'menu' ? '' : ' deep'}`}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.14 } }}
            transition={{ duration: 0.18 }}
            onClick={() => back.current()}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {env && panel === 'menu' && (
          <OrbMenu key="menu" orb={env.orb} vw={view.w} vh={view.h} safeTop={insets.top} safeBottom={insets.bottom} items={items} onPick={pick} />
        )}
      </AnimatePresence>

      {/* 回复助手 / 输入翻译 */}
      <AnimatePresence>
        {composing && (
          <ReplyComposer
            key={panel}
            quick={panel === 'quick'}
            style={{ left: 10, right: 10, bottom: (insets.ime > 0 ? insets.ime : insets.bottom) + 10 }}
            menuUp
            peer={panel === 'quick' ? null : lang}
            context={panel === 'quick' ? '' : replyContext}
            tone={tone}
            draft={panel === 'quick' ? quickDraft : replyDraft}
            pick={replyPick}
            onTone={(t) => {
              setTone(t)
              save({ replyTone: t })
            }}
            onCollapse={() => void close()}
            onExit={() => void close()}
            onCopied={(andClose) => {
              haptic('confirm')
              if (andClose) void close({ say: '已复制，去粘贴发送' })
            }}
          />
        )}
      </AnimatePresence>

      {/* 目标语言 */}
      <AnimatePresence>
        {panel === 'lang' && (
          <motion.div
            className="m-sheet"
            style={{ paddingBottom: insets.bottom + 14 }}
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%', transition: { duration: 0.15 } }}
            transition={{ type: 'spring', stiffness: 420, damping: 38 }}
          >
            <div className="m-sheet-grip" />
            <div className="m-sheet-title">译成</div>
            <div className="m-langs">
              {LANGUAGES.map((l) => (
                <button key={l.code} className={`m-lang${l.code === target ? ' on' : ''}`} onClick={() => changeTarget(l.code)}>
                  <span>{l.name}</span>
                  <span className="m-lang-native">{l.native}</span>
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
