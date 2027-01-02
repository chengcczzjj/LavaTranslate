import { motion } from 'motion/react'
import { ChevronRight, Copy, Languages, MessageSquareReply, Power, Repeat, ScanText, Settings2 } from 'lucide-react'

// 长按悬浮球的菜单：挨着悬浮球的一张卡片。悬浮球本身是原生的（BubbleView），一直在最上面，点它或点空白处收起

export type MenuAction = 'refresh' | 'auto' | 'lang' | 'reply' | 'copy' | 'settings' | 'quit'

interface Props {
  /** 悬浮球（CSS 像素） */
  orb: { x: number; y: number; size: number }
  vw: number
  vh: number
  safeTop: number
  safeBottom: number
  /** 译成哪种语言 */
  target: string
  auto: boolean
  /** 屏幕上有译文 */
  has: boolean
  active: boolean
  onPick: (id: MenuAction) => void
}

const WIDTH = 232
const ROW = 48
const FOOT = 46
const GAP = 12

export function OrbMenu({ orb, vw, vh, safeTop, safeBottom, target, auto, has, active, onPick }: Props) {
  const right = orb.x + orb.size / 2 > vw / 2
  const cy = orb.y + orb.size / 2
  const height = (has ? 5 : 4) * ROW + FOOT + 13
  const top = Math.max(safeTop + 10, Math.min(vh - safeBottom - 10 - height, cy - height / 2))
  const row = (id: MenuAction, icon: React.ReactNode, label: string, end?: React.ReactNode) => (
    <button className="m-item" style={{ height: ROW }} onClick={() => onPick(id)}>
      {icon}
      <span>{label}</span>
      {end}
    </button>
  )
  return (
    <motion.div
      className="m-menu"
      style={{ top, width: WIDTH, transformOrigin: `${right ? '100%' : '0%'} ${cy - top}px`, ...(right ? { right: vw - orb.x + GAP } : { left: orb.x + orb.size + GAP }) }}
      initial={{ opacity: 0, scale: 0.86 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.94, transition: { duration: 0.12 } }}
      transition={{ type: 'spring', stiffness: 520, damping: 36 }}
    >
      {row('refresh', <ScanText size={19} />, active && has ? '重新翻译' : '翻译这一屏')}
      <button className="m-item" style={{ height: ROW }} role="switch" aria-checked={auto} onClick={() => onPick('auto')}>
        <Repeat size={18} />
        <span>自动翻译</span>
        <i className={`m-switch${auto ? ' on' : ''}`} />
      </button>
      {row(
        'lang',
        <Languages size={19} />,
        '译成',
        <em>
          {target} <ChevronRight size={15} />
        </em>
      )}
      {row('reply', <MessageSquareReply size={19} />, has ? '回复对方' : '输入翻译')}
      {has && row('copy', <Copy size={18} />, '复制全部译文')}
      <div className="m-foot" style={{ height: FOOT }}>
        <button onClick={() => onPick('settings')}>
          <Settings2 size={16} /> 设置
        </button>
        <button onClick={() => onPick('quit')}>
          <Power size={15} /> 关闭
        </button>
      </div>
    </motion.div>
  )
}
