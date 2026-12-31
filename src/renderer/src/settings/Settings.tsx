import { AnimatePresence, motion } from 'motion/react'
import {
  Captions,
  Check,
  ChevronDown,
  Columns2,
  Cpu,
  Download,
  ExternalLink,
  Globe,
  Info,
  KeyRound,
  Keyboard,
  Languages,
  Layers,
  LayoutDashboard,
  Loader2,
  LogIn,
  MessageSquareReply,
  Minus,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Zap
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  KEY_PROVIDERS,
  LANGUAGES,
  PROVIDERS,
  providerForUrl,
  providerInfo,
  type EngineStatus,
  type LocalModelState,
  type ModelInfo,
  type OpenAISource,
  type ProviderId,
  type Settings as S,
  type SettingsPatch,
  type UpdateState
} from '@shared/types'
import { UI_LANGS, type MsgKey } from '@shared/i18n'
import { acceleratorLabel } from '@shared/hotkeys'
import { macUpdateText } from '@shared/mac-update'
import { useI18n, type I18n } from '../lib/i18n'
import { isMac, shortcutLabel } from '../lib/desktop'

type Page = 'home' | 'translate' | 'engine' | 'general' | 'about'

const NAV: { id: Page; label: MsgKey; icon: ReactNode }[] = [
  { id: 'home', label: 'nav.home', icon: <LayoutDashboard size={17} /> },
  { id: 'translate', label: 'nav.translate', icon: <Languages size={17} /> },
  { id: 'engine', label: 'nav.engine', icon: <Sparkles size={17} /> },
  { id: 'general', label: 'nav.general', icon: <Settings2 size={17} /> },
  { id: 'about', label: 'nav.about', icon: <Info size={17} /> }
]

