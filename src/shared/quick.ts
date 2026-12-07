import type { Rect } from './types'

export const QUICK_W = 560
export const QUICK_MARGIN = 12
export const QUICK_GAP = 16
export const QUICK_RESERVE = 220
export const QUICK_DEFAULT_H = 140
export const QUICK_HEAD_H = 42
export const QUICK_MENU_H = 412
/** 透明外边距（DIP）：仅用于容纳卡片投影，绝不铺满屏幕。 */
export const QUICK_PAD_X = 24
export const QUICK_PAD_TOP = 16
export const QUICK_PAD_BOTTOM = 28

export type QuickOrigin =
  | { anchor: 'top'; x: number; top: number }
  | { anchor: 'bottom'; x: number; bottomY: number }

export interface QuickWindowLayout {
  /** 卡片主体在全局屏幕坐标系中的位置与尺寸（DIP） */
  card: { x: number; y: number; width: number; height: number }
  /** 独立悬浮 BrowserWindow 的全局屏幕边界（DIP） */
  bounds: { x: number; y: number; width: number; height: number }
  /** 卡片主体相对窗口左上角的偏移（CSS px） */
  cardLeft: number
  cardTop: number
  cardWidth: number
  menuUp: boolean
  /** 语言下拉面板在当前工作区内允许的最大高度（CSS px） */
  menuMaxH: number
}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v))
}

export function quickWidth(area: Rect) {
  return Math.max(0, Math.min(QUICK_W, area.w - 2 * QUICK_MARGIN))
}

/** 首次打开时的基准位置：跟随鼠标光标附近，优先放在光标下方，下方空间不足时翻到上方，并保证不出工作区。 */
export function initialQuickOrigin(cursor: { x: number; y: number } | null, area: Rect): QuickOrigin {
  const m = QUICK_MARGIN
  const w = quickWidth(area)
  const minX = area.x + m
  const maxX = Math.max(minX, area.x + area.w - w - m)
  const minY = area.y + m
  const maxBottom = area.y + area.h - m
  if (!cursor) {
    const top = clamp(Math.round(area.y + area.h * 0.26), minY, Math.max(minY, maxBottom - QUICK_RESERVE))
    return { anchor: 'top', x: clamp(Math.round(area.x + (area.w - w) / 2), minX, maxX), top }
  }
  const x = clamp(Math.round(cursor.x - w / 2), minX, maxX)
  const belowTop = Math.round(cursor.y + QUICK_GAP)
  if (belowTop + QUICK_RESERVE <= maxBottom) {
    return { anchor: 'top', x, top: Math.max(minY, belowTop) }
  }
  const aboveBottom = Math.round(cursor.y - QUICK_GAP)
  if (aboveBottom - QUICK_RESERVE >= minY) {
    return { anchor: 'bottom', x, bottomY: Math.min(maxBottom, aboveBottom) }
  }
  return { anchor: 'top', x, top: clamp(belowTop, minY, Math.max(minY, maxBottom - QUICK_RESERVE)) }
}

/** 拖动时把悬浮框钳制在工作区边界内。 */
export function clampQuickDrag(x: number, y: number, w: number, h: number, area: Rect): QuickOrigin {
  const m = QUICK_MARGIN
  const minX = area.x + m
  const maxX = Math.max(minX, area.x + area.w - w - m)
  const minY = area.y + m
  const maxY = Math.max(minY, area.y + area.h - h - m)
  return { anchor: 'top', x: Math.round(clamp(x, minX, maxX)), top: Math.round(clamp(y, minY, maxY)) }
}

/** 计算独立紧凑悬浮窗的全局 bounds 与内部卡片定位；语言下拉展开时按需向对应方向临时扩窗。 */
export function resolveQuickWindow(
  origin: QuickOrigin,
  actualH: number,
  area: Rect,
  menuOpen = false,
  menuH = 0
): QuickWindowLayout {
  const m = QUICK_MARGIN
  const width = quickWidth(area)
  const h = Math.max(1, Math.round(actualH > 0 ? actualH : QUICK_DEFAULT_H))
  const minX = area.x + m
  const maxX = Math.max(minX, area.x + area.w - width - m)
  const minY = area.y + m
  const maxBottom = area.y + area.h - m
  const cardX = clamp(Math.round(origin.x), minX, maxX)

  let cardY: number
  if (origin.anchor === 'bottom' && minY + h <= maxBottom) {
    const bottomY = clamp(Math.round(origin.bottomY), minY + h, maxBottom)
    cardY = bottomY - h
  } else {
    const preferredTop = origin.anchor === 'bottom' ? origin.bottomY - h : origin.top
    cardY = clamp(Math.round(preferredTop), minY, Math.max(minY, maxBottom - h))
  }

  const spaceBelow = Math.max(0, maxBottom - (cardY + QUICK_HEAD_H))
  const spaceAbove = Math.max(0, cardY - minY)
  const menuUp = spaceBelow < QUICK_MENU_H && spaceAbove > spaceBelow
  const availMenu = menuUp ? spaceAbove : spaceBelow
  const menuMaxH = Math.max(120, Math.min(QUICK_MENU_H, Math.round(availMenu)))

  const desiredMenuH = menuOpen ? Math.min(menuMaxH, Math.max(0, Math.round(menuH > 0 ? menuH : menuMaxH))) : 0
  const extraTop = menuOpen && menuUp ? desiredMenuH : 0
  const extraBottom = menuOpen && !menuUp ? Math.max(0, QUICK_HEAD_H + desiredMenuH - h) : 0

  return {
    card: { x: cardX, y: cardY, width, height: h },
    bounds: {
      x: cardX - QUICK_PAD_X,
      y: cardY - QUICK_PAD_TOP - extraTop,
      width: width + QUICK_PAD_X * 2,
      height: h + QUICK_PAD_TOP + QUICK_PAD_BOTTOM + extraTop + extraBottom
    },
    cardLeft: QUICK_PAD_X,
    cardTop: QUICK_PAD_TOP + extraTop,
    cardWidth: width,
    menuUp,
    menuMaxH
  }
}
