import type { BlockColors, OcrLine, TranslatedBlock } from '@shared/types'
import { breakLines, ellipsizeProse, familyFor, fontOf, inkFactor, isCjk, longUnit, measure, mostlyCjk, MONO, quantizeFs, scriptRatio, segmentGraphemes, tokenize, wrapProse, type Slot } from './fit'
import { layoutBubble } from './bubble-layout'

export const PATCH_PAD = 2

/** emoji（含肤色、组合序列）；© ® ™ 这类默认按文字显示的符号不算 */
const EMOJI = /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)(?:\u200D(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F?))*/gu

export interface Piece extends Slot {
  text: string
  bg: string
  vertical?: boolean
  sideways?: 'sideways-rl' | 'sideways-lr'
}

export interface Layout {
  key: string
  pieces: Piece[]
  patches: Piece[]
  truncated: boolean
  fullText: string
  fontSize: number
  fg: string
  family: string
  weight: number
  align: 'left' | 'center' | 'right'
  box: Slot
}

export interface IncrementalLayoutState {
  lines: OcrLine[]
  colors: Record<number, BlockColors>
  scale: number
  width: number
  height: number
  targetLang: string
  lineMap: Map<number, OcrLine>
  blocks: TranslatedBlock[]
  safeIndex: number
  layouts: Layout[]
  occupied: Slot[]
  handled: Set<string>
}

/** 按流式到达顺序占位，后到的译文既避让所有原文，也避让已经排好的译文。 */
export function layoutBlocks(
  blocks: TranslatedBlock[], lines: OcrLine[], colors: Record<number, BlockColors>,
  scale: number, width: number, height: number, targetLang: string
): Layout[] {
  return layoutBlocksIncremental(null, blocks, lines, colors, scale, width, height, targetLang).layouts
}

/**
 * 流式增量排版：在无未完成竖排气泡的前缀处保存检查点，新块到达时直接从 safeIndex 续排，
 * 将流式过程从 O(N^2) 降为 O(N)，结果与全量 layoutBlocks 完全一致。
 */
export function layoutBlocksIncremental(
  prev: IncrementalLayoutState | null,
  blocks: TranslatedBlock[], lines: OcrLine[], colors: Record<number, BlockColors>,
  scale: number, width: number, height: number, targetLang: string
): { layouts: Layout[]; state: IncrementalLayoutState | null } {
  if (!(scale > 0 && width > 0 && height > 0)) return { layouts: [], state: null }

  const sameSession =
    !!prev &&
    prev.lines === lines &&
    prev.colors === colors &&
    prev.scale === scale &&
    prev.width === width &&
    prev.height === height &&
    prev.targetLang === targetLang

  let canResume = sameSession && prev!.safeIndex <= blocks.length
  if (canResume) {
    for (let i = 0; i < prev!.safeIndex; i++) {
      if (prev!.blocks[i] !== blocks[i]) {
        canResume = false
        break
      }
    }
  }

  const lineMap = sameSession ? prev!.lineMap : new Map(lines.map((l) => [l.id, l]))
  const layouts = canResume ? [...prev!.layouts] : []
  const occupied = canResume ? [...prev!.occupied] : []
  const handled = canResume ? new Set(prev!.handled) : new Set<string>()
  const startIdx = canResume ? prev!.safeIndex : 0

  let safeIndex = startIdx
  let safeLayoutsLen = layouts.length
  let safeOccupiedLen = occupied.length
  let safeHandled: Set<string> | null = null
  let sawDeferred = false

  for (let i = startIdx; i < blocks.length; i++) {
    const block = blocks[i]
    if (!block.keep && !handled.has(block.key)) {
      const own = block.lineIds.map((id) => lineMap.get(id)).filter((l): l is OcrLine => !!l)
      const region = own.length ? colors[own[0].id]?.textRegion : undefined
      let placedBubble = false
      if (!isCjk(targetLang) && region && own.every((l) => l.vertical && !l.rotation && colors[l.id]?.textRegion?.id === region.id)) {
        const ids = new Set(region.lineIds)
        const related = blocks.filter((b) => b.lineIds.some((id) => ids.has(id)))
        // Wait for this bubble's remaining paragraphs; don't lay the first one
        // across source text that is still being translated. Other bubbles stream.
        if (!region.lineIds.every((id) => related.some((b) => b.lineIds.includes(id)))) {
          if (!sawDeferred) {
            sawDeferred = true
            safeHandled = new Set(handled)
          }
          continue
        }
        if (related.every((b) => !b.keep && b.lineIds.every((id) => ids.has(id)))) {
          const regionLines = region.lineIds.map((id) => lineMap.get(id)!).filter(Boolean)
          const obstacles = [...lines.filter((l) => !ids.has(l.id)).map((l) => ({ x: l.box.x / scale, y: l.box.y / scale, w: l.box.w / scale, h: l.box.h / scale })), ...occupied]
          const group = layoutBubble(related, regionLines, region.box, colors, scale, targetLang, width, height, obstacles)
          if (group) {
            layouts.push(...group)
            for (const g of group) for (const p of g.pieces) if (p.text) occupied.push(p)
            related.forEach((b) => handled.add(b.key))
            placedBubble = true
          }
        }
      }
      if (!placedBubble) {
        const layout = layoutBlock(block, lineMap, lines, colors, scale, width, height, targetLang, occupied)
        if (layout) {
          layouts.push(layout)
          // 补丁始终在文字下层；只为字占位，避免反复叠加补丁留白，把相邻段落无故挤开。
          for (const p of layout.pieces) if (p.text) occupied.push(p)
        }
      }
    }
    if (!sawDeferred) {
      // 若某个竖排气泡把未来下标 (> i) 的关联块提前排好了，要等循环走到所有已排块之后才能作为安全检查点
      let aheadHandled = false
      if (handled.size > 0) {
        for (let j = i + 1; j < blocks.length; j++) {
          if (handled.has(blocks[j].key)) {
            aheadHandled = true
            break
          }
        }
      }
      if (!aheadHandled) {
        safeIndex = i + 1
        safeLayoutsLen = layouts.length
        safeOccupiedLen = occupied.length
      }
    }
  }

  const state: IncrementalLayoutState = {
    lines,
    colors,
    scale,
    width,
    height,
    targetLang,
    lineMap,
    blocks: blocks.slice(0, safeIndex),
    safeIndex,
    layouts: layouts.slice(0, safeLayoutsLen),
    occupied: occupied.slice(0, safeOccupiedLen),
    handled: sawDeferred && safeHandled ? safeHandled : new Set(handled)
  }
  return { layouts, state }
}

