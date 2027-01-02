import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronRight, CircleDot, Hand, KeyRound, Languages, Layers, ListPlus, Play, Repeat, Settings2, Sparkles, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { LANGUAGES, providerInfo } from '@shared/types'
import { call, on } from '../bridge'
import { engineProblem, type MobileSettings as S } from '../engine'
import { OrbGlyph } from '../OrbGlyph'
import { MorePage, type UpdateInfo } from './MorePage'
import { ServicePage } from './ServicePage'
import { Row, Sheet, Switch, type Patch, type Status, type Update } from './ui'

// 应用界面。首页只回答三件事：现在开没开、下一步点哪里、怎么用；其余都在「翻译服务」「更多设置」两个子页里。

type Page = 'home' | 'service' | 'more'

export function MobileSettings() {
  const [s, setS] = useState<S | null>(null)
  const [st, setSt] = useState<Status | null>(null)
  const [insets, setInsets] = useState({ top: 28, bottom: 16, ime: 0 })
  const [upd, setUpd] = useState<UpdateInfo | null>(null)
  const [page, setPage] = useState<Page>('home')
  const [sheet, setSheet] = useState(false)
  /** 换过页面：第一次打开不做动画 */
  const moved = useRef(false)

  useEffect(() => {
    void call<Status>('hello').then(setSt)
    void call<S>('getSettings').then(setS)
    void call<UpdateInfo>('update.state').then(setUpd)
    const offs = [on<Status>('status', setSt), on<S>('settings', setS), on<typeof insets>('insets', setInsets), on<UpdateInfo>('update', setUpd)]
    return () => offs.forEach((f) => f())
  }, [])

  const go = useCallback((p: Page) => {
    moved.current = true
    setSheet(false)
    setPage(p)
    window.scrollTo(0, 0)
  }, [])

  // 返回：先收起面板，再回首页，最后退出
  const back = useRef(() => {})
  back.current = () => {
    if (sheet) setSheet(false)
    else if (page !== 'home') go('home')
    else void call('exit')
  }
  useEffect(() => on('back', () => back.current()), [])

  const update = useCallback<Update>(async (patch: Patch) => {
    try {
      setS(await call<S>('setSettings', patch))
    } catch (e) {
      console.error('setSettings', e)
      setS(await call<S>('getSettings'))
    }
  }, [])

  if (!s || !st) return <div className="s-boot" />

  return (
    <div className="s-wrap" style={{ paddingTop: insets.top + 14, paddingBottom: Math.max(insets.bottom, insets.ime) + 24 }}>
      <motion.div key={page} className="s-page" initial={moved.current ? { opacity: 0, x: page === 'home' ? -18 : 18 } : false} animate={{ opacity: 1, x: 0, transitionEnd: { transform: 'none' } }} transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}>
        {page === 'home' && <Home s={s} st={st} upd={upd} go={go} update={update} openLangs={() => setSheet(true)} />}
        {page === 'service' && <ServicePage s={s} update={update} sheet={sheet} setSheet={setSheet} insets={insets} onBack={() => go('home')} />}
        {page === 'more' && <MorePage s={s} st={st} u={upd} update={update} onBack={() => go('home')} />}
      </motion.div>
      <AnimatePresence>
        {page === 'home' && sheet && (
          <Sheet bottom={insets.bottom} onClose={() => setSheet(false)}>
            <div className="s-sheet-head">
              <span>译成</span>
            </div>
            <div className="s-lang-grid">
              {LANGUAGES.map((l) => (
                <button
                  key={l.code}
                  className={`s-lang-item${l.code === s.targetLang ? ' on' : ''}`}
                  onClick={() => {
                    setSheet(false)
                    void update({ targetLang: l.code })
                  }}
                >
                  {l.name}
                  <small>{l.native}</small>
                </button>
              ))}
            </div>
          </Sheet>
        )}
      </AnimatePresence>
    </div>
  )
}

