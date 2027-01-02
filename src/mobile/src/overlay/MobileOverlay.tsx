import { AnimatePresence, motion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LANGUAGES, type BlockColors, type ErrorCode, type OcrLine, type Rect, type TranslatedBlock } from '@shared/types'
import { sampleColors } from '@renderer/lib/colors'
import { sampleTextRegions } from '@renderer/lib/text-regions'
import { ReplyComposer } from '@renderer/overlay/ReplyComposer'
import { matchesTargetLanguage } from '../../../main/ocr-language'
import { call, notify, on } from '../bridge'
import { engineFor, engineProblem, type MobileSettings } from '../engine'
import { LiveLayer, type LiveFrame } from './LiveLayer'
import { OrbMenu, type MenuAction } from './OrbMenu'
import { installReplyHost } from './replyHost'
import { darkPage, veilFor, type Veil } from './see-through'

// 盖在应用上面的翻译界面（窗口见原生 OverlayHost，什么时候翻译见 LiveHost）。两部分互不相干：
// - 译文：原生截好一帧发来 open → 取文字识别结果 → 调模型流式翻译 → 译文盖在原文上。这时触摸全部留给下面的应用；
//   手指一碰屏幕，原生立刻把窗口收起并发来 stop，这里扔掉所有结果。不留任何历史译文，每次都重新识别、翻译。
// - 面板：长按悬浮球的菜单、回复框、选语言。这时窗口接触摸，关掉后回到译文。
// 进度不在这里显示：发给原生，由悬浮球显示。

interface NativeMsg {
  density: number
  /** 译文状态下窗口的不透明度 */
  alpha: number
  orb: { x: number; y: number; size: number }
  /** 状态栏、底部导航条（CSS 像素） */
  insets: { top: number; bottom: number }
  settings: MobileSettings
  /** 正在翻译、译文显示着，或者自动翻译盯着屏幕 */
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
/** 整页蒙上、撤掉的时间 */
const VEIL_MS = 180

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
  /** 蒙在整页上的一层：看得出正在翻译，也让译文的底色和页面一样（见 see-through.ts） */
  const [veil, setVeil] = useState<Veil | null>(null)
  const veilOn = useRef(false)
  const frameId = useRef(0)
  const [lang, setLang] = useState<{ code: string; name: string } | null>(null)

  // 面板
  const [panel, setPanel] = useState<Panel | null>(null)
  const panelRef = useRef<Panel | null>(null)
  const [target, setTarget] = useState('zh-Hans')
  const [tone, setTone] = useState<MobileSettings['replyTone']>('auto')
  const [auto, setAuto] = useState(false)
  const replyDraft = useRef('')
  const replyPick = useRef<string | null>(null)
  const quickDraft = useRef('')

  useEffect(() => installReplyHost(() => settings.current), [])

  const adopt = useCallback((m: NativeMsg) => {
    settings.current = m.settings
    setEnv(m)
    setTarget(m.settings.targetLang)
    setTone(m.settings.replyTone)
    setAuto(m.settings.autoTranslate)
    setView({ w: window.innerWidth, h: window.innerHeight })
    setInsets((v) => ({ ...v, top: m.insets.top, bottom: m.insets.bottom }))
  }, [])