const overlaps = (a: Slot, b: Slot) => a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 && a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6
const grow = (a: Slot, pad: number): Slot => ({ x: a.x - pad, y: a.y - pad, w: a.w + pad * 2, h: a.h + pad * 2 })
const growXY = (a: Slot, px: number, py: number): Slot => ({ x: a.x - px, y: a.y - py, w: a.w + px * 2, h: a.h + py * 2 })

/** 遮盖原文的补丁也必须避让邻居；OCR 框有少量重叠时，不能把小字一起涂掉。 */
function subtract(rect: Slot, blocker: Slot): Slot[] {
  if (!overlaps(rect, blocker)) return [rect]
  const l = Math.max(rect.x, blocker.x), r = Math.min(rect.x + rect.w, blocker.x + blocker.w)
  const t = Math.max(rect.y, blocker.y), b = Math.min(rect.y + rect.h, blocker.y + blocker.h)
  return [
    { x: rect.x, y: rect.y, w: rect.w, h: t - rect.y },
    { x: rect.x, y: b, w: rect.w, h: rect.y + rect.h - b },
    { x: rect.x, y: t, w: l - rect.x, h: b - t },
    { x: r, y: t, w: rect.x + rect.w - r, h: b - t }
  ].filter((p) => p.w > 0 && p.h > 0)
}

// ------------------------------------------------------------------ 布局
// 译文先按原文的行"槽位"排；放不下时像浏览器那样在段落范围内重新折行（行距随字号等比缩放），
// 仍放不下再借用段落下方到下一行文字之间的空白；都不行才继续缩小字号。译文行之间、与其它文字之间都不重叠。

interface Row {
  slots: { s: Slot; cover: Slot; bg: string; hasInk: boolean }[]
  x: number
  r: number
  y: number
  h: number
  cy: number
  bg: string
  /** 译文行可以占用的横向范围（含两侧空白） */
  lo: number
  hi: number
}

interface Fit {
  fontSize: number
  pieces: Piece[]
  truncated?: boolean
}

