import { motion } from 'motion/react'
import { useMemo } from 'react'

// 长按悬浮球的菜单：围着悬浮球展开的一列胶囊。悬浮球本身是原生的（BubbleView），一直在最上面，点它收起菜单

export interface MenuItem {
  id: string
  label: string
  icon: React.ReactNode
  /** 退出这类操作：图标用红色 */
  danger?: boolean
}

interface Props {
  /** 悬浮球（CSS 像素） */
  orb: { x: number; y: number; size: number }
  vw: number
  vh: number
  safeTop: number
  safeBottom: number
  items: MenuItem[]
  onPick: (id: string) => void
}

/** 菜单弧线半径、相邻两项的间距、胶囊高度 */
const ARC = 132
const STEP = 54
const PILL = 44

export function OrbMenu({ orb, vw, vh, safeTop, safeBottom, items, onPick }: Props) {
  // 沿弧线排在球的内侧，图标在弧上、文字朝屏幕内；靠近顶部 / 底部时整列平移，不出屏幕
  const cx = orb.x + orb.size / 2
  const cy = orb.y + orb.size / 2
  const side = cx < vw / 2 ? 'left' : 'right'
  const spots = useMemo(() => {
    const lo = safeTop + 10 + PILL / 2
    const hi = vh - safeBottom - 10 - PILL / 2
    const span = (items.length - 1) * STEP
    const first = Math.max(lo, Math.min(hi - span, cy - span / 2))
    return items.map((_, i) => {
      const y = first + i * STEP
      const dy = Math.max(-0.96, Math.min(0.96, (y - cy) / ARC))
      const dx = ARC * Math.cos(Math.asin(dy))
      return { x: side === 'right' ? cx - dx : cx + dx, y }
    })
  }, [items, cx, cy, vh, safeTop, safeBottom, side])

  return items.map((it, i) => {
    const at = spots[i]
    const from = { x: cx - at.x, y: cy - at.y }
    return (
      <motion.button
        key={it.id}
        className={`m-fan ${side}${it.danger ? ' danger' : ''}`}
        style={side === 'right' ? { right: vw - at.x - PILL / 2, top: at.y - PILL / 2, height: PILL } : { left: at.x - PILL / 2, top: at.y - PILL / 2, height: PILL }}
        initial={{ ...from, scale: 0.3, opacity: 0 }}
        animate={{ x: 0, y: 0, scale: 1, opacity: 1 }}
        exit={{ ...from, scale: 0.3, opacity: 0, transition: { duration: 0.14 } }}
        transition={{ type: 'spring', stiffness: 560, damping: 32, delay: i * 0.022 }}
        onClick={() => onPick(it.id)}
      >
        <span className="m-fan-icon">{it.icon}</span>
        <span className="m-fan-label">{it.label}</span>
      </motion.button>
    )
  })
}
