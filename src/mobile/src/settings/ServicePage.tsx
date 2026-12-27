import { AnimatePresence } from 'motion/react'
import { AlertCircle, Check, Cpu, ExternalLink, Eye, EyeOff, KeyRound, RefreshCw, Search, X, Zap } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { detectProvider } from '@core/detect'
import { sortByPriceIn, type ModelPrice, type PriceTable } from '@core/prices'
import { OpenAIEngine } from '@core/translator'
import { AMBIGUOUS_KEY_PROVIDERS, LANGUAGES, PROVIDERS, providerByKeyFormat, providerInfo, type ProviderConfig, type ProviderId } from '@shared/types'
import prices from '../../../../resources/model-prices.json'
import testPng from '../../../../resources/test.png?inline'
import { call } from '../bridge'
import { engineFor, engineProblem, type MobileSettings as S } from '../engine'
import { PageHead, Row, Sheet, type Update } from './ui'

/** 手机上不提供 ChatGPT 账号登录（桌面版也还在验证中） */
const MOBILE_PROVIDERS = PROVIDERS.filter((p) => p.id !== 'chatgpt')
/** 拉模型列表、验证 Key：网络不通时尽快给出结果，不重试 */
const LOOKUP = { timeout: 12_000, maxRetries: 0 }
const NON_CHAT = /(embed|tts|whisper|dall-?e|imagen|image-gen|-image|audio|realtime|moderation|transcri|rerank|sora|veo|speech|search-preview|aqa|live)/i

// 先选服务商，再填它的 Key：官方渠道只填 Key（接口地址固定），自定义才填接口地址。
// 保存时直接存到所选服务商（不再挨家试探，国内网络下试探 OpenAI 会卡很久）；
// Key 的格式明显属于另一家（AIza → Gemini、sk-ant- → Claude…）时自动切过去。保存后拉一次模型列表验证 Key，并选好推荐模型
export function ServicePage({ s, update, sheet, setSheet, insets, onBack }: { s: S; update: Update; sheet: boolean; setSheet: (open: boolean) => void; insets: { top: number; bottom: number; ime: number }; onBack: () => void }) {
  const info = providerInfo(s.provider)
  return (
    <>
      <PageHead title="翻译服务" onBack={onBack} />
      <section className="s-card">
        <p className="s-desc">选一个服务，填上它的 API Key。只有截到的屏幕内容会发给它。</p>
        <div className="s-providers">
          {MOBILE_PROVIDERS.map((p) => {
            const has = !!s.providers[p.id]?.key
            return (
              <button key={p.id} className={`s-prov${p.id === info.id ? ' on' : ''}`} onClick={() => p.id !== info.id && void update({ provider: p.id })}>
                <span className="s-mark sm" style={{ background: p.color }}>
                  {p.name.slice(0, 1)}
                </span>
                <span className="s-prov-name">{p.name}</span>
                {has && <span className="s-prov-dot" title="已填 Key" />}
              </button>
            )
          })}
        </div>
        {/* 换服务商时整块重建，输入框、提示都回到该服务商自己的状态 */}
        <ProviderSetup key={info.id} s={s} update={update} openModels={() => setSheet(true)} />
      </section>
      {!engineProblem(s) && (
        <button className="s-btn primary wide" onClick={onBack}>
          <Check size={16} strokeWidth={3} /> 设置好了，返回
        </button>
      )}
      <AnimatePresence>{sheet && <ModelSheet s={s} update={update} onClose={() => setSheet(false)} insets={insets} />}</AnimatePresence>
    </>
  )
}

type Verify = { state: 'run'; text: string } | { state: 'ok'; text: string } | { state: 'err'; text: string; switchTo?: ProviderId }

