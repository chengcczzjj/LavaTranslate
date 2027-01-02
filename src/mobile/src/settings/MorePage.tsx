import { motion } from 'motion/react'
import { AlertCircle, BatteryLow, Check, CircleDot, ExternalLink, Languages, Lightbulb, MessageSquareReply, RefreshCw, ShieldCheck, Sparkles, Timer, Type } from 'lucide-react'
import { useState } from 'react'
import { call } from '../bridge'
import type { MobileSettings as S } from '../engine'
import { PageHead, Toggle, type Status, type Update } from './ui'

/** 不常动的设置都在这里：翻译偏好、快捷开关、省电、后台运行、更新 */
export function MorePage({ s, st, u, update, onBack }: { s: S; st: Status; u: UpdateInfo | null; update: Update; onBack: () => void }) {
  return (
    <>
      <PageHead title="更多设置" onBack={onBack} />
      <OrbCard s={s} update={update} />
      <PrefsCard s={s} update={update} />
      <TilesCard />
      <PowerCard s={s} update={update} />
      <KeepAliveCard st={st} />
      <UpdateCard s={s} u={u} update={update} />
      <footer className="s-foot">
        <button onClick={() => void call('openUrl', { url: 'https://github.com/chengcczzjj/LavaTranslate' })}>
          <ExternalLink size={14} /> 开源项目 · MIT
        </button>
        <span>文字识别在手机本地完成；只有截到的屏幕内容会发给你配置的翻译服务。</span>
      </footer>
    </>
  )
}

const SIZES = [
  { id: 'small', label: '小' },
  { id: 'medium', label: '中' },
  { id: 'large', label: '大' }
] as const

