import { motion } from 'motion/react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { ProviderConfig, ProviderId } from '@shared/types'
import type { MobileSettings as S } from '../engine'

/** 原生的状态（SettingsActivity.status） */
export interface Status {
  /** 「显示在其他应用上层」权限 */
  overlay: boolean
  notifications: boolean
  /** 悬浮球开着，可以翻译 */
  running: boolean
  paused: boolean
  /** 不受电池优化限制 */
  battery: boolean
  brand: string
  sdk: number
  version: string
}

export type Patch = Partial<Omit<S, 'providers'>> & { providers?: Partial<Record<ProviderId, Partial<ProviderConfig>>> }
export type Update = (p: Patch) => Promise<void>

export function Switch({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <button className={`s-switch${on ? ' on' : ''}`} onClick={onClick} role="switch" aria-checked={on}>
      <motion.span className="s-knob" layout transition={{ type: 'spring', stiffness: 700, damping: 36 }} />
    </button>
  )
}

/** 开关一行：图标、标题、说明 */
export function Toggle({ icon, title, desc, on, onClick }: { icon: React.ReactNode; title: string; desc: string; on: boolean; onClick: () => void }) {
  return (
    <div className="s-toggle-row">
      {icon}
      <div>
        <div className="s-toggle-title">{title}</div>
        <div className="s-small">{desc}</div>
      </div>
      <Switch on={on} onClick={onClick} />
    </div>
  )
}

/** 点进去的一行：左边是什么，右边是现在的值 */
export function Row({ icon, label, value, warn, onClick }: { icon: React.ReactNode; label: string; value?: string; warn?: boolean; onClick: () => void }) {
  return (
    <button className="s-row" onClick={onClick}>
      {icon}
      <span className="s-row-label">{label}</span>
      <span className={`s-row-value${warn ? ' warn' : ''}`}>{value}</span>
      <ChevronRight size={16} className="s-row-chev" />
    </button>
  )
}

/** 子页的标题栏 */
export function PageHead({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <header className="s-page-head">
      <button className="s-icon-btn" onClick={onBack} aria-label="返回">
        <ChevronLeft size={22} />
      </button>
      <h1>{title}</h1>
    </header>
  )
}

/** 从底部升起的面板 */
export function Sheet({ bottom, ime = 0, top = 0, onClose, children }: { bottom: number; ime?: number; top?: number; onClose: () => void; children: React.ReactNode }) {
  return (
    <>
      <motion.div className="s-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} />
      <motion.div
        className="s-sheet"
        style={{
          bottom: ime,
          paddingBottom: (ime > 0 ? 0 : bottom) + 12,
          ...(ime > 0 ? { maxHeight: `calc(100vh - ${ime + top + 12}px)` } : {})
        }}
        initial={{ y: '100%' }}
        animate={{ y: 0 }}
        exit={{ y: '100%', transition: { duration: 0.2 } }}
        transition={{ type: 'spring', stiffness: 420, damping: 40 }}
      >
        <div className="s-sheet-grip" />
        {children}
      </motion.div>
    </>
  )
}