function ProviderSetup({ s, update, openModels }: { s: S; update: Update; openModels: () => void }) {
  const info = providerInfo(s.provider)
  const conf = s.providers[info.id]
  const custom = info.id === 'custom'
  const [key, setKey] = useState('')
  const [show, setShow] = useState(false)
  const [url, setUrl] = useState(custom ? (conf?.baseUrl ?? '') : '')
  const [busy, setBusy] = useState(false)
  const [verify, setVerify] = useState<Verify | null>(null)
  const [test, setTest] = useState<{ state: 'run' | 'ok' | 'err'; text: string } | null>(null)
  const urlChanged = custom && url.trim().toLowerCase() !== (conf?.baseUrl ?? '').toLowerCase()

  /** 用已保存的 Key 拉模型列表：验证 Key，顺便在还没选模型时选上推荐的 */
  const check = async (id: ProviderId, note = '') => {
    const pi = providerInfo(id)
    setVerify({ state: 'run', text: `${note}正在验证…` })
    try {
      const p = await call<ProviderConfig>('provider', { id })
      const baseURL = (p.baseUrl || pi.baseUrl).replace(/\/+$/, '')
      const ids = await new OpenAIEngine({ baseURL, apiKey: p.key }, 'x', LOOKUP).listModels()
      // 验证期间用户可能已经手动选了模型：以最新的为准
      const now = await call<ProviderConfig>('provider', { id })
      let picked = now.model
      if (!picked) {
        picked = pi.suggest.find((m) => ids.includes(m)) ?? ''
        if (picked) await update({ providers: { [id]: { model: picked } } })
      }
      setVerify({ state: 'ok', text: `${note}Key 可用${picked ? `，已选推荐模型 ${picked}` : ''}` })
    } catch (e) {
      const err: Verify = { state: 'err', text: note + explain(e, pi.tags.includes('需要代理')) }
      setVerify(err)
      // sk- 开头的几家格式一样：Key 不对时看看是不是别家的
      if (isAuthError(e) && AMBIGUOUS_KEY_PROVIDERS.includes(id)) {
        const p = await call<ProviderConfig>('provider', { id })
        const r = await detectProvider(p.key).catch(() => null)
        if (r?.provider && r.provider !== id) setVerify({ ...err, text: `${note}这个 Key 不是 ${pi.name} 的，看起来是 ${providerInfo(r.provider).name} 的`, switchTo: r.provider })
      }
    }
  }

  const save = async () => {
    const k = key.trim()
    if (custom && !url.trim()) return setVerify({ state: 'err', text: '请先填写接口地址' })
    if (!k && !urlChanged) return
    setBusy(true)
    // 格式能确定是别家的 Key：自动切换过去
    const byFormat = k && !custom ? providerByKeyFormat(k) : null
    const id = byFormat && byFormat !== info.id ? byFormat : info.id
    const note = id !== info.id ? `这是 ${providerInfo(id).name} 的 Key，已切换过去。` : ''
    const switched = id !== info.id
    // 切到别家时本组件会在 update 后立刻重建，先记下 pendingCheck，避免新组件挂载时漏掉验证
    if (switched) pendingCheck = { id, note }
    try {
      const baseUrl = url.trim().replace(/^https?:\/\//i, (m) => m.toLowerCase())
      if (custom && baseUrl !== url) setUrl(baseUrl)
      await update({ provider: id, providers: { [id]: { ...(k ? { key: k } : {}), ...(custom ? { baseUrl } : {}) } } })
      setKey('')
      if (!k && !conf?.key) setVerify({ state: 'ok', text: '接口地址已保存，再填上 API Key' })
      else if (!switched) await check(id, note)
    } catch (e) {
      if (switched && pendingCheck?.id === id) pendingCheck = null
      throw e
    } finally {
      setBusy(false)
    }
  }

  // 刚因 Key 格式切换过来：接着验证
  useEffect(() => {
    if (pendingCheck?.id === info.id) {
      const { id, note } = pendingCheck
      pendingCheck = null
      void check(id, note)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const clear = async () => {
    await update({ providers: { [info.id]: { key: '', model: '' } } })
    setVerify(null)
    setTest(null)
  }

  const runTest = async () => {
    setTest({ state: 'run', text: '正在测试…' })
    const p = await call<ProviderConfig>('provider', { id: s.provider })
    const eng = engineFor({ ...s, providers: { ...s.providers, [s.provider]: p } })
    if (!eng) return setTest({ state: 'err', text: '还没有填好 Key 或选择模型' })
    const img = await loadImage(testPng)
    const t0 = performance.now()
    let got = ''
    try {
      await eng.translate(
        {
          image: { base64: testPng.split(',')[1], mediaType: 'image/png', width: img.width, height: img.height },
          lines: [{ id: 1, text: 'Good morning!', score: 1, box: { x: 8, y: 8, w: img.width - 16, h: img.height - 16 } }],
          target: LANGUAGES.find((l) => l.code === s.targetLang) ?? LANGUAGES[0],
          styleHint: ''
        },
        (ev) => {
          if (ev.type === 'block') got = ev.block.translation
        },
        new AbortController().signal
      )
      setTest({ state: 'ok', text: `「Good morning!」→「${got}」 · ${((performance.now() - t0) / 1000).toFixed(1)} s` })
    } catch (e) {
      setTest({ state: 'err', text: (e as Error).message })
    }
  }

  return (
    <div className="s-setup">
      <div className="s-setup-head">
        <span className="s-mark" style={{ background: info.color }}>
          {info.name.slice(0, 1)}
        </span>
        <div className="s-setup-title">
          <div>{info.name}</div>
          <div className="s-small">{info.blurb}</div>
        </div>
        {info.tags.length > 0 && (
          <div className="s-tags">
            {info.tags.map((t) => (
              <span key={t} className={`s-tag${t === '需要代理' ? ' warn' : ''}`}>
                {t}
              </span>
            ))}
          </div>
        )}
      </div>

      {custom && (
        <label className="s-label">
          接口地址
          <input
            className="s-input mono"
            type="url"
            inputMode="url"
            placeholder="https://…/v1（中转站、Ollama、LM Studio 等）"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
          />
        </label>
      )}

      <label className="s-label">
        API Key
        {conf?.key && (
          <span className="s-saved">
            <Check size={12} strokeWidth={3} /> 已保存 {conf.key}
            <button className="s-link" onClick={() => void clear()}>
              清除
            </button>
          </span>
        )}
      </label>
      <div className="s-keybox">
        <KeyRound size={16} className="s-keyicon" />
        <input
          className="s-input mono"
          type={show ? 'text' : 'password'}
          placeholder={conf?.key ? '粘贴新的 Key 可替换' : `粘贴 ${info.name} 的 Key${info.keyHint ? `（${info.keyHint} 开头）` : ''}`}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void save()}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <button className="s-icon-btn" onClick={() => setShow((v) => !v)}>
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
        <button className="s-btn primary" disabled={busy || (!key.trim() && !urlChanged)} onClick={() => void save()}>
          {busy ? <RefreshCw size={14} className="spin" /> : '保存'}
        </button>
      </div>

      {verify && (
        <div className={`s-msg ${verify.state}`}>
          {verify.state === 'run' ? <RefreshCw size={13} className="spin" /> : verify.state === 'ok' ? <Check size={13} strokeWidth={3} /> : <AlertCircle size={13} />}
          <span>
            {verify.text}
            {verify.state === 'ok' && conf?.key && !conf.model && '，请选择一个模型'}
          </span>
          {verify.state === 'err' && verify.switchTo && (
            <button className="s-btn sm" onClick={() => void moveKey(info.id, verify.switchTo!, update)}>
              改存到 {providerInfo(verify.switchTo).name}
            </button>
          )}
        </div>
      )}

      {!conf?.key && (info.keyUrl || info.steps.length > 0) && (
        <div className="s-steps">
          <ol>
            {info.steps.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
          {info.tip && <p className="s-small">{info.tip}</p>}
          {info.keyUrl && (
            <button className="s-btn" onClick={() => void call('openUrl', { url: info.keyUrl })}>
              <ExternalLink size={14} /> {info.keyUrlLabel}
            </button>
          )}
        </div>
      )}

      {conf?.key && (
        <>
          <Row icon={<Cpu size={17} />} label="模型" value={conf.model || '请选择'} warn={!conf.model} onClick={openModels} />
          <div className="s-test">
            <button className="s-btn" onClick={() => void runTest()} disabled={test?.state === 'run' || !conf.model}>
              <Zap size={14} /> 测试
            </button>
            {test && <span className={`s-test-text ${test.state}`}>{test.text}</span>}
          </div>
        </>
      )}
    </div>
  )
}

/** 保存后因 Key 格式切换到别家：新服务商的面板挂载后接着验证 */
let pendingCheck: { id: ProviderId; note: string } | null = null

/** 把 Key 从一家挪到另一家（验证时发现填错了服务商） */
async function moveKey(from: ProviderId, to: ProviderId, update: Update) {
  const p = await call<ProviderConfig>('provider', { id: from })
  pendingCheck = { id: to, note: '' }
  await update({ provider: to, providers: { [to]: { key: p.key }, [from]: { key: '', model: '' } } })
}

function isAuthError(e: unknown) {
  const status = (e as { status?: number }).status
  return status === 401 || status === 403 || /api[ _-]?key|unauthori[sz]ed|authenticat|invalid.*key/i.test((e as Error)?.message ?? '')
}

/** 把接口错误说成人话 */
function explain(e: unknown, needsProxy: boolean) {
  if (isAuthError(e)) return 'Key 无效或已停用，请检查是否复制完整、是否选对了服务商'
  const msg = (e as Error)?.message ?? String(e)
  const status = (e as { status?: number }).status
  if (!status && /fetch|network|connect|timed? ?out|abort|网络|连接/i.test(msg)) return needsProxy ? '连不上服务（国内网络需要开代理）' : '连不上服务，请检查网络'
  if (status === 429) return '请求过于频繁或额度不足'
  if (status === 404) return '接口地址不对（自定义服务通常以 /v1 结尾）'
  return `验证失败：${msg}`
}

function ModelSheet({ s, update, onClose, insets }: { s: S; update: Update; onClose: () => void; insets: { top: number; bottom: number; ime: number } }) {
  const info = providerInfo(s.provider)
  const [state, setState] = useState<{ load: boolean; list: ModelPrice[]; err?: string }>({ load: true, list: [] })
  const [q, setQ] = useState('')

  const load = useCallback(async () => {
    setState((v) => ({ ...v, load: true, err: undefined }))
    try {
      const p = await call<ProviderConfig>('provider', { id: info.id })
      const baseURL = (p.baseUrl || info.baseUrl).replace(/\/+$/, '')
      const ids = await new OpenAIEngine({ baseURL, apiKey: p.key }, 'x', LOOKUP).listModels()
      setState({ load: false, list: sortByPriceIn(prices as unknown as PriceTable, ids) })
    } catch (e) {
      setState({ load: false, list: [], err: explain(e, info.tags.includes('需要代理')) })
    }
  }, [info.id, info.baseUrl, info.tags])

  useEffect(() => void load(), [load])

  // 先收起面板再保存：不让一次慢的保存卡住界面
  const choose = (model: string) => {
    onClose()
    void update({ providers: { [info.id]: { model } } })
  }
  const needle = q.trim().toLowerCase()
  const list = useMemo(() => state.list.filter((m) => !NON_CHAT.test(m.id) && m.id.toLowerCase().includes(needle)), [state.list, needle])
  const manual = needle && !state.list.some((m) => m.id.toLowerCase() === needle) ? q.trim() : ''
  const current = s.providers[info.id]?.model

  return (
    <Sheet bottom={insets.bottom} ime={insets.ime} top={insets.top} onClose={onClose}>
      <div className="s-sheet-head">
        <span>选择模型 · {info.name}</span>
        <button className="s-icon-btn" onClick={() => void load()} disabled={state.load}>
          <RefreshCw size={15} className={state.load ? 'spin' : ''} />
        </button>
        <button className="s-icon-btn" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="s-search">
        <Search size={15} />
        <input placeholder="搜索，或直接输入模型名" autoCapitalize="off" autoCorrect="off" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && manual && choose(manual)} spellCheck={false} />
      </div>
      <div className="s-models">
        {manual && (
          <button className="s-model" onClick={() => choose(manual)}>
            <span className="s-model-id">使用「{manual}」</span>
          </button>
        )}
        {state.err && <div className="s-msg err">{state.err}</div>}
        {state.load && !state.list.length && <div className="s-loading">正在获取模型列表…</div>}
        {list.map((m) => {
          const rec = info.suggest.includes(m.id)
          return (
            <button key={m.id} className={`s-model${m.id === current ? ' on' : ''}`} onClick={() => choose(m.id)}>
              <span className="s-model-id">
                {m.id}
                {rec && <em>推荐</em>}
                {m.vision === false && <i>不能看图</i>}
              </span>
              {m.id === current ? <Check size={16} strokeWidth={3} className="s-model-check" /> : <span className="s-model-price">{m.perCall == null ? '—' : `${money(m.perCall * 1000)} / 千次`}</span>}
            </button>
          )
        })}
      </div>
    </Sheet>
  )
}

function money(v: number) {
  if (v < 0.01) return '<$0.01'
  return '$' + (v < 1 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toString())
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}