function OrbCard({ s, update }: { s: S; update: Update }) {
  return (
    <section className="s-card">
      <h2>悬浮球</h2>
      <div className="s-stack">
        <div>
          <div className="s-field-head">
            <CircleDot size={15} /> 大小
          </div>
          <div className="s-langs">
            {SIZES.map((o) => (
              <button key={o.id} className={`s-lang${s.bubbleSize === o.id ? ' on' : ''}`} onClick={() => void update({ bubbleSize: o.id })}>
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <Toggle
          icon={<Lightbulb size={16} />}
          title="操作引导"
          desc="第一次用到某个功能时，在悬浮球旁边说明一次。关掉再打开会重新说明"
          on={s.guide}
          onClick={() => void update(s.guide ? { guide: false } : { guide: true, guideSeen: '' })}
        />
      </div>
    </section>
  )
}

function PrefsCard({ s, update }: { s: S; update: Update }) {
  const [hint, setHint] = useState(s.styleHint)
  return (
    <section className="s-card">
      <h2>翻译偏好</h2>
      <div className="s-stack">
        <Toggle
          icon={<MessageSquareReply size={16} />}
          title="聊天时提示回复"
          desc="翻译的是聊天、评论时，悬浮球上出现绿色小圆点：长按它，用自己的语言写，自动译成对方的语言"
          on={s.replyAssist}
          onClick={() => void update({ replyAssist: !s.replyAssist })}
        />
        <Toggle
          icon={<Type size={16} />}
          title="人名、品牌保留原文"
          desc="关闭时尽量全部翻译"
          on={!!s.keepProperNouns}
          onClick={() => void update({ keepProperNouns: !s.keepProperNouns })}
        />
        <div>
          <div className="s-field-head">
            <Sparkles size={15} /> 翻译风格（可不填）
          </div>
          <input
            className="s-input"
            placeholder="例如：游戏术语保留英文；语气口语化"
            value={hint}
            onChange={(e) => setHint(e.target.value)}
            onBlur={() => hint !== s.styleHint && void update({ styleHint: hint })}
          />
        </div>
      </div>
    </section>
  )
}

// 下拉快捷开关：不打开应用，直接翻译眼前的页面
function TilesCard() {
  const [tile, setTile] = useState<Record<string, 'added' | 'manual' | ''>>({})
  const add = async (id: string) => {
    let r: 'added' | 'manual' | ''
    try {
      r = (await call<string>('addTile', { quick: id === 'quick' })) === 'declined' ? '' : 'added'
    } catch {
      r = 'manual'
    }
    setTile((t) => ({ ...t, [id]: r }))
  }
  return (
    <section className="s-card">
      <h2>下拉快捷开关</h2>
      <p className="s-desc">在任何应用里下拉通知栏就能用，不用先打开 LavaTranslate。</p>
      <div className="s-tiles">
        {[
          { id: 'translate', label: '翻译屏幕', icon: <Languages size={15} /> },
          { id: 'quick', label: '快捷回复', icon: <MessageSquareReply size={15} /> }
        ].map((t) => (
          <button key={t.id} className="s-btn" disabled={tile[t.id] === 'added'} onClick={() => void add(t.id)}>
            {tile[t.id] === 'added' ? <Check size={14} strokeWidth={3} /> : t.icon}
            {tile[t.id] === 'added' ? '已添加' : `添加「${t.label}」`}
          </button>
        ))}
      </div>
      {Object.values(tile).includes('manual') && <p className="s-small s-after">这台手机要手动添加：下拉通知栏 → 点编辑（铅笔图标）→ 把「翻译屏幕」「快捷回复」拖进去</p>}
    </section>
  )
}

const IDLE_EXIT = [
  { min: 30, label: '30 分钟' },
  { min: 60, label: '1 小时' },
  { min: 180, label: '3 小时' },
  { min: 0, label: '从不' }
]

function PowerCard({ s, update }: { s: S; update: Update }) {
  return (
    <section className="s-card">
      <h2>省电</h2>
      <div className="s-stack">
        <div>
          <div className="s-field-head">
            <Timer size={15} /> 多久没翻译就自动关闭
          </div>
          <div className="s-langs">
            {IDLE_EXIT.map((o) => (
              <button key={o.min} className={`s-lang${s.idleExit === o.min ? ' on' : ''}`} onClick={() => void update({ idleExit: o.min })}>
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <Toggle
          icon={<BatteryLow size={16} />}
          title="省电模式下自动关闭"
          desc="手机进入省电模式时关掉翻译"
          on={s.saverExit}
          onClick={() => void update({ saverExit: !s.saverExit })}
        />
      </div>
    </section>
  )
}

const BRAND_TIPS: { match: RegExp; name: string; steps: string[] }[] = [
  {
    match: /vivo|iqoo/i,
    name: 'vivo / iQOO',
    steps: ['设置 → 电池 → 后台耗电管理 → LavaTranslate → 允许后台高耗电', 'i管家 → 应用管理 → 权限管理 → 自启动 → 打开 LavaTranslate', '应用信息 → 权限 → 后台弹出界面 → 允许（点悬浮球重新开启录屏时要用）', '最近任务里把 LavaTranslate 下拉锁定']
  },
  {
    match: /xiaomi|redmi|poco/i,
    name: '小米 / 红米',
    steps: ['应用信息 → 省电策略 → 无限制', '应用信息 → 自启动 → 打开', '应用信息 → 权限管理 → 后台弹出界面 → 允许（点悬浮球重新开启录屏时要用）', '最近任务里长按 LavaTranslate → 锁定']
  },
  {
    match: /oppo|oneplus|realme/i,
    name: 'OPPO / 一加 / realme',
    steps: ['应用信息 → 耗电管理 → 允许后台运行、允许自启动', '最近任务里把 LavaTranslate 锁定']
  },
  {
    match: /honor|huawei/i,
    name: '荣耀 / 华为',
    steps: ['设置 → 电池 → 启动管理 → LavaTranslate → 改为手动管理，三项全开', '最近任务里把 LavaTranslate 下拉锁定']
  }
]

function KeepAliveCard({ st }: { st: Status }) {
  const tip = BRAND_TIPS.find((b) => b.match.test(st.brand))
  if (st.battery && !tip) return null
  return (
    <section className="s-card">
      <h2>悬浮球自己消失了？</h2>
      <p className="s-desc">有些手机会清理后台应用。照下面设置一次，悬浮球就不会被关掉。</p>
      {!st.battery && (
        <button className="s-btn wide" onClick={() => void call('requestBattery')}>
          <ShieldCheck size={15} /> 允许在后台运行
        </button>
      )}
      {tip && (
        <div className="s-brand">
          <div className="s-brand-title">{tip.name}（不同系统版本的位置可能略有不同）</div>
          <ol>
            {tip.steps.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
          <button className="s-btn sm" onClick={() => void call('openAppDetails')}>
            打开应用信息
          </button>
        </div>
      )}
    </section>
  )
}

export interface UpdateInfo {
  state: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
  version: string
  next?: string
  notes?: string
  size?: number
  percent: number
  message: string
}

function UpdateCard({ s, u, update }: { s: S; u: UpdateInfo | null; update: Update }) {
  const [hint, setHint] = useState('')
  if (!u) return null
  const install = async () => {
    const r = await call<string>('update.install')
    setHint(r === 'permission' ? '请在打开的页面里允许 LavaTranslate「安装未知应用」，返回后会自动继续安装' : '')
  }
  const mb = u.size ? `${(u.size / 1048576).toFixed(0)} MB` : ''
  return (
    <section className="s-card" id="update">
      <h2>版本与更新</h2>
      <div className="s-upd-head">
        <span>
          当前版本 <b>v{u.version}</b>
        </span>
        <button className="s-btn sm" disabled={u.state === 'checking' || u.state === 'downloading' || u.state === 'installing'} onClick={() => void call('update.check')}>
          {u.state === 'checking' ? <RefreshCw size={13} className="spin" /> : <RefreshCw size={13} />} 检查更新
        </button>
      </div>

      {u.state === 'latest' && (
        <div className="s-msg ok">
          <Check size={13} strokeWidth={3} />
          <span>已是最新版本</span>
        </div>
      )}
      {u.state === 'error' && (
        <div className="s-msg err">
          <AlertCircle size={13} />
          <span>{u.message}</span>
        </div>
      )}

      {(u.state === 'available' || u.state === 'downloading' || u.state === 'ready' || u.state === 'installing') && u.next && (
        <div className="s-upd">
          <div className="s-upd-title">
            <Sparkles size={15} /> 新版本 v{u.next}
            {mb && <span className="s-small">{mb}</span>}
          </div>
          {u.notes && <div className="s-upd-notes">{plainNotes(u.notes)}</div>}
          {u.state === 'downloading' ? (
            <div className="s-upd-progress">
              <div className="s-bar">
                <motion.div className="s-bar-fill" animate={{ width: `${u.percent}%` }} transition={{ type: 'spring', stiffness: 120, damping: 24 }} />
              </div>
              <span className="s-small">{u.percent}%</span>
              <button className="s-link" onClick={() => void call('update.cancel')}>
                取消
              </button>
            </div>
          ) : u.state === 'available' ? (
            <button className="s-btn primary wide" onClick={() => void call('update.download')}>
              下载并安装
            </button>
          ) : (
            <button className="s-btn primary wide" disabled={u.state === 'installing'} onClick={() => void install()}>
              {u.state === 'installing' ? <RefreshCw size={14} className="spin" /> : null}
              {u.state === 'installing' ? '正在打开系统安装器…' : '安装更新'}
            </button>
          )}
          {u.message && <div className="s-small">{u.message}</div>}
          {hint && <div className="s-small warn">{hint}</div>}
        </div>
      )}

      <Toggle
        icon={<RefreshCw size={16} />}
        title="自动检查更新"
        desc="每天检查一次；连着 Wi-Fi 会自动下载好，通知你安装"
        on={s.autoUpdate}
        onClick={() => void update({ autoUpdate: !s.autoUpdate })}
      />
    </section>
  )
}

/** 发布说明是 Markdown：去掉标题、加粗等符号，只留文字 */
function plainNotes(md: string) {
  return md
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim()
}