function layoutBlock(
  block: TranslatedBlock,
  lineMap: Map<number, OcrLine>,
  allLines: OcrLine[],
  colors: Record<number, BlockColors>,
  scale: number,
  layerW: number,
  layerH: number,
  targetLang: string,
  occupied: Slot[]
): Layout | null {
  const own = block.lineIds
    .map((id) => lineMap.get(id))
    .filter((l): l is OcrLine => !!l)
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
  if (!own.length || own.some((l) => !colors[l.id])) return null
  // 行首的列表符号、序号、图标（① • □ 1.）被单独识别成一行时保留原样，不盖住也不往里排字
  const marks = findMarkers(own)
  const ls = own.filter((l) => !marks.has(l))
  if (!ls.length) return null
  // OCR 一般认不出 emoji，原图里的 emoji 会保留可见；译文里再画一遍就重复了（OCR 认出来的才会被盖住，那些保留）
  const ocrText = own.map((l) => l.text).join('')
  let text = block.translation.replace(EMOJI, (e) => (ocrText.includes(e) ? e : '')).replace(/[ \t]{2,}/g, ' ').trim()
  for (const m of [...marks].sort((a, b) => a.box.x - b.box.x)) {
    const t = m.text.replace(/\s/g, '')
    const s = text.trimStart()
    if (s.startsWith(t)) text = s.slice(t.length).trimStart()
  }
  if (!text) return null

  const sts = ls.map((l) => colors[l.id])
  const fg = majority(sts.map((c) => c.fg))
  const bold = sts.filter((c) => c.bold).length * 2 > sts.length
  const family = block.role === 'code' ? MONO : familyFor(targetLang)
  const cjk = isCjk(targetLang)
  const srcCjk = mostlyCjk(block.source || ls.map((l) => l.text).join(''))
  const single = ls.length === 1
  const isVertical = ls.every((l) => l.vertical)
  const geo = ls.map((l, i) => slotOf(l, sts[i], single ? block.source : null, scale))
  const ownIds = new Set(ls.map((l) => l.id))
  const foreignBlockers: Slot[] = allLines.filter((l) => !ownIds.has(l.id)).map((l) => {
    const st = colors[l.id]
    const ib = !isVertical && st ? inkBounds(l, st, 0, l.box.w) : null
    if (ib) {
      return {
        x: (l.box.x + ib.inkL) / scale,
        y: (l.box.y + ib.inkT) / scale,
        w: (ib.inkR - ib.inkL) / scale,
        h: (ib.inkB - ib.inkT) / scale
      }
    }
    return { x: l.box.x / scale, y: l.box.y / scale, w: l.box.w / scale, h: l.box.h / scale }
  })
  // 保留 OCR 框中被裁掉的图标（如按钮左图标、右侧下拉箭头）。
  geo.forEach((g, i) => {
    const b = ls[i].box
    if (g.cutL) foreignBlockers.push({ x: b.x / scale, y: g.cover.y, w: g.lx0 / scale, h: g.cover.h })
    if (g.cutR) foreignBlockers.push({ x: (b.x + g.lx1) / scale, y: g.cover.y, w: (b.w - g.lx1) / scale, h: g.cover.h })
  })
  const blockers: Slot[] = [...foreignBlockers, ...occupied]
  const guards = isVertical
    ? blockers.map((b) => grow(b, PATCH_PAD + 1))
    : [
        ...foreignBlockers.map((b) => growXY(b, PATCH_PAD + 1, 1)),
        ...occupied.map((b) => growXY(b, PATCH_PAD + 1, 0.5))
      ]
  const valid = (fit: Fit | null): Fit | null => {
    if (!fit) return null
    const ps = fit.pieces.filter((p) => p.text)
    if (!ps.length) return null
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i]
      if (p.x < 0 || p.y < 0 || p.x + p.w > layerW + 0.01 || p.y + p.h > layerH + 0.01) return null
      for (let j = 0; j < i; j++) if (overlaps(p, ps[j])) return null
      for (let g = 0; g < guards.length; g++) if (overlaps(p, guards[g])) return null
    }
    return fit
  }
  // 原文字号：各行由笔画高度估计，取中位数
  const srcFs = median(ls.map((l, i) => lineFontSize(l, colors[l.id], geo[i], scale)))
  const base = quantizeFs(Math.max(8, srcFs * scriptRatio(srcCjk, cjk)))
  // 大字号的方块字用粗体会显得过重
  const weight = bold ? (cjk && base > 26 ? 500 : 600) : 400
  const done = (fit: Fit, align: Layout['align']): Layout => {
    const ps = fit.pieces
    const patches = ps.flatMap((p) => {
      const r = grow(p, PATCH_PAD)
      const cx = Math.max(0, r.x), cy = Math.max(0, r.y)
      const clipped = { x: cx, y: cy, w: Math.min(layerW, r.x + r.w) - cx, h: Math.min(layerH, r.y + r.h) - cy }
      if (clipped.w <= 0 || clipped.h <= 0) return []
      let parts: Slot[] = [clipped]
      for (let i = 0; i < blockers.length && parts.length > 0; i++) {
        const gb = grow(blockers[i], 1)
        if (!overlaps(clipped, gb)) continue
        parts = parts.flatMap((q) => subtract(q, gb))
      }
      return parts.filter((q) => q.w > 0 && q.h > 0).map((q) => ({ ...q, text: '', bg: p.bg }))
    })
    const x0 = Math.min(...ps.map((q) => q.x))
    const y0 = Math.min(...ps.map((q) => q.y))
    const x1 = Math.max(...ps.map((q) => q.x + q.w))
    const y1 = Math.max(...ps.map((q) => q.y + q.h))
    return { key: block.key, pieces: ps, patches, truncated: !!fit.truncated, fullText: block.translation, fontSize: quantizeFs(fit.fontSize), fg, family, weight, align, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } }
  }

  if (ls.every((l) => l.vertical)) {
    const columns = geo.map((g, i) => ({ slot: g.slot, bg: sts[i].bg, rotation: ls[i].rotation }))
      .sort((a, b) => b.slot.x - a.slot.x || a.slot.y - b.slot.y)
    const covers = columns.map((c) => ({ ...c.slot, text: '', bg: c.bg }))
    // Detector padding can make adjacent columns overlap. Share the gap at
    // their center midpoint, while keeping full source boxes for erasure.
    const textColumns = columns.map((c, i) => {
      const center = c.slot.x + c.slot.w / 2
      const right = columns[i - 1]?.slot, left = columns[i + 1]?.slot
      let x = Math.max(c.slot.x, left ? (center + left.x + left.w / 2) / 2 + 1 : c.slot.x)
      let end = Math.min(c.slot.x + c.slot.w, right ? (center + right.x + right.w / 2) / 2 - 1 : c.slot.x + c.slot.w)
      // Adjacent columns may belong to separately streamed blocks. Detector
      // padding is not permission to place text inside that neighbor's box.
      for (const g of guards) {
        if (g.y >= c.slot.y + c.slot.h || g.y + g.h <= c.slot.y || g.x >= end || g.x + g.w <= x) continue
        if (g.x + g.w / 2 < center) x = Math.max(x, g.x + g.w)
        else end = Math.min(end, g.x)
      }
      return { ...c, slot: { ...c.slot, x, w: Math.max(0, end - x) } }
    })
    const upright = cjk && !ls.some((l) => l.rotation)
    const sideways = (ls.every((l) => l.rotation === ls[0].rotation) ? ls[0].rotation : undefined)
      ?? (!cjk ? 90 : undefined)
    if (upright || sideways) {
      // A paragraph may span several unequal-height columns. Keep each column
      // inside its own source box and flow from the right column to the left.
      // Upright text uses grapheme advances; sideways text uses actual widths.
      const chars = segmentGraphemes(text.replace(/\s*\n\s*/g, ' '))
      const topSize = quantizeFs(Math.min(base, ...textColumns.map((c) => c.slot.w * 0.86)))
      if (topSize <= 0) return null
      const minSize = quantizeFs(Math.min(topSize, Math.max(8, topSize * 0.5)))
      const placeColumns = (rawFs: number, truncate = false, emergency = false): Fit | null => {
        const fs = quantizeFs(rawFs)
        const font = fontOf(weight, fs, family)
        if (sideways) {
          const prose = text.replace(/\s*\n\s*/g, ' ')
          const capacity = (i: number) => textColumns[i].slot.h - 2
          const rows = truncate ? ellipsizeProse(prose, font, capacity, textColumns.length, targetLang)
            : wrapProse(prose, font, capacity, textColumns.length, targetLang, emergency)
          if (!rows) return null
          return valid({ fontSize: fs, truncated: truncate, pieces: [...covers, ...rows.flatMap((value, i): Piece[] => {
            if (!value) return []
            const c = textColumns[i]
            return [{ ...c.slot, text: value, bg: c.bg, sideways: sideways === 90 ? 'sideways-rl' : 'sideways-lr' }]
          })] })
        }
        let at = 0
        const pieces: Piece[] = [...covers]
        for (const c of textColumns) {
          const s = c.slot
          // Upright latin/digits intentionally occupy one em, just like CJK;
          // punctuation is shaped by the browser's vertical OpenType forms.
          let value = ''
          const start = at
          while (at < chars.length) {
            const next = value + chars[at]
            const advance = upright ? (at - start + 1) * fs : measure(font, next)
            if (advance > s.h - 2) break
            value = next
            at++
          }
          // Avoid putting a closing mark at the head of the next column, or an
          // opening bracket alone at this column's foot. Keep at least one glyph.
          if (upright && at - start > 1 && at < chars.length &&
            (/[（「『【《〈]$/.test(value) || /^[，。、；：？！）」』】》〉]/.test(chars[at]))) {
            at--
            value = chars.slice(start, at).join('')
          }
          if (value) pieces.push({ ...s, text: value, bg: c.bg, vertical: upright || undefined, sideways: sideways ? (sideways === 90 ? 'sideways-rl' : 'sideways-lr') : undefined })
        }
        if (at < chars.length && !truncate) return null
        const last = pieces.findLast((p) => p.text)
        if (!last) return null
        if (at < chars.length) {
          const tail = segmentGraphemes(last.text)
          tail.pop()
          while (tail.length && !upright && measure(font, tail.join('') + '…') > last.h - 2) tail.pop()
          last.text = tail.join('') + '…'
        }
        return valid({ fontSize: fs, pieces, truncated: at < chars.length })
      }
      for (let fs = topSize; fs >= minSize; fs = Math.max(minSize, fs * 0.94)) {
        const fit = placeColumns(fs)
        if (fit) return done(fit, 'left')
        if (fs === minSize) break
      }
      const fit = (sideways ? placeColumns(minSize, false, true) : null) ?? placeColumns(minSize, true)
      return fit ? done(fit, 'left') : null
    }
    // Without a verified bubble background, stay inside the source extent.
    // Confirmed bubbles use layoutBubble above and can use their blank sides.
    const x = Math.min(...columns.map((c) => c.slot.x))
    const y = Math.min(...columns.map((c) => c.slot.y))
    const w = Math.max(...columns.map((c) => c.slot.x + c.slot.w)) - x
    const h = Math.max(...columns.map((c) => c.slot.y + c.slot.h)) - y
    const units = tokenize(text.replace(/\s*\n\s*/g, ' '))
    const topSize = Math.min(base, median(columns.map((c) => c.slot.w)) * 0.8)
    const floor = Math.min(topSize, Math.max(8, topSize * 0.5))
    for (let fs = topSize; fs >= floor; fs = Math.max(floor, fs * 0.94)) {
      const font = fontOf(weight, fs, family), lead = fs * 1.25
      const count = Math.floor(h / lead)
      if (count > 0) {
        const full = breakLines(units, font, () => w, count, (u) => longUnit(u) ? 'break' : 'fail')
        const rows = full ?? (fs === floor ? ellipsize(text, font, () => w, count) : null)
        const fit = rows && valid({ fontSize: fs, truncated: !full, pieces: [...covers, ...rows.map((t, i) => ({ x, y: y + lead * i, w, h: lead, text: t, bg: columns[0].bg }))] })
        if (fit) return done(fit, 'left')
      }
      if (fs === floor) break
    }
    return null
  }

  // ---- 行：纵向重叠的槽位属于同一行（同一行里的多个框按从左到右的顺序排字）
  const items = ls.map((l, i) => ({ s: geo[i].slot, cover: geo[i].cover, hasInk: geo[i].hasInk, g: geo[i], st: sts[i], box: l.box }))
  const groups: (typeof items)[] = []
  for (const it of [...items].sort((a, b) => a.s.y + a.s.h / 2 - (b.s.y + b.s.h / 2))) {
    const row = groups[groups.length - 1]
    if (row) {
      const top = Math.min(...row.map((o) => o.s.y))
      const bot = Math.max(...row.map((o) => o.s.y + o.s.h))
      const ov = Math.min(bot, it.s.y + it.s.h) - Math.max(top, it.s.y)
      if (ov >= Math.min(it.s.h, bot - top) * 0.5) {
        row.push(it)
        continue
      }
    }
    groups.push([it])
  }
  for (const g of groups) g.sort((a, b) => a.s.x - b.s.x)

  // ---- 对齐方式
  let align: Layout['align'] = 'left'
  if (groups.length === 1 && groups[0].length === 1) {
    const { s, g, st } = groups[0][0]
    // 行尾紧跟 emoji/图标时会把 freeR 压到接近 0，容易把正文首行误判为右对齐；
    // 若附近同栏有共享左边界且右边界不同的邻行，说明本行属于左对齐正文而非右对齐列。
    const sharesLeftColumn = foreignBlockers.some(
      (b) =>
        Math.abs(b.y - s.y) <= Math.max(160, s.h * 8) &&
        Math.abs(b.x - s.x) <= Math.max(4, s.h * 0.25) &&
        Math.abs(b.x + b.w - (s.x + s.w)) > Math.max(8, s.h * 0.4)
    )
    align = st.center ? 'center' : st.right && !g.cutR && !sharesLeftColumn ? 'right' : 'left'
  } else if (groups.length > 1) {
    const lefts = groups.map((g) => g[0].s.x)
    const rights = groups.map((g) => g[g.length - 1].s.x + g[g.length - 1].s.w)
    const centers = lefts.map((l, i) => (l + rights[i]) / 2)
    align = spread(centers) < 6 && spread(lefts) > 12 ? 'center' : spread(rights) < 4 && spread(lefts) > 12 ? 'right' : 'left'
  }

  // 判断障碍物是否属于同栏上下相邻的另一行（而非同一行左右两侧的按钮/标签/侧栏）：
  // 上下相邻行的检测框边缘擦碰时，绝不能把对方当成横向路障裁掉对齐起始边（否则窄标题下方正文的左边界会被挤到标题右侧、看起来像诡异居中；窄标题本身也会被下方更宽的正文整行吞成 0 宽而消失）。
  const isVerticalNeighbor = (b: Slot, anchor: Slot) => {
    const ovX = Math.min(b.x + b.w, anchor.x + anchor.w) - Math.max(b.x, anchor.x)
    if (ovX < Math.min(anchor.w, b.w) * 0.35) return false
    return Math.abs(b.y + b.h / 2 - (anchor.y + anchor.h / 2)) > Math.min(anchor.h, b.h) * 0.25
  }

  const blocksAlignedEdge = (b: Slot, anchor: Slot) => {
    if (align === 'left') return b.x < anchor.x + Math.max(24, anchor.w * 0.45)
    if (align === 'right') return b.x + b.w > anchor.x + anchor.w - Math.max(24, anchor.w * 0.45)
    return true
  }

  const nudgeY = (top: number, h: number, anchor: Slot, maxShift: number) => {
    const aCy = anchor.y + anchor.h / 2
    let ceil = 0
    let floor = layerH
    for (const b of guards) {
      if (!isVerticalNeighbor(b, anchor)) continue
      if (b.y + b.h / 2 < aCy) ceil = Math.max(ceil, b.y + b.h)
      else floor = Math.min(floor, b.y)
    }
    let y = top
    if (ceil <= floor - h) {
      if (y < ceil && ceil - y <= maxShift) y = ceil
      else if (y + h > floor && y + h - floor <= maxShift) y = floor - h
    }
    return y
  }

  // 在整条行高内检查 OCR 框，不能只依赖几条水平像素探针（会漏掉旁边的小字）。
  const safeRange = (lo: number, hi: number, top: number, h: number, anchor: Slot, columnProbe = false) => {
    let spans = [{ lo: Math.max(0, lo), hi: Math.min(layerW, hi) }]
    for (const b of guards) {
      if (b.y >= top + h || b.y + b.h <= top) continue
      if (isVerticalNeighbor(b, anchor)) {
        if (columnProbe) continue
        if (blocksAlignedEdge(b, anchor)) return { lo: Math.max(0, anchor.x), hi: Math.max(0, anchor.x) }
      }
      spans = spans.flatMap((s) => b.x >= s.hi || b.x + b.w <= s.lo ? [s] : [
        { lo: s.lo, hi: Math.min(s.hi, b.x) }, { lo: Math.max(s.lo, b.x + b.w), hi: s.hi }
      ]).filter((s) => s.hi > s.lo)
    }
    // 保持原文所在的栏；不跳过障碍物跑到另一栏。
    const ranked = spans.map((s) => ({ ...s, overlap: Math.min(s.hi, anchor.x + anchor.w) - Math.max(s.lo, anchor.x) }))
      .filter((s) => s.overlap > 0).sort((a, b) => b.overlap - a.overlap)
    return ranked[0] ?? { lo: Math.max(0, anchor.x), hi: Math.max(0, anchor.x) }
  }

  // ---- 每行可用的横向范围：可以向空白一侧扩展（被裁掉图标的一侧没有空白），并与相邻元素留出半个字的间距
  const gap = base * 0.5
  const rows: Row[] = groups.map((g) => {
    const L = g[0]
    const R = g[g.length - 1]
    const x = L.s.x
    const r = R.s.x + R.s.w
    const y = Math.min(...g.map((o) => o.s.y))
    const h = Math.max(...g.map((o) => o.s.y + o.s.h)) - y
    const fl = L.g.cutL ? 0 : Math.max(0, (L.st.freeL + L.g.sx0) / scale - gap)
    const fr = R.g.cutR ? 0 : Math.max(0, (R.st.freeR + (R.box.w - R.g.sx1)) / scale - gap)
    let lo = x
    let hi = r
    if (align === 'center') {
      const e = Math.min(fl, fr)
      lo = x - e
      hi = r + e
    } else if (align === 'right') lo = x - Math.min(fl, x)
    else hi = r + Math.min(fr, Math.max(0, layerW - r))
    ;({ lo, hi } = safeRange(lo, hi, y, h, { x, y, w: r - x, h }, true))
    const bg = majority(g.map((o) => o.st.bg))
    return { slots: g.map((o) => ({ s: o.s, cover: o.cover, bg: o.st.bg, hasInk: o.hasInk })), x, r, y, h, cy: y + h / 2, bg, lo, hi }
  })
  const flat = rows.flatMap((r) => r.slots)
  const units = tokenize(text.replace(/\s*\n\s*/g, ' '))
  const place = (lo: number, hi: number, tw: number) => (align === 'center' ? (lo + hi) / 2 - tw / 2 : align === 'right' ? hi - tw : lo)

  // ---- 方案一：排进原文各行的位置（只有一个槽位时可以向两侧空白延伸）
  const inSlots = (fs: number): Fit | null => {
    const font = fontOf(weight, fs, family)
    if (flat.length === 1) {
      const row = rows[0]
      const f0 = flat[0]
      const sl = f0.s
      const h = f0.hasInk ? fs * 1.2 : Math.max(sl.h, fs * 1.2)
      const y = nudgeY(sl.y + (sl.h - h) / 2, h, sl, Math.max(sl.h * 0.45, fs * 0.45))
      const { lo, hi } = safeRange(row.lo, row.hi, y, h, sl)
      const lines = breakLines(units, font, () => hi - lo, 1, () => 'fail')
      if (!lines) return null
      const w = measure(font, lines[0])
      const x = align === 'center' ? sl.x + sl.w / 2 - w / 2 : align === 'right' ? sl.x + sl.w - w : sl.x
      return valid({ fontSize: fs, pieces: [
        { ...f0.cover, text: '', bg: f0.bg },
        { x: Math.max(lo, Math.min(hi - w, x)), y, w, h, text: lines[0], bg: f0.bg }
      ] })
    }
    const maxW = Math.max(...flat.map((f) => f.s.w))
    const lines = breakLines(units, font, (k) => flat[k].s.w, flat.length, (u) => (measure(font, u.trimEnd()) > maxW ? 'break' : 'skip'))
    if (!lines) return null
    const hasInk = flat.some((f) => f.hasInk)
    const covers: Piece[] = hasInk ? flat.map((f) => ({ ...f.cover, text: '', bg: f.bg })) : []
    const placed: Piece[] = flat.map((f, k) => {
      const h = f.hasInk ? fs * 1.2 : Math.max(f.s.h, fs * 1.2)
      const y = nudgeY(f.s.y + (f.s.h - h) / 2, h, f.s, Math.max(f.s.h * 0.45, fs * 0.45))
      return { ...f.s, y, h, text: lines[k] ?? '', bg: f.bg }
    })
    return valid({ fontSize: fs, pieces: hasInk ? [...covers, ...placed.filter((q) => q.text)] : placed })
  }

  // ---- 方案二：在段落范围内重新折行
  const h0 = median(rows.map((r) => r.h))
  const deltas = rows.slice(1).map((r, i) => r.cy - rows[i].cy)
  const pitch = Math.max(h0, deltas.length ? median(deltas) : Math.max(h0 * 1.15, base * 1.35))
  const last = rows[rows.length - 1]
  const ownBottom = Math.max(last.y + last.h, last.cy + base * 0.6) + h0 * 0.15
  // 段落下方的空白：直到下一行（横向有重叠的）文字为止
  const spanL = Math.min(...rows.map((r) => r.lo))
  const spanR = Math.max(...rows.map((r) => r.hi))
  let extBottom = layerH
  for (const b of guards) {
    if (b.x >= spanR || b.x + b.w <= spanL || b.y + b.h / 2 <= last.y + last.h) continue
    extBottom = Math.min(extBottom, Math.max(last.cy, b.y))
  }
  // 各译文行的范围：对齐的那一侧跟随它压着的原文行（首行缩进），另一侧取所有行的交集，
  // 避免段落末行的大片空白把某一行拉得特别长；段落下方的行按除首行外的各行处理
  const capLo = Math.max(...rows.map((r) => r.lo))
  const capHi = Math.min(...rows.map((r) => r.hi))
  const rest = rows.length > 1 ? rows.slice(1) : rows
  const rangeAt = (top: number, lh: number) => {
    const hits = rows.map((r) => ({ r, ov: Math.min(top + lh, r.y + r.h) - Math.max(top, r.y) })).filter((o) => o.ov > 0)
    const best = hits.length ? hits.reduce((p, q) => (q.ov > p.ov ? q : p)).r : last
    const over = hits.length ? hits.filter((o) => o.ov > lh * 0.25).map((o) => o.r).concat(best) : rest
    let lo = align === 'left' ? Math.max(...over.map((r) => r.lo)) : capLo
    let hi = align === 'right' ? Math.min(...over.map((r) => r.hi)) : capHi
    if (hi - lo < (best.hi - best.lo) * 0.5) {
      lo = best.lo
      hi = best.hi
    }
    return { ...safeRange(lo, hi, top, lh, { x: best.x, y: best.y, w: best.r - best.x, h: best.h }), bg: best.bg }
  }
  // 所有重排都有下边界；空间不足时显示省略号，完整译文仍保存在 block 中。
  const reflow = (fs: number, bottom: number, emergency = false, truncate = false): Fit | null => {
    const font = fontOf(weight, fs, family)
    const k = fs / base
    const lh = Math.max(fs * 1.2, h0 * k)
    const lead = Math.max(lh, pitch * k)
    // 缩小字号后从原行顶部开始重排，利用原框内腾出的高度，避免把第一行仍居中而挤到下一段。
    const firstAnchor = { x: rows[0].x, y: rows[0].y, w: rows[0].r - rows[0].x, h: rows[0].h }
    const top0 = nudgeY(
      Math.max(0, Math.min(rows[0].y, rows[0].cy - lh / 2)),
      lh,
      firstAnchor,
      Math.max(rows[0].h * 0.45, fs * 0.45)
    )
    let maxLines = Math.floor((Math.min(layerH, bottom) - top0 - lh) / lead + 1e-6) + 1
    if (maxLines < 1) return null
    const ranges: ReturnType<typeof rangeAt>[] = []
    const range = (i: number) => (ranges[i] ??= rangeAt(top0 + i * lead, lh))
    // 某行被邻居完全挡住时就在它上方停止，不跨过别的段落接着排。
    for (let i = 0; i < maxLines; i++) {
      if (range(i).hi <= range(i).lo) { maxLines = i; break }
    }
    if (maxLines < 1) return null
    const lines = truncate ? ellipsize(text, font, (i) => range(i).hi - range(i).lo, maxLines) : breakLines(units, font, (i) => range(i).hi - range(i).lo, maxLines, (u) =>
      longUnit(u) ? 'break' : emergency ? 'hyphen' : 'fail'
    )
    if (!lines) return null
    const covers: Piece[] = flat.map((f) => ({ ...f.cover, text: '', bg: f.bg }))
    const out: Piece[] = lines.map((t, i) => {
      const { lo, hi, bg } = range(i)
      const tw = measure(font, t)
      return { x: Math.max(0, place(lo, hi, tw)), y: top0 + i * lead, w: tw, h: lh, text: t, bg }
    })
    return valid({ fontSize: fs, pieces: [...covers, ...out.filter((q) => q.text)], truncated: truncate })
  }

  // ---- 从原字号开始逐步缩小，每个字号依次尝试：原位 → 段落内重排 → 借用下方空白
  // 单行的界面文字（按钮、标签）宁可缩小也不折行
  const multi = rows.length > 1
  const wrapOk = multi || !(block.role === 'ui' || block.role === 'code') || units.length > 8
  const borrowAt = multi ? 0.86 : 0.76
  const floor = quantizeFs(Math.min(base, Math.max(8, base * 0.5)))
  const sizes: number[] = []
  for (let fs = base; fs > floor; fs *= 0.95) {
    const qfs = quantizeFs(fs)
    if (sizes[sizes.length - 1] !== qfs) sizes.push(qfs)
  }
  if (sizes[sizes.length - 1] !== floor) sizes.push(floor)
  for (const fs of sizes) {
    const fit = inSlots(fs) ?? (wrapOk ? reflow(fs, Math.min(ownBottom, extBottom)) : null) ?? (wrapOk && fs <= base * borrowAt ? reflow(fs, extBottom) : null)
    if (fit) return done(fit, align)
  }
  // 取消无限向下/横向溢出的兜底，也不再为了放下译文盖住图标。
  const fit = reflow(floor, extBottom, true) ?? reflow(floor, extBottom, true, true)
  return fit ? done(fit, align) : null
}

