import type { Rect } from '@shared/types'

export const QUICK_W = 560
export const QUICK_MARGIN = 12
export const QUICK_GAP = 16
export const QUICK_RESERVE = 220
const QUICK_HEAD_H = 42
const QUICK_MENU_H = 380

export type QuickOrigin =
  | { anchor: 'top'; x: number; top: number }
  | { anchor: 'bottom'; x: number; bottomY: number }

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v))
}

/** 当前屏幕内可用于摆放快速翻译框的工作区（相对显示器左上角的 CSS 像素） */
export function quickArea(vw: number, vh: number, workArea?: Rect | null): Rect {
  if (!workArea || workArea.w <= 0 || workArea.h <= 0) return { x: 0, y: 0, w: vw, h: vh }
  const x = clamp(workArea.x, 0, vw)
  const y = clamp(workArea.y, 0, vh)
  const w = Math.max(0, Math.min(vw, workArea.x + workArea.w) - x)
  const h = Math.max(0, Math.min(vh, workArea.y + workArea.h) - y)
  return w > 0 && h > 0 ? { x, y, w, h } : { x: 0, y: 0, w: vw, h: vh }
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

/** 结合当前实测高度计算最终定位样式与语言菜单展开方向，避免内容展开后超出屏幕。 */
export function resolveQuickLayout(origin: QuickOrigin, actualH: number, vw: number, vh: number, area: Rect) {
  const m = QUICK_MARGIN
  const width = quickWidth(area)
  const h = actualH > 0 ? actualH : 140
  const minX = area.x + m
  const maxX = Math.max(minX, area.x + area.w - width - m)
  const minY = area.y + m
  const maxBottom = area.y + area.h - m
  const left = clamp(origin.x, minX, maxX)

  let top: number
  let style: { left: number; top?: number; bottom?: number; width: number }
  if (origin.anchor === 'bottom' && minY + h <= maxBottom) {
    const bottomY = clamp(origin.bottomY, minY + h, maxBottom)
    top = bottomY - h
    style = { left, bottom: vh - bottomY, width }
  } else {
    const preferredTop = origin.anchor === 'bottom' ? origin.bottomY - h : origin.top
    top = clamp(preferredTop, minY, Math.max(minY, maxBottom - h))
    style = { left, top, width }
  }

  const spaceBelow = maxBottom - (top + QUICK_HEAD_H)
  const spaceAbove = top - minY
  const menuUp = spaceBelow < QUICK_MENU_H && spaceAbove > spaceBelow
  return { style, menuUp, top }
}