// ------------------------------------------------------------------ 首页
function Home({ s, st, upd, go, update, openLangs }: { s: S; st: Status; upd: UpdateInfo | null; go: (p: Page) => void; update: Update; openLangs: () => void }) {
  const problem = engineProblem(s)
  const info = providerInfo(s.provider)
  const model = s.providers[info.id]?.model
  const on = st.running || st.paused
  const auto = s.autoTranslate
  const ready = !problem && st.overlay
  // 第一次用要做的两步；做完就不再出现
  const steps = [
    { ok: !problem, icon: <KeyRound size={17} />, title: '填写翻译服务的 Key', desc: problem ?? '', run: () => go('service') },
    {
      ok: st.overlay,
      icon: <Layers size={17} />,
      title: '允许显示悬浮球',
      desc: st.sdk >= 35 ? '在列表里找到 LavaTranslate 并打开。开关是灰色时，先到「应用信息」右上角 ⋮ 里点「允许受限制的设置」' : '在列表里找到 LavaTranslate 并打开',
      run: () => void call('requestOverlay')
    }
  ]
  const left = steps.filter((x) => !x.ok)
  const start = () => void call('start').catch(() => call('requestOverlay'))

  return (
    <>
      {upd?.next && (upd.state === 'available' || upd.state === 'downloading' || upd.state === 'ready') && (
        <button className="s-upd-banner" onClick={() => go('more')}>
          <Sparkles size={15} />
          <span>{upd.state === 'ready' ? `新版本 v${upd.next} 已下载，点这里安装` : upd.state === 'downloading' ? `正在下载新版本 v${upd.next} · ${upd.percent}%` : `有新版本 v${upd.next}`}</span>
          <ChevronRight size={15} />
        </button>
      )}

      <section className={`s-hero${st.running ? ' on' : ''}`}>
        <div className={`s-orb${st.running ? ' on' : ''}`}>
          <OrbGlyph />
        </div>
        <h1>{st.running ? (auto ? '自动翻译已开启' : '悬浮球已开启') : st.paused ? '翻译已暂停' : ready ? '翻译屏幕上的外语' : `还差 ${left.length} 步就能用`}</h1>
        <p>{st.running ? (auto ? '打开要看的页面，停下来就会翻译' : '打开要看的页面，点一下悬浮球') : st.paused ? '点「继续」，或者点一下悬浮球' : ready ? '系统会问能不能录屏，同意后出现悬浮球' : '只用设置一次'}</p>

        {!ready && !on && (
          <ol className="s-steps-list">
            {steps.map((x, i) => (
              <li key={x.title} className={x.ok ? 'ok' : x === left[0] ? 'now' : ''}>
                <span className="s-step-no">{x.ok ? <Check size={14} strokeWidth={3} /> : i + 1}</span>
                <div>
                  <b>{x.title}</b>
                  {!x.ok && x === left[0] && x.desc && <small>{x.desc}</small>}
                </div>
              </li>
            ))}
          </ol>
        )}

        {/* 永远只有一个主按钮：下一步该做什么就是什么 */}
        {st.running ? (
          <button className="s-main stop" onClick={() => void call('stop')}>
            <Square size={17} fill="currentColor" /> 关闭悬浮球
          </button>
        ) : ready || st.paused ? (
          <button className="s-main" onClick={start}>
            <Play size={18} fill="currentColor" /> {st.paused ? '继续翻译' : '打开悬浮球'}
          </button>
        ) : (
          <button className="s-main" onClick={left[0].run}>
            {left[0].icon} {left[0] === steps[0] ? '去填写' : '去允许'}
          </button>
        )}
        {st.paused && (
          <button className="s-quiet" onClick={() => void call('stop')}>
            关闭悬浮球
          </button>
        )}
      </section>

      <section className="s-list">
        <Row icon={<Languages size={18} />} label="译成" value={LANGUAGES.find((l) => l.code === s.targetLang)?.name} onClick={openLangs} />
        <div className="s-row">
          <Repeat size={18} />
          <span className="s-row-label">
            自动翻译
            <small>{auto ? '滑动停下来就翻译新内容' : '打开后，滑动停下来就翻译'}</small>
          </span>
          <Switch on={auto} onClick={() => void update({ autoTranslate: !auto })} />
        </div>
        <Row icon={<Sparkles size={18} />} label="翻译服务" value={problem ? '未设置' : `${info.name} · ${model}`} warn={!!problem} onClick={() => go('service')} />
        <Row icon={<Settings2 size={18} />} label="更多设置" value={`v${st.version}`} onClick={() => go('more')} />
      </section>

      <section className="s-how">
        <h2>怎么用</h2>
        <div>
          <CircleDot size={17} />
          <span>
            <b>点悬浮球</b>
            {auto ? '暂停，再点一下继续' : '翻译这一屏，再点一下收起'}
          </span>
        </div>
        <div>
          <Hand size={17} />
          <span>
            <b>照常滑动</b>
            {auto ? '，停下来自动翻译新内容' : '，手指一碰译文就让开'}
          </span>
        </div>
        <div>
          <ListPlus size={17} />
          <span>
            <b>长按悬浮球</b>回复、复制、换语言、关闭
          </span>
        </div>
      </section>
    </>
  )
}