/** 仅在完整译文怎么排都放不下时使用；按字素截断，不切开 emoji/组合字符。 */
function ellipsize(text: string, font: string, width: (k: number) => number, maxLines: number) {
  const chars = segmentGraphemes(text)
  let lo = 0, hi = chars.length
  let best = breakLines(['…'], font, width, maxLines)
  while (lo <= hi) {
    const n = (lo + hi) >> 1
    const lines = breakLines(tokenize(chars.slice(0, n).join('').trimEnd() + '…'), font, width, maxLines)
    if (lines) { best = lines; lo = n + 1 } else hi = n - 1
  }
  return best
}

/** 行首被单独识别出来的列表符号 / 序号 / 图标：1~2 个非文字字符，右侧同一行有更长的文字 */
function findMarkers(ls: OcrLine[]) {
  const out = new Set<OcrLine>()
  for (const m of ls) {
    const t = m.text.replace(/\s/g, '')
    if (!t || [...t].length > 2 || /\p{L}/u.test(t) || m.box.w > m.box.h * 1.8) continue
    const host = ls.some(
      (o) =>
        o !== m &&
        !out.has(o) &&
        o.box.x >= m.box.x + m.box.w * 0.5 &&
        o.box.w > m.box.w * 2 &&
        Math.min(o.box.y + o.box.h, m.box.y + m.box.h) - Math.max(o.box.y, m.box.y) >= Math.min(o.box.h, m.box.h) * 0.5
    )
    if (host) out.add(m)
  }
  return out
}