export function Settings() {
  const i = useI18n()
  const { t } = i
  const [s, setS] = useState<S | null>(null)
  const [page, setPage] = useState<Page>('home')
  const [focusLive, setFocusLive] = useState(false)
  const [status, setStatus] = useState<EngineStatus | null>(null)
  const [local, setLocal] = useState<LocalModelState | null>(null)
  const [ocr, setOcr] = useState('')
  const [version, setVersion] = useState('')
  const [upd, setUpd] = useState<UpdateState | null>(null)
  const [loadError, setLoadError] = useState('')
  const zh = i.lang.startsWith('zh')

  const goPage = useCallback((next: Page, live = false) => {
    setFocusLive(live)
    setPage(next)
  }, [])

  const loadSettings = useCallback(() => {
    setLoadError('')
    void window.lens.getSettings().then(setS).catch(() => setLoadError('Unable to load settings'))
  }, [])

  const refreshStatus = useCallback(() => {
    void window.lens.engineStatus().then(setStatus)
  }, [])

  useEffect(() => {
    loadSettings()
    void window.lens.appInfo().then((i) => setVersion(i.version))
    void window.lens.updateState().then(setUpd)
    const offUpd = window.lens.onUpdate(setUpd)
    void window.lens.localState?.().then(setLocal)
    const offLocal = window.lens.onLocalState?.((st) => {
      setLocal(st)
      refreshStatus()
    })
    refreshStatus()
    const off = window.lens.onSettings((n) => {
      setS(n)
      refreshStatus()
    })
    // 从浏览器完成登录切回设置窗口时刷新一次状态，无需后台常驻轮询
    window.addEventListener('focus', refreshStatus)
    return () => {
      off()
      offUpd()
      offLocal?.()
      window.removeEventListener('focus', refreshStatus)
    }
  }, [refreshStatus, loadSettings])

  // 状态、OCR 说明由主进程按界面语言生成：换语言后重新取
  useEffect(() => {
    void window.lens.ocrInfo().then(setOcr)
    refreshStatus()
  }, [i.lang, refreshStatus])

  const update = useCallback(async (patch: SettingsPatch) => {
    setS(await window.lens.setSettings(patch))
  }, [])

  if (!s) return isMac ? (
    <div className="app mac">
      <header className="titlebar"><span>LavaTranslate</span></header>
      <main className="content">
        <h2>{loadError ? (zh ? '设置加载失败' : 'Unable to load settings') : (zh ? '正在加载设置…' : 'Loading settings…')}</h2>
        {loadError && <button className="btn" onClick={loadSettings}>{zh ? '重试' : 'Retry'}</button>}
      </main>
    </div>
  ) : null
  return (
    <div className={`app${isMac ? ' mac' : ''}`}>
      <header className="titlebar">
        <img src="./icon.png" alt="" />
        <span>LavaTranslate</span>
      </header>
      <div className="body">
        <nav className="nav">
          {NAV.map((n) => (
            <button key={n.id} type="button" data-page={n.id} className={`nav-item${page === n.id ? ' on' : ''}`} onClick={() => goPage(n.id, false)}>
              {page === n.id && <motion.span layoutId="nav-pill" className="nav-pill" transition={{ type: 'spring', stiffness: 500, damping: 38 }} />}
              <span className="nav-icon">{n.icon}</span>
              <span>{t(n.label)}</span>
            </button>
          ))}
          <div className="nav-foot">
            <button type="button" className="nav-status" onClick={() => goPage('engine', false)}>
              <span className={`dot ${status?.ok ? 'ok' : 'bad'}`} />
              {status?.locked ? (zh ? '需重新填写 Key' : 'Re-enter key') : status?.ok ? t('nav.ready') : t('nav.needSetup')}
            </button>
            <button type="button" className={`nav-ver${upd?.state === 'ready' ? ' hot' : ''}`} onClick={() => goPage('about', false)}>
              v{version} · {updateShort(upd, i)}
            </button>
          </div>
        </nav>
        <main className="content">
          {isMac && status?.locked && (
            <div className="mac-credentials" role="status">
              <div className="status-bar">
                <KeyRound size={18} />
                <span className="status-text">{zh ? '旧版 Key 已加密，请重新填写一次。新 Key 将直接保存在此 Mac，无需钥匙串密码。' : 'Your old key is encrypted. Enter it again to save it locally on this Mac without Keychain.'}</span>
                <button type="button" className="btn" onClick={() => goPage('engine', false)}>{zh ? '重新填写 Key' : 'Enter key again'}</button>
              </div>
            </div>
          )}
          <AnimatePresence mode="wait">
            <motion.div
              key={page}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6, transition: { duration: 0.12 } }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            >
              {page === 'home' && <Home s={s} status={status} local={local} ocr={ocr} go={goPage} update={update} refresh={refreshStatus} />}
              {page === 'translate' && <TranslatePage s={s} update={update} focusLive={focusLive} onFocusedLive={() => setFocusLive(false)} />}
              {page === 'engine' && <ServicePage s={s} local={local} update={update} status={status} refresh={refreshStatus} />}
              {page === 'general' && <GeneralPage s={s} update={update} />}
              {page === 'about' && <About s={s} update={update} version={version} ocr={ocr} />}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ 概览
const SHORTCUTS: [string | MsgKey, MsgKey][] = [
  ['sc.click', 'sc.clickDo'],
  ['sc.space', 'sc.spaceDo'],
  ['sc.alt', 'sc.altDo'],
  ['Tab', 'sc.tabDo'],
  ['sc.clickText', 'sc.clickTextDo'],
  ['Ctrl C', 'sc.copyAll'],
  ['Ctrl Shift C', 'sc.copyImage'],
  ['sc.dbl', 'sc.dblDo'],
  ['sc.altDbl', 'sc.altDblDo'],
  ['F4', 'sc.live'],
  ['F3', 'sc.pin'],
  ['sc.enter', 'sc.enterDo'],
  ['R', 'sc.replyDo'],
  ['sc.double', 'sc.doubleDo'],
  ['sc.tray', 'sc.trayDo'],
  ['sc.exit', 'sc.exitDo']
]

function Home({
  s,
  status,
  local,
  ocr,
  go,
  update,
  refresh
}: {
  s: S
  status: EngineStatus | null
  local: LocalModelState | null
  ocr: string
  go: (p: Page, live?: boolean) => void
  update: Upd
  refresh: () => void
}) {
  const i = useI18n()
  const { t } = i
  const info = providerInfo(s.provider)
  const model = s.providers[s.provider]?.model
  const localBusy = local?.phase === 'downloading' || local?.phase === 'verifying'
  const svcName = s.localTranslate ? t('local.where') : info.id === 'chatgpt' ? t('home.plan') : i.provider(info.id)
  const liveModeLabel = s.liveMode === 'overlay' ? t('live.modeOverlay') : t('live.modeDetached')
  return (
    <>
      <section className="hero">
        <div className="hero-glow" />
        <img className="hero-icon" src="./icon.png" alt="" />
        <h1>{t('home.title')}</h1>
        <p>{t('home.desc')}</p>
        <div className="hero-keys">
          {s.hotkey.split('+').map((k, n) => (
            <span key={n} className="keycap-wrap">
              {n > 0 && <span className="plus">+</span>}
              <span className="keycap">{acceleratorLabel(k, isMac ? 'darwin' : 'win32', i.lang)}</span>
            </span>
          ))}
        </div>
        <button type="button" className="btn primary big" onClick={() => window.lens.startCapture()}>
          <Zap size={16} /> {t('home.try')}
        </button>
      </section>

      <div className="tiles">
        <button type="button" data-tile="live" className="tile" onClick={() => go('translate', true)}>
          <span className="tile-icon live">
            <Captions size={18} />
          </span>
          <span className="tile-title">{t('home.live')}</span>
          <span className="tile-sub">{`${liveModeLabel} · ${isMac ? '⌘ L' : 'F4'}`}</span>
        </button>
        <button type="button" data-tile="model" className="tile" onClick={() => go('engine')}>
          <span className="tile-icon violet">
            <Sparkles size={18} />
          </span>
          <span className="tile-title">{s.localTranslate ? 'Hy-MT3-1.8B' : (model || t('home.noModel'))}</span>
          <span className="tile-sub">{`${svcName} · ${t('home.model')}`}</span>
        </button>
        <button type="button" data-tile="target" className="tile" onClick={() => go('translate')}>
          <span className="tile-icon blue">
            <Languages size={18} />
          </span>
          <span className="tile-title">{i.langLabel(s.targetLang)}</span>
          <span className="tile-sub">{t('home.target')}</span>
        </button>
        <div className="tile">
          <span className="tile-icon teal">
            <Cpu size={18} />
          </span>
          <span className="tile-title">{t('home.ocr')}</span>
          <span className="tile-sub">{ocr || 'PP-OCRv6'}</span>
        </div>
      </div>

      {status && !status.ok && !status.locked && !localBusy && (
        <motion.div className="callout" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
          <div>
            <b>{t('home.oneMore')}</b>
            <span>{t('home.oneMoreDesc', { detail: status.detail })}</span>
          </div>
          <button type="button" className="btn primary" onClick={() => go('engine')}>
            {t('home.setup')}
          </button>
        </motion.div>
      )}

      <LocalTranslateCard s={s} local={local} update={update} refresh={refresh} home />
      <h3 className="h3">{t('home.keys')}</h3>
      <div className="shortcuts">
        {SHORTCUTS.map(([k, d]) => (
          <div key={d} className="sc">
            <kbd>
              {isMac && k === 'F3'
                ? '⌘ T'
                : isMac && k === 'F4'
                  ? '⌘ L'
                  : shortcutLabel(k.includes('.') ? t(k as MsgKey) : k)}
            </kbd>
            <span>{t(d)}</span>
          </div>
        ))}
      </div>
    </>
  )
}

// ------------------------------------------------------------------ 翻译
function TranslatePage({
  s,
  update,
  focusLive,
  onFocusedLive
}: {
  s: S
  update: (p: SettingsPatch) => void
  focusLive?: boolean
  onFocusedLive?: () => void
}) {
  const i = useI18n()
  const { t } = i
  const [hint, setHint] = useState(s.styleHint)
  const [highlighted, setHighlighted] = useState(false)
  const liveRef = useRef<HTMLDivElement>(null)
  useEffect(() => setHint(s.styleHint), [s.styleHint])

  useEffect(() => {
    if (!focusLive) return
    setHighlighted(true)
    const scrollTimer = window.setTimeout(() => {
      liveRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    }, 60)
    const clearTimer = window.setTimeout(() => {
      setHighlighted(false)
      onFocusedLive?.()
    }, 1800)
    return () => {
      window.clearTimeout(scrollTimer)
      window.clearTimeout(clearTimer)
    }
  }, [focusLive, onFocusedLive])

  const liveFont = s.liveFontSize ?? 20
  const liveMode = s.liveMode ?? 'detached'

  return (
    <>
      <h2>{t('tr.title')}</h2>
      <Card title={t('tr.target')} desc={t('tr.targetDesc')}>
        <Select
          value={s.targetLang}
          options={LANGUAGES.map((l) => ({ value: l.code, label: i.langLabel(l.code, l.name), sub: l.native }))}
          onChange={(v) => update({ targetLang: v })}
        />
      </Card>

      <div ref={liveRef} id="live-settings-section" className={`live-settings-group${highlighted ? ' is-highlighted' : ''}`}>
        <h3 className="h3">{t('tr.liveTitle')}</h3>
        <div className="live-intro-card">
          <span className="live-intro-badge" aria-hidden="true">
            <Captions size={18} />
          </span>
          <div className="live-intro-body">
            <div className="live-intro-title">{t('tr.liveTitle')}</div>
            <div className="live-intro-desc">{t('tr.liveIntro', { key: isMac ? '⌘ L' : 'F4' })}</div>
          </div>
        </div>

        <Card stack title={t('tr.liveMode')} desc={t('tr.liveModeDesc')}>
          <div className="mode-cards">
            <ModeCard
              on={liveMode === 'detached'}
              onClick={() => update({ liveMode: 'detached' })}
              icon={<Captions size={16} />}
              title={t('live.modeDetached')}
              desc={t('tr.liveDetachedDesc')}
            >
              <div className="mini live-detached">
                <div className="mini-live-box">
                  <i className="t1" />
                  <i className="t2" />
                </div>
                <div className="mini-live-bar">
                  <i className="t2" />
                </div>
              </div>
            </ModeCard>
            <ModeCard
              on={liveMode === 'overlay'}
              onClick={() => update({ liveMode: 'overlay' })}
              icon={<Layers size={16} />}
              title={t('live.modeOverlay')}
              desc={t('tr.liveOverlayDesc')}
            >
              <div className="mini">
                <div className="mini-live-box">
                  <i className="t1 tr" />
                  <i className="t2 tr" />
                  <i className="t3 tr" />
                </div>
              </div>
            </ModeCard>
          </div>
        </Card>

        <Card title={t('tr.liveBilingual')} desc={t('tr.liveBilingualDesc')}>
          <Toggle on={Boolean(s.liveBilingual)} onChange={(v) => update({ liveBilingual: v })} />
        </Card>

        <Card title={t('tr.liveFontSize')} desc={t('tr.liveFontSizeDesc')}>
          <div className="font-stepper" role="group" aria-label={t('tr.liveFontSize')}>
            <button
              type="button"
              className="font-step-btn"
              aria-label={t('live.fontDec')}
              disabled={liveFont <= 14}
              onClick={() => update({ liveFontSize: Math.max(14, liveFont - 2) })}
            >
              <Minus size={14} />
            </button>
            <span className="font-step-val">{liveFont} px</span>
            <button
              type="button"
              className="font-step-btn"
              aria-label={t('live.fontInc')}
              disabled={liveFont >= 34}
              onClick={() => update({ liveFontSize: Math.min(34, liveFont + 2) })}
            >
              <Plus size={14} />
            </button>
          </div>
        </Card>

        <Card title={t('tr.liveSlowTyping')} desc={t('tr.liveSlowTypingDesc')}>
          <Toggle on={Boolean(s.liveSlowTyping)} onChange={(v) => update({ liveSlowTyping: v })} />
        </Card>
      </div>

      <h3 className="h3">{t('tray.capture')}</h3>
      <Card title={t('tr.autoTranslate')} desc={t('tr.autoTranslateDesc')}>
        <Toggle on={s.autoTranslate} onChange={(v) => update({ autoTranslate: v })} />
      </Card>
      <Card stack title={t('tr.display')} desc={t('tr.displayDesc')}>
        <div className="mode-cards">
          <ModeCard on={s.displayMode === 'overlay'} onClick={() => update({ displayMode: 'overlay' })} icon={<Layers size={16} />} title={t('tr.overlay')} desc={t('tr.overlayDesc')}>
            <div className="mini">
              <div className="mini-shot">
                <i className="t1 tr" />
                <i className="t2 tr" />
                <i className="t3 tr" />
              </div>
            </div>
          </ModeCard>
          <ModeCard on={s.displayMode === 'side'} onClick={() => update({ displayMode: 'side' })} icon={<Columns2 size={16} />} title={t('tr.side')} desc={t('tr.sideDesc')}>
            <div className="mini two">
              <div className="mini-shot">
                <i className="t1" />
                <i className="t2" />
                <i className="t3" />
              </div>
              <div className="mini-shot">
                <i className="t1 tr" />
                <i className="t2 tr" />
                <i className="t3 tr" />
              </div>
            </div>
          </ModeCard>
        </div>
      </Card>
      <Card title={t('tr.reply')} desc={t('tr.replyDesc')} icon={<MessageSquareReply size={18} />}>
        <Toggle on={s.replyAssist} onChange={(v) => update({ replyAssist: v })} />
      </Card>
      <Card title={t('tr.keepProperNouns')} desc={t('tr.keepProperNounsDesc')}>
        <Toggle on={s.keepProperNouns} onChange={(v) => update({ keepProperNouns: v })} />
      </Card>
      <Card stack title={t('tr.hint')} desc={t('tr.hintDesc')}>
        <textarea
          className="input area"
          value={hint}
          placeholder={t('tr.hintPlaceholder')}
          onChange={(e) => setHint(e.target.value)}
          onBlur={() => hint !== s.styleHint && update({ styleHint: hint })}
        />
      </Card>
    </>
  )
}

function ModeCard(p: { on: boolean; onClick: () => void; icon: ReactNode; title: string; desc: string; children: ReactNode }) {
  return (
    <button type="button" aria-pressed={p.on} className={`mode-card${p.on ? ' on' : ''}`} onClick={p.onClick}>
      {p.children}
      <div className="mode-meta">
        <span className="mode-title">
          {p.icon}
          {p.title}
        </span>
        <span className="mode-desc">{p.desc}</span>
      </div>
      <AnimatePresence>
        {p.on && (
          <motion.span className="mode-check" initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} transition={{ type: 'spring', stiffness: 600, damping: 25 }}>
            <Check size={12} strokeWidth={3} />
          </motion.span>
        )}
      </AnimatePresence>
    </button>
  )
}

