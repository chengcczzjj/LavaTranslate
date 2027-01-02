import { memo, useLayoutEffect, useMemo, useRef } from 'react'
import type { BlockColors, OcrLine, Rect, TranslatedBlock } from '@shared/types'
import { Skeletons, TextBlock } from '@renderer/components/TranslationLayer'
import { isRtl } from '@renderer/lib/fit'
import { layoutBlocksIncremental, type IncrementalLayoutState, type Layout } from '@renderer/lib/layout'
import { cornerColors, coverColor, fillPixels, inkPaint, isFlat, joinRows, parseHex, readable, toHex, veiled, type Corners, type Fill, type Ink, type PixelRect, type Rgb, type Veil } from './see-through'

// 盖在实时屏幕上的译文：只画译文那几块（底色 + 文字），其余地方完全透明，下面的应用照常显示、照常滑动。
// 排版与桌面版相同（layout.ts）；底色按半透明窗口做补偿（see-through.ts）画在一张画布上，文字用 DOM。

export interface LiveFrame {
  id: number
  w: number
  h: number
  /** 识别、翻译的区域（屏幕物理像素） */
  content: Rect
  /** 截图的 RGBA 像素 */
  px: Uint8Array
}

interface Props {
  frame: LiveFrame
  lines: OcrLine[]
  blocks: TranslatedBlock[]
  colors: Record<number, BlockColors>
  /** 物理像素 / CSS 像素 */
  scale: number
  /** 窗口的不透明度 */
  alpha: number
  /** 蒙在整页上的一层（由 MobileOverlay 画），译文的底色、文字跟着变 */
  veil: Veil
  targetLang: string
  pending: Set<number> | null
  /** 这次会画到的地方（屏幕物理像素），在画出来之前调用 */
  onCover: (rects: [number, number, number, number][]) => void
}

interface Painted {
  L: Layout
  fills: { fill: Fill; color: Rgb | Corners }[]
  blend: Ink['blend']
}

export const LiveLayer = memo(function LiveLayer({ frame, lines, blocks, colors, scale, alpha, veil, targetLang, pending, onCover }: Props) {
  const { content, px } = frame
  const canvas = useRef<HTMLCanvasElement>(null)
  const inc = useRef<IncrementalLayoutState | null>(null)
  const layouts = useMemo(() => {
    const r = layoutBlocksIncremental(inc.current, blocks, lines, colors, scale, content.w / scale, content.h / scale, targetLang)
    inc.current = r.state
    return r.layouts
  }, [blocks, lines, colors, scale, content, targetLang])

  // 原文在按钮、标题栏里居中，译文短一些时也居中，不留在左边
  const single = useMemo(() => new Map(blocks.filter((b) => b.lineIds.length === 1).map((b) => [b.key, b.lineIds[0]])), [blocks])
  const centred = useRef(new WeakMap<Layout, Layout>())
  const placed = useMemo(
    () =>
      layouts.map((L) => {
        let c = centred.current.get(L)
        if (c) return c
        c = L
        const texts = L.pieces.filter((p) => p.text)
        const q = texts[0]
        const line = texts.length === 1 && lines.find((l) => l.id === single.get(L.key))
        if (line && L.align === 'left' && !q.vertical && !q.sideways && q.w <= line.box.w / scale && isCentred(frame, line.box, colors[line.id]?.bg)) {
          const x = line.box.x / scale
          const w = line.box.w / scale
          c = { ...L, align: 'center', pieces: [{ ...q, x, w }], box: { ...L.box, x, w } }
        }
        centred.current.set(L, c)
        return c
      }),
    [layouts, single, lines, colors, frame, scale]
  )

  // 每段只算一次颜色：译文一段段流式到达，前面的不用重算
  const cache = useRef({ frame, alpha, veil, map: new WeakMap<Layout, Painted>() })
  if (cache.current.frame !== frame || cache.current.alpha !== alpha || cache.current.veil !== veil) cache.current = { frame, alpha, veil, map: new WeakMap() }
  const painted = useMemo(
    () =>
      placed.map((L) => {
        const map = cache.current.map
        let p = map.get(L)
        if (!p) map.set(L, (p = paint(L, frame, scale, alpha, veil)))
        return p
      }),
    [placed, frame, scale, alpha, veil]
  )

  // 先告诉原生会画到哪里，再画：原生据此分辨「页面变了」和「译文出来了」
  useLayoutEffect(() => {
    const pad = Math.round(4 * scale)
    const around = (x: number, y: number, w: number, h: number): [number, number, number, number] => [
      Math.floor(content.x + x) - pad,
      Math.floor(content.y + y) - pad,
      Math.ceil(w) + pad * 2,
      Math.ceil(h) + pad * 2
    ]
    onCover([
      ...lines.map((l) => around(l.box.x, l.box.y, l.box.w, l.box.h)),
      ...layouts.map((L) => around(L.box.x * scale, L.box.y * scale, L.box.w * scale, L.box.h * scale))
    ])
  }, [lines, layouts, content, scale, onCover])

  const scratch = useRef<HTMLCanvasElement | null>(null)
  const drawn = useRef<{ map: object; set: Set<Painted> } | null>(null)
  useLayoutEffect(() => {
    const c = canvas.current!
    const ctx = c.getContext('2d')!
    let d = drawn.current
    const now = new Set(painted)
    if (!d || d.map !== cache.current.map || [...d.set].some((p) => !now.has(p))) {
      if (c.width !== content.w || c.height !== content.h) {
        c.width = content.w
        c.height = content.h
      } else ctx.clearRect(0, 0, c.width, c.height)
      d = drawn.current = { map: cache.current.map, set: new Set() }
    }
    for (const p of painted) {
      if (d.set.has(p)) continue
      d.set.add(p)
      for (const { fill, color } of p.fills) {
        // 经过一张临时画布再叠上去：putImageData 是覆盖，相邻两块交叠时，后一块透明的圆角会把前一块擦掉
        const tile = (scratch.current ??= document.createElement('canvas'))
        tile.width = fill.w
        tile.height = fill.h
        tile.getContext('2d')!.putImageData(new ImageData(fillPixels(px, frame.w, frame.h, fill, color, alpha, fill.round), fill.w, fill.h), 0, 0)
        ctx.drawImage(tile, fill.x - content.x, fill.y - content.y)
      }
    }
  }, [painted, content, px, frame, alpha])

  const rtl = isRtl(targetLang)
  return (
    <div className="m-layer" style={{ left: content.x / scale, top: content.y / scale, width: content.w / scale, height: content.h / scale }}>
      <canvas ref={canvas} className="m-patches" style={{ width: content.w / scale, height: content.h / scale }} />
      <Skeletons lines={lines} pending={pending} scale={scale} />
      {painted.map(({ L, blend }) => (
        <div key={L.key} style={{ mixBlendMode: blend }}>
          <TextBlock L={L} peek={false} delay={0} rtl={rtl} isHover={false} />
        </div>
      ))}
    </div>
  )
})