// ------------------------------------------------------------------ 槽位
interface Geo {
  slot: Slot
  cover: Slot
  hasInk: boolean
  /** 扣除首尾图标后的文字横向范围（物理像素，相对框左边） */
  lx0: number
  lx1: number
  /** 紧致笔画横向范围（物理像素，相对框左边；无笔画采样时等于 lx0/lx1） */
  sx0: number
  sx1: number
  /** 文字对应的 OCR 字符下标范围 */
  a: number
  b: number
  cutL: boolean
  cutR: boolean
}

function countInkCols(inkTop: number[], from: number, to: number) {
  let n = 0
  const lo = Math.max(0, from)
  const hi = Math.min(inkTop.length, to)
  for (let x = lo; x < hi; x++) if (inkTop[x] >= 0) n++
  return n
}

function inkBounds(l: OcrLine, st: BlockColors, x0: number, x1: number) {
  if (l.vertical || !st.inkTop.length || l.score < 0.5) return null
  const from = Math.max(0, Math.floor(x0))
  const to = Math.min(st.inkTop.length - 1, Math.ceil(x1) - 1)
  let cols = 0
  let inkL = Infinity
  let inkR = -Infinity
  let inkT = Infinity
  let inkB = -Infinity
  for (let x = from; x <= to; x++) {
    if (st.inkTop[x] < 0) continue
    cols++
    if (x < inkL) inkL = x
    if (x + 1 > inkR) inkR = x + 1
    if (st.inkTop[x] < inkT) inkT = st.inkTop[x]
    if (st.inkBot[x] + 1 > inkB) inkB = st.inkBot[x] + 1
  }
  if (cols < 3 || inkR <= inkL || inkB <= inkT) return null
  return { inkL, inkR, inkT, inkB }
}