  // ------------------------------------------------------------ 译文
  const clear = useCallback(() => {
    run.current?.abort()
    run.current = null
    frameId.current = 0
    veilOn.current = false
    setVeil(null)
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
      // 蒙上、撤掉都要一点时间，这期间原生不能拿画面去比较
      const dim = (v: Veil | null) => {
        if (!!v === veilOn.current) return
        veilOn.current = !!v
        notify('veil', { frame: f.id, moving: true })
        setVeil(v)
      }
      let some = false
      const fail = (message: string, code?: ErrorCode) => {
        setTranslating(false)
        if (!some) dim(null)
        progress('error', { message, code, partial: some })
      }
      const none = (message: string) => {
        dim(null)
        progress('none', { message })
      }

      frameId.current = f.id
      progress('ocr')
      const eng = engineFor(st)
      if (!eng) return fail(engineProblem(st) ?? '翻译服务还没有配置', 'config')
      // 识别文字的同时先和翻译服务建立连接
      eng.warm()

      const t0 = performance.now()
      let px: Uint8Array
      let ocr: OcrResult
      let page: Veil
      try {
        const job = call<OcrResult>('ocr', { frame: f.id })
        job.catch(() => {})
        px = new Uint8Array(await (await fetch(`/frame/${f.id}`)).arrayBuffer())
        if (gone()) return
        page = veilFor(o.alpha, darkPage(px, f.w, f.h))
        // 用户点的翻译：马上蒙上，看得出点到了。自动翻译时等确定有要翻译的再蒙，本来就看得懂的页面不会闪一下
        if (!st.autoTranslate) {
          dim(page)
          notify('shown', { frame: f.id })
        }
        ocr = await job
      } catch (e) {
        return gone() ? undefined : fail((e as Error).message)
      }
      if (gone()) return
      console.info('[lava] ocr', JSON.stringify({ lines: ocr.lines.length, ms: ocr.ms, ...ocr.timing, wait: Math.round(performance.now() - t0) }))
      if (!ocr.lines.length) return none('这里没有文字')
      // 本来就是目标语言：不用调模型
      if (await matchesTargetLanguage(ocr.lines, tgt.code)) return none(`已经是${tgt.name}了`)
      if (gone()) return

      const cs: Record<number, BlockColors> = {}
      for (const l of ocr.lines) cs[l.id] = sampleColors(px, f.w, f.h, { x: l.box.x + f.content.x, y: l.box.y + f.content.y, w: l.box.w, h: l.box.h }, l.box.h)
      sampleTextRegions(px, f.w, f.h, f.content, ocr.lines, cs)
      setColors(cs)
      setLines(ocr.lines)
      setTranslating(true)
      setShot({ frame: { ...f, px }, density: o.density, alpha: o.alpha, target: tgt.code })
      if (st.autoTranslate) {
        dim(page)
        notify('shown', { frame: f.id })
      }

      const total = ocr.lines.length
      const covered = new Set<number>()
      let chat = false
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
              if (!ev.block.keep) some = true
              ev.block.lineIds.forEach((id) => covered.add(id))
              progress('translating', { done: Math.min(covered.size, total), total })
            }
          },
          ctl.signal
        )
        if (gone()) return
        console.info('[lava] done', JSON.stringify({ total: Math.round(performance.now() - t0), engine: eng.name, ...res }))
        setTranslating(false)
        if (some) progress('done', { chat: chat && st.replyAssist, mine: tgt.name })
        else none('这里不用翻译')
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
  // 蒙上（撤掉）以后告诉原生：现在的画面和截图差在哪里
  useEffect(() => {
    const id = frameId.current
    if (!id) return
    const t = setTimeout(() => notify('veil', { frame: id, amount: veil?.amount ?? 0, tone: veil?.tone ?? 0 }), VEIL_MS + 80)
    return () => clearTimeout(t)
  }, [veil])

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

  const pick = (id: MenuAction) => {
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
        return void close({ say: '已复制' })
      case 'reply':
        return void show(has ? 'reply' : 'quick')
      case 'refresh':
        return void close({ then: 'refresh' })
      case 'auto': {
        const next = !auto
        setAuto(next)
        save({ autoTranslate: next })
        // 让开关先动完再收起；刚打开时马上翻译眼前这一屏
        return void setTimeout(() => void close(next && !has ? { then: 'refresh' } : {}), 220)
      }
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
      <AnimatePresence>
        {veil && (
          <motion.div
            key="veil"
            className={`m-veil${veil.tone ? ' light' : ''}`}
            initial={{ opacity: 0 }}
            // 面板打开时窗口完全不透明，同样的效果要画得浅一些
            animate={{ opacity: veil.amount / (panel || !env ? 1 : env.alpha) }}
            exit={{ opacity: 0 }}
            transition={{ duration: VEIL_MS / 1000, ease: 'easeOut' }}
          />
        )}
      </AnimatePresence>

      {shot && veil && (
        <LiveLayer
          frame={shot.frame}
          lines={lines}
          blocks={blocks}
          colors={colors}
          scale={shot.density}
          // 面板打开时窗口是完全不透明的，不用补偿
          alpha={panel ? 1 : shot.alpha}
          veil={veil}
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
          <OrbMenu
            key="menu"
            orb={env.orb}
            vw={view.w}
            vh={view.h}
            safeTop={insets.top}
            safeBottom={insets.bottom}
            target={langName(target)}
            auto={auto}
            has={has}
            active={active}
            onPick={pick}
          />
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
              if (andClose) void close({ say: '已复制，去粘贴' })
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