/** 这行字两边离按钮（或屏幕）边缘一样远：往两边走，直到颜色和底色不一样 */
function isCentred({ px, w: W, h: H, content }: LiveFrame, box: Rect, bg?: string) {
  if (!bg) return false
  const b = parseHex(bg)
  const y = Math.min(H - 1, Math.round(content.y + box.y + box.h / 2))
  const walk = (x: number, step: number) => {
    let n = 0
    for (; x >= 0 && x < W; x += step, n++) {
      const i = (y * W + x) * 4
      if (Math.abs(px[i] - b[0]) + Math.abs(px[i + 1] - b[1]) + Math.abs(px[i + 2] - b[2]) > 48) break
    }
    return n
  }
  const pad = Math.round(box.h * 0.25)
  const l = walk(Math.round(content.x + box.x) - pad, -1)
  const r = walk(Math.round(content.x + box.x + box.w) + pad, 1)
  // 左对齐、几乎占满一行的文字两边也差不多，所以两边都要空出一截
  return Math.min(l, r) > Math.max(box.h * 0.6, box.w * 0.15) && Math.abs(l - r) < Math.max(box.h * 0.6, (l + r) * 0.08)
}

/** 算出一段译文每块底色的位置、颜色，以及文字的颜色、叠法 */
function paint(L: Layout, frame: LiveFrame, scale: number, alpha: number, veil: Veil): Painted {
  const { content, px } = frame
  // 同一段里底色相同（或只差一点点，多半是取样误差）的行放在一起算，整段的底色才一致
  const groups: { bg: Rgb; rows: PixelRect[] }[] = []
  for (const q of L.patches) {
    const x = Math.max(content.x, Math.round(content.x + q.x * scale))
    const y = Math.max(content.y, Math.round(content.y + q.y * scale))
    const w = Math.min(content.x + content.w, Math.round(content.x + (q.x + q.w) * scale)) - x
    const h = Math.min(content.y + content.h, Math.round(content.y + (q.y + q.h) * scale)) - y
    if (w <= 0 || h <= 0) continue
    const bg = parseHex(q.bg)
    const g = groups.find((g) => g.bg.every((v, i) => Math.abs(v - bg[i]) <= 12))
    if (g) g.rows.push({ x, y, w, h })
    else groups.push({ bg, rows: [{ x, y, w, h }] })
  }
  const fills: Painted['fills'] = []
  let ink: Ink = { color: parseHex(L.fg), blend: 'normal' }
  for (const { bg, rows } of groups) {
    const cover = (c: Rgb) => coverColor(px, frame.w, frame.h, rows, veiled(c, veil), alpha)
    const color = cover(bg)
    if (!fills.length) ink = inkPaint(cover(readable(parseHex(L.fg), bg)), color, bg, alpha)
    const radius = Math.min(Math.round(5 * scale), Math.floor(rows[0].h / 4))
    for (const fill of joinRows(rows, radius, (r) => isFlat(px, frame.w, frame.h, r, bg))) {
      const corners = cornerColors(px, frame.w, frame.h, fill, bg)
      // 底色做不到和周围一样时（深色按钮上的白字）边缘也柔和过渡；和别的行拼在一起的不行，中间会露出缝
      const off = color.some((v, i) => Math.abs(v - veiled(bg, veil)[i]) > 3) && fill.round.every((r) => r > 0)
      fills.push({ fill, color: corners ? (corners.map(cover) as Corners) : off ? [color, color, color, color] : color })
    }
  }
  return { L: { ...L, fg: toHex(ink.color) }, fills, blend: ink.blend }
}