/**
 * 一行原文实际被文字占据的横向与纵向范围。OCR 检测框（DB unclip）常向四周外扩十余像素，并可能框入首尾图标：
 *  1. 模型给出的原文（src）里没有、而 OCR 文本首尾多出的 1~4 个字符（▲ ☆ <> 等被认成文字的图标、列表序号）裁掉；
 *  2. 第一个/最后一个字符离框边很远且该空白外侧真有墨迹（没被识别成字符的图标）时才裁掉，避免把单纯的检测框外扩留白误判成图标；
 *  3. 有像素笔画边界时，排字槽位紧贴真实笔画，消除不同行外扩量不同带来的左边界抖动与上下紧邻行误碰撞。
 */
function slotOf(l: OcrLine, st: BlockColors, src: string | null, scale: number): Geo {
  const { box, cx } = l
  let x0 = 0
  let x1 = box.w
  let a = 0
  let b = Math.max(0, [...l.text].length - 1)
  if (cx && cx.length >= 2 && l.score >= 0.6) {
    const gaps = cx
      .slice(1)
      .map((v, i) => v - cx[i])
      .sort((p, q) => p - q)
    const step = gaps[Math.floor(gaps.length / 2)]
    const chars = [...l.text]
    // 方块字等宽，半字宽 ≈ 0.5 个字距；拉丁字母宽窄不一，取 0.62
    const halfOf = (c: string | undefined) => Math.min(box.h * 0.6, Math.max(box.h * 0.22, step * (c && c.charCodeAt(0) > 0x2e7f ? 0.52 : 0.62)))
    ;[a, b] = src ? trimJunk(l.text, src) : [0, cx.length - 1]
    let left = cx[a] - halfOf(chars[a]) - 2
    let right = cx[b] + halfOf(chars[b]) + 2
    // 被裁掉的图标紧挨着文字时，只裁到两者中点，避免补丁盖住半个图标
    if (a > 0) left = Math.max(left, (cx[a - 1] + cx[a]) / 2)
    if (b < cx.length - 1) right = Math.min(right, (cx[b] + cx[b + 1]) / 2)
    if (left > box.h * 0.3 && (a > 0 || !st.inkTop.length || countInkCols(st.inkTop, 0, Math.floor(left)) >= 2)) x0 = left
    if (box.w - right > box.h * 0.3 && (b < cx.length - 1 || !st.inkTop.length || countInkCols(st.inkTop, Math.ceil(right) + 1, st.inkTop.length) >= 2)) x1 = right
  }
  const ib = inkBounds(l, st, x0, x1)
  if (ib) {
    const sx0 = Math.max(x0, ib.inkL)
    const sx1 = Math.max(sx0 + 1, Math.min(x1, ib.inkR))
    const inkH = ib.inkB - ib.inkT
    const cx0 = Math.max(x0, ib.inkL - scale * 1.5)
    const cx1 = Math.min(x1, ib.inkR + scale * 1.5)
    const cy0 = Math.max(0, ib.inkT - Math.max(2, inkH * 0.25))
    const cy1 = Math.min(box.h, ib.inkB + Math.max(2, inkH * 0.15))
    return {
      slot: { x: (box.x + sx0) / scale, y: (box.y + ib.inkT) / scale, w: (sx1 - sx0) / scale, h: inkH / scale },
      cover: { x: (box.x + cx0) / scale, y: (box.y + cy0) / scale, w: (cx1 - cx0) / scale, h: (cy1 - cy0) / scale },
      hasInk: true,
      lx0: x0,
      lx1: x1,
      sx0,
      sx1,
      a,
      b,
      cutL: x0 > 0,
      cutR: x1 < box.w
    }
  }
  const raw: Slot = { x: (box.x + x0) / scale, y: box.y / scale, w: (x1 - x0) / scale, h: box.h / scale }
  return {
    slot: raw,
    cover: raw,
    hasInk: false,
    lx0: x0,
    lx1: x1,
    sx0: x0,
    sx1: x1,
    a,
    b,
    cutL: x0 > 0,
    cutR: x1 < box.w
  }
}