/** 下拉选择；sub 是灰色的第二个名字（语言的本地写法） */
function Select({ value, options, onChange }: { value: string; options: { value: string; label: string; sub?: string }[]; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const cur = options.find((o) => o.value === value)
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', away)
    return () => window.removeEventListener('mousedown', away)
  }, [])
  const sub = (o?: { label: string; sub?: string }) => o?.sub && o.sub !== o.label && <span className="muted">{o.sub}</span>
  return (
    <div className="select" ref={ref}>
      <button className={`select-btn${open ? ' open' : ''}`} onClick={() => setOpen((v) => !v)}>
        <span>{cur?.label}</span>
        {sub(cur)}
        <ChevronDown size={15} className="chev" />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="select-pop"
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, transition: { duration: 0.1 } }}
            transition={{ type: 'spring', stiffness: 560, damping: 36 }}
          >
            {options.map((o) => (
              <button
                key={o.value}
                className={`select-item${o.value === value ? ' on' : ''}`}
                onClick={() => {
                  onChange(o.value)
                  setOpen(false)
                }}
              >
                <span>{o.label}</span>
                {sub(o)}
                {o.value === value && <Check size={14} />}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ------------------------------------------------------------------ 翻译服务
type Upd = (p: SettingsPatch) => Promise<void> | void

function ServicePage({
  s,
  local,
  update,
  status,
  refresh
}: {
  s: S
  local: LocalModelState | null
  update: Upd
  status: EngineStatus | null
  refresh: () => void
}) {
  const { t } = useI18n()
  const [test, setTest] = useState<{ state: 'idle' | 'run' | 'ok' | 'fail'; msg?: string }>({ state: 'idle' })

  const runTest = async () => {
    setTest({ state: 'run' })
    const r = await window.lens.testEngine()
    setTest({ state: r.ok ? 'ok' : 'fail', msg: r.message })
    refresh()
  }

  return (
    <>
      <h2>{t('svc.title')}</h2>
      <div className={`status-bar${status?.ok ? ' ok' : ''}`}>
        <span className={`dot big ${status?.ok ? 'ok' : 'bad'}`} />
        <span className="status-text">{status?.detail ?? t('home.checking')}</span>
        <button className="btn primary" disabled={test.state === 'run' || !status?.ok} onClick={runTest}>
          {test.state === 'run' ? <Loader2 size={15} className="spin" /> : <Zap size={15} />} {t('svc.test')}
        </button>
      </div>
      <AnimatePresence>
        {test.state === 'ok' || test.state === 'fail' ? (
          <motion.div className={`test-result ${test.state}`} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}>
            {test.state === 'ok' ? <Check size={15} /> : <Info size={15} />}
            {test.msg}
          </motion.div>
        ) : null}
      </AnimatePresence>

      <LocalTranslateCard s={s} local={local} update={update} refresh={refresh} />
      <ChatGPTCard s={s} update={update} />
      <KeyCard s={s} update={update} />
      <SavedServices s={s} update={update} />
      <ModelList key={s.provider} s={s} update={update} />
      <KeyGuides />
    </>
  )
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(2)} GB`
  const mb = bytes / 1024 ** 2
  if (mb >= 1) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** 本地离线翻译开关卡片（内置 llama.cpp + 腾讯混元 Hy-MT3-1.8B 按需下载/卸载） */
function LocalTranslateCard({
  s,
  local,
  update,
  refresh,
  home
}: {
  s: S
  local: LocalModelState | null
  update: Upd
  refresh: () => void
  home?: boolean
}) {
  const { t } = useI18n()
  const [hoverTip, setHoverTip] = useState(false)
  const [pinTip, setPinTip] = useState(false)
  const [actionErr, setActionErr] = useState('')
  const tipRef = useRef<HTMLSpanElement>(null)
  const hideTimer = useRef<number | null>(null)
  const tipOpen = hoverTip || pinTip

  useEffect(() => {
    if (!pinTip) return
    const away = (e: MouseEvent) => {
      if (tipRef.current && !tipRef.current.contains(e.target as Node)) setPinTip(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinTip(false)
    }
    window.addEventListener('mousedown', away)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('mousedown', away)
      window.removeEventListener('keydown', esc)
    }
  }, [pinTip])

  useEffect(() => {
    return () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    }
  }, [])

  const openHover = () => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = null
    }
    setHoverTip(true)
  }
  const closeHover = () => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => setHoverTip(false), 90)
  }

  const phase = local?.phase ?? 'idle'
  const busy = phase === 'downloading' || phase === 'verifying'
  const ready = Boolean(local?.ready)
  const engineMissing = local !== null && !local.engineReady
  const active = Boolean(s.localTranslate && ready && !engineMissing)
  const totalBytes = local?.totalBytes ?? 1348432160

  const startDownload = async () => {
    setActionErr('')
    const r = await window.lens.localDownload(true)
    if (!r.ok && r.message && r.message !== 'ABORTED') setActionErr(r.message)
    refresh()
  }

  const onToggle = async (next: boolean) => {
    setActionErr('')
    if (!next) {
      await update({ localTranslate: false })
      refresh()
      return
    }
    if (engineMissing) {
      setActionErr(t('local.noEngine'))
      return
    }
    if (ready) {
      await update({ localTranslate: true })
      refresh()
      return
    }
    await startDownload()
  }

  const onImport = async () => {
    setActionErr('')
    const r = await window.lens.localImport()
    if (!r.ok && !r.canceled && r.message) setActionErr(r.message)
    refresh()
  }

  const onUnload = async () => {
    setActionErr('')
    await window.lens.localUnload()
    refresh()
  }

  const onDelete = async () => {
    setActionErr('')
    await window.lens.localDelete()
    refresh()
  }

  const desc = engineMissing
    ? t('local.noEngine')
    : phase === 'downloading'
      ? t('local.downloading', {
          p: local?.percent ?? 0,
          done: fmtBytes(local?.downloadedBytes ?? 0),
          total: fmtBytes(totalBytes),
          speed: local && local.speedBytesPerSec > 0 ? ` · ${fmtBytes(local.speedBytesPerSec)}/s` : ''
        })
      : phase === 'verifying'
        ? t('local.verifying')
        : ready
          ? s.localTranslate
            ? local?.loaded
              ? t('local.descActiveLoaded')
              : t('local.descActiveIdle')
            : t('local.descReady', { size: fmtBytes(totalBytes) })
          : t('local.descNew')

  const errMsg = actionErr || (phase === 'error' ? local?.error : '')

  return (
    <div className={`local-card${home ? ' home-local' : ''}${active ? ' on' : ''}`}>
      <span className="prov-mark lg local-mark">
        <Cpu size={17} />
      </span>
      <div className="card-text">
        <div className="card-title">
          <span>{t('local.title')}</span>
          <span className="tag free">{t('local.tag')}</span>
          {active && <span className="tag rec">{t('common.current')}</span>}
          <span className="local-tip-wrap" ref={tipRef} onMouseEnter={openHover} onMouseLeave={closeHover}>
            <button
              type="button"
              className={`local-tip-btn${tipOpen ? ' open' : ''}`}
              aria-label={t('local.tipTitle')}
              aria-expanded={tipOpen}
              onFocus={openHover}
              onBlur={closeHover}
              onClick={() => setPinTip((v) => !v)}
            >
              <Info size={14} />
            </button>
            <AnimatePresence>
              {tipOpen && (
                <motion.div
                  className="local-tip-pop"
                  role="tooltip"
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -3, transition: { duration: 0.1 } }}
                  transition={{ duration: 0.16 }}
                >
                  <b className="local-tip-title">{t('local.tipTitle')}</b>
                  <ul className="local-tip-list">
                    <li>{t('local.tipEngine')}</li>
                    <li>{t('local.tipDisk')}</li>
                    <li>{t('local.tipMem')}</li>
                  </ul>
                </motion.div>
              )}
            </AnimatePresence>
          </span>
        </div>
        <div className="card-desc">{desc}</div>
        <AnimatePresence>
          {busy && (
            <motion.div className="update-bar" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <motion.div
                className="update-fill"
                animate={{ width: `${phase === 'verifying' ? 100 : Math.max(2, local?.percent ?? 0)}%` }}
                transition={{ type: 'spring', stiffness: 120, damping: 24 }}
              />
            </motion.div>
          )}
        </AnimatePresence>
        {errMsg && (
          <div className="note err" role="alert">
            {errMsg}
          </div>
        )}
        {!busy && !engineMissing && (
          <div className="local-actions">
            {!ready ? (
              <>
                {phase === 'error' && (
                  <button type="button" className="link" onClick={() => void startDownload()}>
                    {t('local.retry')}
                  </button>
                )}
                <button type="button" className="link" onClick={() => void onImport()}>
                  {t('local.import')}
                </button>
              </>
            ) : (
              <>
                {local?.loaded && (
                  <button type="button" className="link" onClick={() => void onUnload()}>
                    {t('local.unload')}
                  </button>
                )}
                <button type="button" className="link danger" onClick={() => void onDelete()}>
                  {t('local.delete')}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      <div className="card-ctl">
        {busy ? (
          <button type="button" className="btn" disabled={phase === 'verifying'} onClick={() => window.lens.localCancel()}>
            <Loader2 size={15} className="spin" /> {t('common.cancel')}
          </button>
        ) : (
          <Toggle on={active} onChange={(v) => void onToggle(v)} />
        )}
      </div>
    </div>
  )
}

/** 用 ChatGPT 账号登录（Plus / Pro 会员额度） */
function ChatGPTCard({ s, update }: { s: S; update: Upd }) {
  const { t } = useI18n()
  const conf = s.providers.chatgpt
  const expired = !!conf?.key && !!conf.expired
  const signedIn = !!conf?.key && !expired
  const current = !s.localTranslate && s.provider === 'chatgpt'
  const who = conf?.label || t('chatgpt.account')
  const [state, setState] = useState<{ busy: boolean; msg?: string }>({ busy: false })

  const signIn = async () => {
    setState({ busy: true })
    const r = await window.lens.chatgptSignIn()
    setState({ busy: false, msg: r.ok ? undefined : r.message })
  }

  return (
    <div className={`login-card${current ? ' on' : ''}`}>
      <span className="prov-mark lg" style={{ background: '#10a37f' }}>
        <Sparkles size={16} />
      </span>
      <div className="card-text">
        <div className="card-title">
          {t('chatgpt.title')}
          {current && <span className="tag rec">{t('common.current')}</span>}
        </div>
        <div className="card-desc">
          {signedIn
            ? t('chatgpt.signedIn', { who })
            : state.busy
              ? t('chatgpt.waiting')
              : expired
                ? t('chatgpt.expiredDesc', { who })
                : t('chatgpt.pitch')}
        </div>
        {state.msg && <div className="note err">{state.msg}</div>}
      </div>
      {signedIn ? (
        <div className="row-gap">
          {!current && (
            <button className="btn" onClick={() => void update({ localTranslate: false, provider: 'chatgpt' })}>
              {t('chatgpt.use')}
            </button>
          )}
          <button
            className="link danger"
            onClick={async () => {
              await window.lens.chatgptSignOut()
              if (current) await update({ provider: firstConfigured(s, 'chatgpt') })
              else await update({})
            }}
          >
            {t('chatgpt.signOut')}
          </button>
        </div>
      ) : state.busy ? (
        <button className="btn" onClick={() => window.lens.chatgptCancel()}>
          <Loader2 size={15} className="spin" /> {t('common.cancel')}
        </button>
      ) : (
        <button className="btn primary" onClick={() => void signIn()}>
          <LogIn size={15} /> {expired ? t('chatgpt.reSignIn') : t('chatgpt.signIn')}
        </button>
      )}
    </div>
  )
}

/** 除了 except 之外第一个已配置的服务（退出登录 / 清除 Key 后切过去） */
function firstConfigured(s: S, except: ProviderId): ProviderId {
  return (PROVIDERS.find((p) => p.id !== except && s.providers[p.id]?.key)?.id ?? 'gemini') as ProviderId
}

/** 填 API Key：自动识别是哪家，识别不出来再让用户选 */
function KeyCard({ s, update }: { s: S; update: Upd }) {
  const i = useI18n()
  const { t } = i
  const info = providerInfo(s.provider)
  const keyBased = info.id !== 'chatgpt'
  const conf = keyBased ? s.providers[info.id] : undefined
  const [key, setKey] = useState('')
  const [base, setBase] = useState(info.id === 'custom' ? (conf?.baseUrl ?? '') : '')
  const [showBase, setShowBase] = useState(info.id === 'custom')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok'; text: string } | { kind: 'ask' } | { kind: 'err'; text: string } | null>(null)
  const [choice, setChoice] = useState<ProviderId>('openai')
  const [sources, setSources] = useState<OpenAISource[]>([])
  const [importOpen, setImportOpen] = useState(false)
  const importRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void window.lens.openaiSources().then(setSources)
  }, [i.lang])
  useEffect(() => {
    if (!importOpen) return
    const away = (e: MouseEvent) => {
      if (importRef.current && !importRef.current.contains(e.target as Node)) setImportOpen(false)
    }
    window.addEventListener('mousedown', away)
    return () => window.removeEventListener('mousedown', away)
  }, [importOpen])

  const save = async (id: ProviderId, by?: MsgKey) => {
    const baseUrl = id === 'custom' ? base.trim() : ''
    try { await update({ localTranslate: false, provider: id, providers: { [id]: { key: key.trim(), baseUrl } } }) }
    catch (error) {
      if (!isMac) throw error
      setResult({ kind: 'err', text: i.lang.startsWith('zh') ? '未能保存 Key，请检查本机存储空间与配置目录的写入权限。' : 'Could not save the key. Check disk space and access to the app’s settings folder.' })
      return
    }
    setKey('')
    const name = i.provider(id)
    setResult({ kind: 'ok', text: by ? t('key.savedBy', { name, by: t(by) }) : t('key.savedAs', { name }) })
  }

  const submit = async () => {
    const k = key.trim()
    if (!k) return
    setBusy(true)
    setResult(null)
    try {
      // 填了接口地址：按地址判断（已知服务商的官方地址就归到那家，否则算自定义）
      if (showBase && base.trim()) {
        const id = providerForUrl(base.trim())
        return await save(id, id === 'custom' ? 'key.byCustom' : 'key.byUrl')
      }
      const r = await window.lens.detectKey(k)
      if (r.provider) return await save(r.provider, r.by === 'format' ? 'key.byFormat' : 'key.byProbe')
      setResult({ kind: 'ask' })
    } catch (error) {
      if (!isMac) throw error
      setResult({ kind: 'err', text: i.lang.startsWith('zh') ? '未能识别 Key，请检查服务连接后重试。' : 'Could not identify the key. Check the service connection and try again.' })
    } finally {
      setBusy(false)
    }
  }

  const importFrom = async (id: string) => {
    setImportOpen(false)
    try { await window.lens.openaiImport(id) }
    catch (error) {
      if (!isMac) throw error
      setResult({ kind: 'err', text: i.lang.startsWith('zh') ? '未能导入，请检查本机存储空间与配置目录的写入权限。' : 'Could not import. Check disk space and access to the app’s settings folder.' })
      return
    }
    setResult({ kind: 'ok', text: t('key.imported') })
  }

  const typed = key.trim()
  return (
    <div className="card stack conn">
      <div className="card-text">
        <div className="card-title">API Key</div>
        <div className="card-desc">{t('key.desc')}</div>
      </div>
      <div className="conn-fields">
        {keyBased && conf?.key && (
          <div className="key-current">
            <span className="prov-mark sm" style={{ background: info.color }}>
              {info.id === 'custom' ? <SlidersHorizontal size={11} /> : i.provider(info.id).slice(0, 1)}
            </span>
            {t('key.current', { name: i.provider(info.id) })}
            <span className="key-saved">
              <Check size={12} strokeWidth={3} /> {conf.key}
            </span>
            {info.id === 'custom' && conf.baseUrl && <span className="muted">· {hostOf(conf.baseUrl)}</span>}
            <button
              className="link danger"
              onClick={async () => {
                await update({ provider: firstConfigured(s, info.id), providers: { [info.id]: { key: '', model: '' } } })
                setResult(null)
              }}
            >
              {t('common.clear')}
            </button>
          </div>
        )}
        <input
          className="input mono"
          type="password"
          placeholder={conf?.key ? t('key.placeholderMore') : t('key.placeholder')}
          value={key}
          spellCheck={false}
          onChange={(e) => {
            setKey(e.target.value)
            setResult(null)
          }}
          onKeyDown={(e) => e.key === 'Enter' && void submit()}
        />
        {showBase ? (
          <label className="field">
            <span className="field-label">
              {t('key.baseUrl')}
              <span className="muted">{t('key.baseUrlNote')}</span>
            </span>
            <input className="input" placeholder="https://…/v1" value={base} spellCheck={false} onChange={(e) => setBase(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void submit()} />
          </label>
        ) : (
          <button className="link inline left" onClick={() => setShowBase(true)}>
            {t('key.useBaseUrl')}
          </button>
        )}
        <AnimatePresence>
          {result && (
            <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="detect">
              {result.kind === 'ok' && (
                <span className="detect-ok">
                  <Check size={13} strokeWidth={3} /> {result.text}
                </span>
              )}
              {result.kind === 'err' && <span className="note err" role="alert">{result.text}</span>}
              {result.kind === 'ask' && (
                <div className="detect-ask">
                  <span>{t('key.ask')}</span>
                  <select className="input sel" value={choice} onChange={(e) => setChoice(e.target.value as ProviderId)}>
                    {KEY_PROVIDERS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {i.provider(p.id)}
                      </option>
                    ))}
                    <option value="custom">{t('key.customOption')}</option>
                  </select>
                  <button
                    className="btn primary"
                    onClick={() => {
                      if (choice === 'custom' && !base.trim()) return setShowBase(true)
                      void save(choice, 'key.byManual')
                    }}
                  >
                    {t('common.save')}
                  </button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
        <div className="conn-actions">
          <button className="btn primary" disabled={!typed || busy} onClick={() => void submit()}>
            {busy ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />}
            {busy ? t('key.detecting') : t('key.submit')}
          </button>
          {sources.length > 0 && (
            <div className="import" ref={importRef}>
              <button className="btn" onClick={() => setImportOpen((v) => !v)}>
                <Download size={15} /> {t('key.import')}
                <ChevronDown size={14} className={`chev${importOpen ? ' up' : ''}`} />
              </button>
              <AnimatePresence>
                {importOpen && (
                  <motion.div
                    className="select-pop import-pop"
                    initial={{ opacity: 0, y: -6, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -4, transition: { duration: 0.1 } }}
                    transition={{ type: 'spring', stiffness: 560, damping: 36 }}
                  >
                    <div className="pop-label">{t('key.importLabel')}</div>
                    {sources.map((src) => (
                      <button key={src.id} className="select-item" disabled={!src.hasKey} onClick={() => void importFrom(src.id)}>
                        <span>{src.label}</span>
                        <span className="muted">{src.hasKey ? hostOf(src.baseURL) : t('key.noKey')}</span>
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** 已保存的服务：点一下切换 */
function SavedServices({ s, update }: { s: S; update: Upd }) {
  const i = useI18n()
  const saved = PROVIDERS.filter((p) => s.providers[p.id]?.key)
  if (saved.length < 2 && !(s.localTranslate && saved.length >= 1)) return null
  return (
    <div className="saved">
      <span className="saved-label">{i.t('saved.label')}</span>
      {saved.map((p) => (
        <button
          key={p.id}
          className={`saved-chip${!s.localTranslate && p.id === s.provider ? ' on' : ''}`}
          onClick={() => void update({ localTranslate: false, provider: p.id })}
        >
          <span className="prov-mark sm" style={{ background: p.color }}>
            {p.id === 'custom' ? <SlidersHorizontal size={11} /> : i.provider(p.id).slice(0, 1)}
          </span>
          {i.provider(p.id)}
          {s.providers[p.id]?.model && <span className="muted">· {s.providers[p.id]!.model}</span>}
        </button>
      ))}
    </div>
  )
}

/** 速度优先：小而快的模型打上标记 */
const FAST_HINT = /(mini|nano|flash|haiku|lite|air|turbo|spark|instant|luna)/i
/** 不能用来翻译的模型（向量、语音、绘图…），列表里默认不显示 */
const NON_CHAT = /(embed|tts|whisper|dall-?e|imagen|image-gen|-image|audio|realtime|moderation|transcri|rerank|sora|veo|speech|search-preview|aqa|live)/i

function money(v: number) {
  if (v < 0.01) return '<$0.01'
  return '$' + (v < 1 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toString())
}
function perM(v: number | null) {
  if (v == null) return '—'
  return '$' + (v >= 10 ? Math.round(v) : Number(v.toFixed(v >= 1 ? 2 : 3)))
}

const modelListCache = new Map<string, ModelInfo[]>()

/** 当前服务的模型列表（价格从低到高） */
function ModelList({ s, update }: { s: S; update: Upd }) {
  const i = useI18n()
  const { t } = i
  const info = providerInfo(s.provider)
  const conf = s.providers[info.id]
  const ready = !!conf?.key && (info.id !== 'custom' || !!conf.baseUrl)
  const plan = info.id === 'chatgpt'
  const cacheKey = `${info.id}|${conf?.baseUrl ?? ''}|${conf?.key ?? ''}`
  const [models, setModels] = useState<{ state: 'idle' | 'load' | 'ok' | 'fail'; list: ModelInfo[]; msg?: string }>(() => {
    const cached = ready ? modelListCache.get(cacheKey) : undefined
    return cached ? { state: 'ok', list: cached } : { state: 'idle', list: [] }
  })
  const [q, setQ] = useState('')
  const [all, setAll] = useState(false)

  const load = useCallback(async (force = false) => {
    const key = `${info.id}|${conf?.baseUrl ?? ''}|${conf?.key ?? ''}`
    if (!force) {
      const cached = modelListCache.get(key)
      if (cached) {
        setModels({ state: 'ok', list: cached })
        return
      }
    }
    setModels((m) => ({ ...m, state: 'load' }))
    const r = await window.lens.listModels(info.id)
    if (r.ok) {
      modelListCache.delete(key)
      modelListCache.set(key, r.models)
      while (modelListCache.size > 16) modelListCache.delete(modelListCache.keys().next().value as string)
    }
    setModels({ state: r.ok ? 'ok' : 'fail', list: r.models, msg: r.message })
  }, [info.id, conf?.baseUrl, conf?.key])

  // Key 变了（新填 / 换了）或切回已填好的服务：命中缓存则 0ms 展示，未命中再拉取
  useEffect(() => {
    if (ready) void load(false)
    else setModels({ state: 'idle', list: [] })
  }, [ready, load])

  const choose = (model: string) => update({ providers: { [info.id]: { model } } })
  const chat = useMemo(() => models.list.filter((m) => !NON_CHAT.test(m.id)), [models.list])
  const needle = q.trim().toLowerCase()
  const shown = useMemo(
    () => (all ? models.list : chat).filter((m) => m.id.toLowerCase().includes(needle)),
    [all, models.list, chat, needle]
  )
  const hidden = models.list.length - chat.length
  // 推荐只用服务商目录里写好的；中转 / 自定义服务不知道哪些模型真能用，不推荐
  const pick = useMemo(() => info.suggest.find((id) => models.list.some((m) => m.id === id)), [info.suggest, models.list])
  const manual = useMemo(
    () => (needle && !models.list.some((m) => m.id.toLowerCase() === needle) ? q.trim() : ''),
    [needle, models.list, q]
  )

  return (
    <>
      <h3 className="h3 row">
        {t('models.title')}
        <span className="muted">
          · {i.provider(info.id)} · {t('models.current', { model: conf?.model || t('models.none') })}
        </span>
        {ready && (
          <div className="search">
            <Search size={13} />
            <input
              placeholder={t('models.search')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && manual && void choose(manual)}
              spellCheck={false}
            />
          </div>
        )}
        {ready && (
          <button className="link" onClick={() => void load(true)} disabled={models.state === 'load'}>
            <RefreshCw size={12} className={models.state === 'load' ? 'spin' : ''} /> {t('common.refresh')}
          </button>
        )}
      </h3>

      {!ready ? (
        <div className="empty-models">
          <KeyRound size={20} />
          <span>{t('models.empty')}</span>
        </div>
      ) : models.state === 'load' && !models.list.length ? (
        <div className="empty-models">
          <Loader2 size={18} className="spin" />
          <span>{t('models.loading')}</span>
        </div>
      ) : (
        <>
          {models.state === 'fail' && <div className="note err">{t('models.failed', { msg: models.msg ?? '' })}</div>}
          {(models.list.length > 0 || manual) && (
            <div className="price-list">
              <div className="price-head">
                <span />
                <span>{t('models.col')}</span>
                <span className="r">{plan ? '' : t('models.colPrice')}</span>
                <span className="r">{plan ? t('models.colPlan') : t('models.colPer')}</span>
              </div>
              <div className="price-body">
                {manual && (
                  <button className="price-row" onClick={() => void choose(manual)}>
                    <span className="radio" />
                    <span className="pm-name">
                      <span className="pm-id">{t('models.useManual', { m: manual })}</span>
                    </span>
                    <span className="pm-io r muted">{t('models.manual')}</span>
                    <span className="pm-call r">—</span>
                  </button>
                )}
                {shown.map((m) => (
                  <button
                    key={m.id}
                    className={`price-row${m.id === conf?.model ? ' on' : ''}`}
                    onClick={() => void choose(m.id)}
                  >
                    <span className="radio">{m.id === conf?.model && <span className="radio-dot" />}</span>
                    <span className="pm-name">
                      <span className="pm-id">{m.id}</span>
                      {m.id === pick && <span className="tag rec">{t('models.rec')}</span>}
                      {FAST_HINT.test(m.id) && <span className="tag fast">{t('models.fast')}</span>}
                      {m.vision === false && (
                        <span className="tag text" title={t('models.textOnlyTip')}>
                          {t('models.textOnly')}
                        </span>
                      )}
                    </span>
                    <span className="pm-io r">{plan ? '' : m.input == null ? <span className="muted">{t('models.unknownPrice')}</span> : `${perM(m.input)} / ${perM(m.output)}`}</span>
                    <span className="pm-call r">{plan ? <span className="muted">{t('models.plan')}</span> : m.perCall == null ? '—' : money(m.perCall * 1000)}</span>
                  </button>
                ))}
                {!shown.length && !manual && <div className="empty-row">{q ? t('models.noMatch') : t('models.noneReturned')}</div>}
              </div>
            </div>
          )}
          <div className="note">
            {plan ? t('models.notePlan') : t('models.notePrice')}
            {hidden > 0 && (
              <button className="link inline" onClick={() => setAll((v) => !v)}>
                {all ? t('models.hideHidden', { n: hidden }) : t('models.showHidden', { n: hidden })}
              </button>
            )}
          </div>
        </>
      )}
    </>
  )
}

const TAG_KEY = { 免费额度: 'tag.free', 国内直连: 'tag.cn', 需要代理: 'tag.proxy', 聚合: 'tag.agg' } as const
const TAG_CLASS = { 免费额度: 'free', 国内直连: 'cn', 需要代理: 'proxy', 聚合: 'agg' } as const

/** 还没有 Key：各家获取方式 */
function KeyGuides() {
  const i = useI18n()
  const [open, setOpen] = useState<ProviderId | null>(null)
  return (
    <>
      <h3 className="h3">{i.t('guides.title')}</h3>
      <div className="guide-list">
        {KEY_PROVIDERS.map((p) => {
          const text = i.providerText(p.id)
          // 「国内直连 / 需要代理」只对国内网络有意义
          const tags = p.tags.filter((g) => i.zh || (g !== '国内直连' && g !== '需要代理'))
          return (
            <div key={p.id} className={`guide-row${open === p.id ? ' open' : ''}`}>
              <button className="guide-row-head" onClick={() => setOpen(open === p.id ? null : p.id)}>
                <span className="prov-mark" style={{ background: p.color }}>
                  {i.provider(p.id).slice(0, 1)}
                </span>
                <span className="gr-name">{i.provider(p.id)}</span>
                <span className="gr-blurb">{text.blurb}</span>
                <span className="guide-tags">
                  {tags.map((g) => (
                    <span key={g} className={`tag ${TAG_CLASS[g]}`}>
                      {i.t(TAG_KEY[g])}
                    </span>
                  ))}
                </span>
                <ChevronDown size={15} className="chev" />
              </button>
              <AnimatePresence initial={false}>
                {open === p.id && (
                  <motion.div className="guide-body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
                    <ol className="guide-steps">
                      {text.steps.map((step, n) => (
                        <li key={n}>
                          <span className="step-n">{n + 1}</span>
                          {step}
                        </li>
                      ))}
                    </ol>
                    {text.tip && <div className="guide-tip">{text.tip}</div>}
                    <button className="btn primary" onClick={() => window.lens.openExternal(p.keyUrl)}>
                      <ExternalLink size={15} /> {text.link}
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )
        })}
      </div>
    </>
  )
}

function hostOf(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

// ------------------------------------------------------------------ 通用
function GeneralPage({ s, update }: { s: S; update: Upd }) {
  const { t, lang } = useI18n()
  const zh = lang.startsWith('zh')
  const [mac, setMac] = useState<Awaited<ReturnType<Window['lens']['macSettingsStatus']>>>(null)
  const [systemError, setSystemError] = useState('')
  const [systemNote, setSystemNote] = useState('')
  const [resetting, setResetting] = useState<'screen' | 'input' | null>(null)
  const refreshMac = useCallback(() => {
    if (isMac) void window.lens.macSettingsStatus().then(setMac).catch(() => setSystemError(zh ? '无法读取系统状态，请在系统设置中确认。' : 'Check the current status in System Settings.'))
  }, [zh])
  useEffect(() => {
    refreshMac()
    window.addEventListener('focus', refreshMac)
    return () => window.removeEventListener('focus', refreshMac)
  }, [refreshMac, s.launchAtLogin])
  const openSystem = async (pane: 'screen' | 'input' | 'login' | 'keyboard') => {
    setSystemError('')
    setSystemNote('')
    try { await window.lens.openMacSettings(pane) }
    catch { setSystemError(zh ? '未能打开系统设置，请从苹果菜单手动打开。' : 'Open System Settings from the Apple menu.') }
  }
  const resetPermission = async (kind: 'screen' | 'input') => {
    setSystemError('')
    setSystemNote('')
    setResetting(kind)
    const label = kind === 'screen' ? (zh ? '录屏与系统录音' : 'Screen & System Audio Recording') : (zh ? '输入监控' : 'Input Monitoring')
    try {
      const res = await window.lens.resetMacPermission(kind)
      refreshMac()
      if (res.ok) {
        setSystemNote(zh
          ? `已重置旧的${label}记录并打开系统设置。请重新打开 LavaTranslate 开关，然后用 ⌘ Q 完全退出并重新打开应用。`
          : `Cleared the stale ${label} entry and opened System Settings. Enable LavaTranslate again, then quit with ⌘ Q and reopen the app.`)
      } else if (res.error === 'dev-mode') {
        setSystemError(zh ? '开发模式共用终端 / Electron 权限，不能自动重置；请在系统设置中手动调整。' : 'Development mode shares Terminal / Electron permissions and cannot be auto-reset; adjust it manually in System Settings.')
      } else {
        setSystemError(zh ? `未能自动重置${label}。请在系统设置中选中 LavaTranslate，点击列表左下角「−」移除后重新允许。` : `Could not reset ${label} automatically. Select LavaTranslate in System Settings, click "−" to remove it, and grant access again.`)
      }
    } catch {
      setSystemError(zh ? `未能自动重置${label}。请在系统设置中选中 LavaTranslate，点击列表左下角「−」移除后重新允许。` : `Could not reset ${label} automatically. Select LavaTranslate in System Settings, click "−" to remove it, and grant access again.`)
    } finally {
      setResetting(null)
    }
  }
  const permission = (allowed?: boolean) => allowed === undefined ? (zh ? '正在读取…' : 'Checking…') : allowed ? (zh ? '已允许' : 'Allowed') : (zh ? '未生效' : 'Not active')
  const known = UI_LANGS.some((l) => l.code === s.uiLang)
  return (
    <>
      <h2>{t('gen.title')}</h2>
      <Card title={t('gen.hotkey')} desc={t('gen.hotkeyDesc', { key: acceleratorLabel(s.hotkey, isMac ? 'darwin' : 'win32', lang) })} icon={<Keyboard size={18} />}>
        <HotkeyInput value={s.hotkey} />
      </Card>
      {!isMac && s.hotkey === 'Super+Space' && <div className="note hotkey-note">{t('gen.winSpace')}</div>}
      {isMac && <Card title={zh ? '系统快捷键' : 'macOS keyboard shortcuts'} desc={zh ? '如果组合键与系统功能冲突，可在「系统设置 → 键盘 → 键盘快捷键」中查看。' : 'Check conflicts in System Settings → Keyboard → Keyboard Shortcuts.'}>
        <button className="btn" onClick={() => void openSystem('keyboard')}><ExternalLink size={14} />{zh ? '打开键盘设置' : 'Keyboard settings'}</button>
      </Card>}
      <Card title={t('gen.uiLang')} desc={t('gen.uiLang') === 'Language' ? undefined : 'Language'} icon={<Globe size={18} />}>
        <Select
          value={known ? s.uiLang : 'auto'}
          options={[{ value: 'auto', label: t('tray.langSystem') }, ...UI_LANGS.map((l) => ({ value: l.code, label: l.native }))]}
          onChange={(v) => update({ uiLang: v })}
        />
      </Card>
      <Card title={t('gen.launch', { system: isMac ? 'macOS' : 'Windows' })} desc={t('gen.launchDesc', { system: isMac ? 'macOS' : 'Windows' })} icon={<Power size={18} />}>
        <div className="row-gap">
          {isMac && <button className="link" onClick={() => void openSystem('login')}>{zh ? '管理登录项' : 'Manage login items'}</button>}
          <Toggle on={isMac ? mac?.launchAtLogin ?? s.launchAtLogin : s.launchAtLogin} onChange={(v) => update({ launchAtLogin: v })} />
        </div>
      </Card>
      {isMac && <>
        <h3 className="h3">{zh ? '隐私与安全' : 'Privacy & Security'}</h3>
        <Card title={zh ? '录屏与系统录音' : 'Screen & System Audio Recording'} desc={zh ? '用于截取要翻译的屏幕区域，不采集音频。打开「隐私与安全 → 录屏与系统录音」，允许 LavaTranslate。' : 'Required to capture your selected area. No audio is recorded. Allow LavaTranslate in Privacy & Security → Screen & System Audio Recording.'}>
          <div className="row-gap">
            <span className="muted">{permission(mac?.screen)}</span>
            {mac?.screen === false && <button className="btn" disabled={resetting !== null} onClick={() => void resetPermission('screen')}>{resetting === 'screen' ? (zh ? '重置中…' : 'Resetting…') : (zh ? '重置权限' : 'Reset')}</button>}
            <button className="btn" onClick={() => void openSystem('screen')}>{zh ? '打开设置' : 'Open settings'}</button>
          </div>
        </Card>
        <Card title={zh ? '输入监控' : 'Input Monitoring'} desc={zh ? '用于按住空格操作下层应用，只读取空格状态。普通截图不需要此权限。' : 'Enables holding Space to interact with the app underneath. Only the Space key state is read. Optional for normal capture.'}>
          <div className="row-gap">
            <span className="muted">{permission(mac?.input)}</span>
            {mac?.input === false && <button className="btn" disabled={resetting !== null} onClick={() => void resetPermission('input')}>{resetting === 'input' ? (zh ? '重置中…' : 'Resetting…') : (zh ? '重置权限' : 'Reset')}</button>}
            <button className="btn" onClick={() => void openSystem('input')}>{zh ? '打开设置' : 'Open settings'}</button>
          </div>
        </Card>
        <div className="note">{zh ? '状态以当前应用检测结果为准。更新版本后若旧授权失效，应用会自动清理旧记录；若系统开关仍显示已开启但权限未生效，可点击「重置权限」（或在系统设置中选中 LavaTranslate 点左下角「−」移除），重新开启并用 ⌘ Q 退出后再打开。关闭设置窗口后，应用仍会在菜单栏运行。' : 'Status reflects access detected by this app. Stale grants after an update are automatically cleared on launch; if a system switch still appears on while access is inactive, click "Reset" (or select LavaTranslate and click "−" in System Settings), enable it again, then quit with ⌘ Q and reopen. Closing this window keeps the app running in the menu bar.'}</div>
        {systemNote && <div className="note">{systemNote}</div>}
        {systemError && <div className="note err">{systemError}</div>}
      </>}
    </>
  )
}

function HotkeyInput({ value }: { value: string }) {
  const { t, lang } = useI18n()
  const [rec, setRec] = useState(false)
  const [draft, setDraft] = useState<string[]>([])
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!rec) return
    void window.lens.suspendHotkey(true)
    const save = async (acc: string) => {
      const r = await window.lens.setHotkey(acc)
      setErr(r.ok ? '' : (r.message ?? 'hotkey.failed'))
      if (r.ok) setRec(false)
    }
    const offRecorded = window.lens.onHotkeyRecorded((acc) => {
      setDraft(acc.split('+'))
      void save(acc)
    })
    const down = async (e: KeyboardEvent) => {
      e.preventDefault()
      if (e.repeat) return
      if (e.key === 'Escape') {
        setRec(false)
        return
      }
      const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && (isMac ? 'Command' : 'Super')].filter(Boolean) as string[]
      const key = keyName(e.code)
      setDraft(key ? [...mods, key] : mods)
      if (!key) return
      if (!mods.length && !/^F\d+$/.test(key)) {
        setErr('hotkey.needMod')
        return
      }
      const acc = [...mods, key].join('+')
      await save(acc)
    }
    const blur = () => setRec(false)
    window.addEventListener('keydown', down)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('blur', blur)
      offRecorded()
      void window.lens.suspendHotkey(false)
    }
  }, [rec])

  const keys = rec ? draft : value.split('+')
  return (
    <div className="hotkey-wrap">
      <button
        className={`hotkey${rec ? ' rec' : ''}`}
        onClick={() => {
          setDraft([])
          setErr('')
          setRec((v) => !v)
        }}
      >
        {keys.length ? (
          keys.map((k, n) => (
            <motion.span key={k + n} className="keycap sm" initial={{ scale: 0.8, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
              {acceleratorLabel(k, isMac ? 'darwin' : 'win32', lang)}
            </motion.span>
          ))
        ) : (
          <span className="muted">{t('hotkey.press')}</span>
        )}
      </button>
      <span className={`hk-hint${err ? ' err' : ''}`}>{err ? (err.startsWith('hotkey.') ? t(err as MsgKey) : err) : rec ? t('hotkey.escCancel') : t('hotkey.clickToRecord')}</span>
    </div>
  )
}

function keyName(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit\d$/.test(code)) return code.slice(5)
  if (/^F\d{1,2}$/.test(code)) return code
  const map: Record<string, string> = {
    Space: 'Space',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    PrintScreen: 'PrintScreen',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown'
  }
  return map[code] ?? null
}

// ------------------------------------------------------------------ 关于
function About({ s, update, version, ocr }: { s: S; update: (p: SettingsPatch) => void; version: string; ocr: string }) {
  const i = useI18n()
  const { t } = i
  const [u, setU] = useState<UpdateState | null>(null)
  const [checking, setChecking] = useState(false)
  useEffect(() => {
    void window.lens.updateState().then(setU)
    return window.lens.onUpdate(setU)
  }, [])
  const check = async () => {
    setChecking(true)
    setU(await window.lens.updateCheck())
    setChecking(false)
  }
  const busy = checking || u?.state === 'checking'
  return (
    <>
      <h2>{t('about.title')}</h2>
      <section className="about">
        <img src="./icon.png" alt="" />
        <div>
          <div className="about-name">LavaTranslate</div>
          <div className="muted">{t('about.version', { v: version })}</div>
        </div>
      </section>

      <div className={`update-card ${u?.state ?? 'idle'}`}>
        <span className="update-icon">
          {u?.state === 'ready' ? <Check size={18} strokeWidth={2.6} /> : u?.state === 'downloading' || u?.state === 'available' || busy ? <Loader2 size={18} className="spin" /> : <RefreshCw size={17} />}
        </span>
        <div className="card-text">
          <div className="card-title">{updateTitle(u, busy, i)}</div>
          <div className="card-desc">{updateDesc(u, i)}</div>
          <AnimatePresence>
            {(u?.state === 'downloading' || u?.state === 'available') && (
              <motion.div className="update-bar" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                <motion.div className="update-fill" animate={{ width: `${Math.max(3, u.percent)}%` }} transition={{ type: 'spring', stiffness: 120, damping: 24 }} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {u?.state === 'ready' ? (
          <button className="btn primary" onClick={() => window.lens.updateInstall()}>
            {u.manualInstall ? macUpdateText(i.lang, 'open') : t('about.restart')}
          </button>
        ) : isMac && u?.state === 'disabled' ? (
          <button className="btn" onClick={() => window.lens.openExternal('https://github.com/chengcczzjj/LavaTranslate/releases')}>
            <ExternalLink size={14} />{i.lang.startsWith('zh') ? '查看发布页' : 'View releases'}
          </button>
        ) : (
          <button className="btn" disabled={busy || u?.state === 'disabled' || u?.state === 'downloading'} onClick={() => void check()}>
            {t('about.check')}
          </button>
        )}
      </div>
      {u?.state !== 'disabled' && <Card title={t('about.autoUpdate')} desc={u?.manualInstall ? macUpdateText(i.lang, 'auto') : t('about.autoUpdateDesc')} icon={<Download size={18} />}>
        <Toggle on={s.autoUpdate} onChange={(v) => update({ autoUpdate: v })} />
      </Card>}

      <h3 className="h3">{t('about.tech')}</h3>
      <Card title={t('about.translate')} desc={t('about.translateDesc')} />
      <Card title={t('about.ocr')} desc={t('about.ocrDesc', { ocr: ocr || 'ONNX Runtime' })} />
      <Card title={t('about.privacy')} desc={t('about.privacyDesc')} />
    </>
  )
}

function updateShort(u: UpdateState | null, { t }: I18n) {
  switch (u?.state) {
    case 'ready':
      return t('upd.short.ready', { v: u.next })
    case 'available':
    case 'downloading':
      return t('upd.short.downloading', { p: u.percent })
    case 'checking':
      return t('upd.short.checking')
    case 'latest':
      return t('upd.short.latest')
    case 'error':
      return t('upd.short.error')
    case 'disabled':
      return t('upd.short.dev')
    default:
      return t('upd.short.idle')
  }
}

function updateTitle(u: UpdateState | null, busy: boolean, { t }: I18n) {
  if (busy) return t('upd.title.checking')
  switch (u?.state) {
    case 'latest':
      return t('upd.title.latest')
    case 'available':
    case 'downloading':
      return t('upd.title.downloading', { v: u.next })
    case 'ready':
      return t('upd.title.ready', { v: u.next })
    case 'error':
      return t('upd.title.error')
    case 'disabled':
      return t('upd.title.disabled')
    default:
      return t('upd.title.idle')
  }
}

function updateDesc(u: UpdateState | null, { t, lang }: I18n) {
  switch (u?.state) {
    case 'available':
    case 'downloading':
      return t('upd.desc.downloading', { p: u.percent })
    case 'ready':
      return u.manualInstall ? macUpdateText(lang, 'ready') : t('upd.desc.ready')
    case 'error':
    case 'disabled':
      return u.message
    case 'latest':
      return u.message ?? t('upd.desc.latest')
    default:
      return t('upd.desc.idle')
  }
}

// ------------------------------------------------------------------ 组件
function Card({ title, desc, icon, children, stack }: { title: string; desc?: string; icon?: ReactNode; children?: ReactNode; stack?: boolean }) {
  return (
    <div className={`card${stack ? ' stack' : ''}`}>
      {icon && <span className="card-icon">{icon}</span>}
      <div className="card-text">
        <div className="card-title">{title}</div>
        {desc && <div className="card-desc">{desc}</div>}
      </div>
      {children && <div className="card-ctl">{children}</div>}
    </div>
  )
}

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} className={`toggle${on ? ' on' : ''}`} onClick={() => onChange(!on)}>
      <motion.span className="knob" layout transition={{ type: 'spring', stiffness: 700, damping: 35 }} />
    </button>
  )
}