/** 由笔画实际高度估计原文字号（CSS 像素）；拿不到笔画信息时退回按框高估计 */
function lineFontSize(l: OcrLine, st: BlockColors, g: Geo, scale: number) {
  if (l.vertical) return Math.max(6, l.box.w * 0.72) / scale
  const boxFs = Math.max(6, (l.box.h - 3.5) / 1.03)
  const ib = inkBounds(l, st, g.lx0, g.lx1)
  if (!ib) return boxFs / scale
  const text = [...l.text].slice(g.a, g.b + 1).join('') || l.text
  const inkFs = (ib.inkB - ib.inkT) / inkFactor(text)
  return Math.min(boxFs * 1.2, Math.max(boxFs * 0.42, inkFs)) / scale
}

/** 返回 OCR 文本中真正属于原文的字符下标范围 [a, b] */
function trimJunk(ocr: string, src: string): [number, number] {
  const chars = [...ocr]
  const m = [...src.replace(/\s+/g, ' ').trim()]
  if (m.length < 2 || chars.length < 2) return [0, chars.length - 1]
  const joined = chars.join('')
  let a = 0
  let b = chars.length - 1
  const head = m.slice(0, Math.min(3, m.length)).join('')
  const ia = joined.indexOf(head)
  if (ia > 0) {
    const junk = [...joined.slice(0, ia)]
    if (junk.filter((c) => c.trim()).length <= 4) a = junk.length
  }
  const tail = m.slice(-Math.min(3, m.length)).join('')
  const ib = joined.lastIndexOf(tail)
  if (ib >= 0) {
    const end = [...joined.slice(0, ib + tail.length)].length
    const junk = chars.slice(end)
    if (end - 1 > a && junk.filter((c) => c.trim()).length <= 4) b = end - 1
  }
  return [a, b]
}

function majority(xs: string[]) {
  const n = new Map<string, number>()
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1)
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0][0]
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b)
  return s[s.length >> 1]
}

function spread(a: number[]) {
  return Math.max(...a) - Math.min(...a)
}
