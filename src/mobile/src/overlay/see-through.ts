// 半透明悬浮窗上的颜色补偿。
//
// Android 12 起，触摸要能穿过悬浮窗，窗口的不透明度最多 0.8（见 OverlayHost.passAlpha），所以屏幕上看到的是
//   看到的 = alpha × 画的 + (1 - alpha) × 下面的原文
// 直接画译文，原文会透出两成，叠成重影。截图里有下面每个像素的颜色，于是反过来算出该画什么，让看到的正好是想要的颜色：
//   画的 = (想要的 - (1 - alpha) × 原文) / alpha
// 画的颜色超不出 0..255，所以白底黑字的地方最多只能盖到浅灰（204），黑底白字最多盖到深灰（51）。
// 只有译文那几块变灰会像打了一块块补丁，所以整页蒙上一层（Veil），浅色页面压暗、深色页面提亮到同样的程度：
// 译文的底色和旁边的页面正好一样，看起来就是原来的页面换了文字。

export type Rgb = [number, number, number]

/** 蒙在整页上的一层：看到的 = (1 - amount) × 原来的 + amount × tone */
export interface Veil {
  amount: number
  /** 0 压暗，255 提亮 */
  tone: 0 | 255
}

/** 蒙到译文底色正好能做到的程度，再多没有用 */
export const veilFor = (alpha: number, dark: boolean): Veil => ({ amount: 1 - Math.min(1, alpha), tone: dark ? 255 : 0 })

/** 蒙上以后的颜色 */
export const veiled = (c: Rgb, v: Veil): Rgb => c.map((x) => Math.round(x * (1 - v.amount) + v.tone * v.amount)) as Rgb

/** 页面是不是深色的：大半的地方偏暗 */
export function darkPage(px: Uint8Array, W: number, H: number): boolean {
  let dark = 0
  let n = 0
  const dy = Math.max(1, H >> 5)
  const dx = Math.max(1, W >> 4)
  for (let y = dy >> 1; y < H; y += dy)
    for (let x = dx >> 1; x < W; x += dx) {
      const i = (y * W + x) * 4
      if (luma([px[i], px[i + 1], px[i + 2]]) < 90) dark++
      n++
    }
  return dark * 2 > n
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const luma = (c: Rgb) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]

export const parseHex = (hex: string): Rgb => {
  const v = parseInt(hex.slice(1), 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}
export const toHex = (c: Rgb) => '#' + c.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('')

export interface PixelRect {
  x: number
  y: number
  w: number
  h: number
}

/** 能把这些区域里的原文盖住、又最接近 bg 的颜色。px 是整屏 RGBA，rects 是屏幕物理像素 */
export function coverColor(px: Uint8Array, W: number, H: number, rects: PixelRect[], bg: Rgb, alpha: number): Rgb {
  if (alpha >= 1) return bg
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
  const area = rects.reduce((n, r) => n + r.w * r.h, 0)
  // 隔几个点取一个：笔画的颜色在一段文字里反复出现，不会漏
  const step = Math.max(1, Math.floor(Math.sqrt(area / 6000)))
  let n = 0
  for (const r of rects)
    for (let y = Math.max(0, r.y); y < Math.min(H, r.y + r.h); y += step)
      for (let x = Math.max(0, r.x) + (y % 2); x < Math.min(W, r.x + r.w); x += step) {
        const i = (y * W + x) * 4
        hist[0][px[i]]++
        hist[1][px[i + 1]]++
        hist[2][px[i + 2]]++
        n++
      }
  if (!n) return bg
  const out: Rgb = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    // 最深、最浅的颜色，忽略 1% 的零星杂点
    const lo = quantile(hist[c], n * 0.01)
    const hi = 255 - quantile(hist[c].slice().reverse(), n * 0.01)
    const min = (1 - alpha) * hi
    const max = 255 * alpha + (1 - alpha) * lo
    out[c] = Math.round(clamp(clamp(bg[c], min, max), 0, 255))
  }
  return out
}

function quantile(hist: Uint32Array, target: number) {
  let acc = 0
  for (let v = 0; v < 256; v++) {
    acc += hist[v]
    if (acc > target) return v
  }
  return 255
}

/** 原文是 under 时该画什么，看到的才是 want */
export const compensate = (want: number, under: number, alpha: number) => clamp(Math.round((want - (1 - alpha) * under) / alpha), 0, 255)

/** 文字至少要和底色差这么多（亮度，0..255） */
const CONTRAST = 110

/** 和底色太接近的文字（原文是浅灰小字，或者取色取到了笔画边缘）往远离底色的方向推开 */
export function readable(fg: Rgb, bg: Rgb): Rgb {
  const gap = luma(fg) - luma(bg)
  const dir = Math.abs(gap) < 12 ? (luma(bg) > 110 ? -1 : 1) : Math.sign(gap)
  const push = Math.max(0, CONTRAST - Math.abs(gap)) * dir
  return fg.map((v) => Math.round(clamp(v + push, 0, 255))) as Rgb
}

export interface Ink {
  color: Rgb
  /** 文字怎么叠在底色上（CSS mix-blend-mode） */
  blend: 'difference' | 'plus-lighter' | 'normal'
}

/**
 * 文字怎么画。底色那层已经逐点抵消了原文，文字只要在它上面整体加深（或提亮）同样多，笔画里就不会透出原文的深浅条纹：
 *   该画的文字 = 该画的底色 ∓ (底色 - 文字) / alpha
 * shown、ink：底色、文字想看到的颜色，都要是盖得住原文的（coverColor）；bg：下面页面的底色。
 * 有的通道要加深、有的要提亮（红字蓝底）时没有这样的叠法，按底色算一个颜色直接画
 */
export function inkPaint(ink: Rgb, shown: Rgb, bg: Rgb, alpha: number): Ink {
  const d = ink.map((v, c) => (v - shown[c]) / alpha)
  const k = d.map((v) => Math.round(clamp(Math.abs(v), 0, 255))) as Rgb
  if (d.every((v) => v <= 4)) return { color: d.map((v, c) => (v > 0 ? 0 : k[c])) as Rgb, blend: 'difference' }
  if (d.every((v) => v >= -4)) return { color: d.map((v, c) => (v < 0 ? 0 : k[c])) as Rgb, blend: 'plus-lighter' }
  return { color: ink.map((v, c) => compensate(v, bg[c], alpha)) as Rgb, blend: 'normal' }
}

/** 四角的颜色：左上、右上、左下、右下 */
export type Corners = [Rgb, Rgb, Rgb, Rgb]

/**
 * 底色不是纯色时（渐变、照片）四角各取一个颜色，中间平滑过渡，盖上去不会是突兀的一整块。
 * 取的是紧挨着这块外面的一圈；纯色，或者四周差别太大（旁边是别的东西）时返回 null，用统一的底色
 */
export function cornerColors(px: Uint8Array, W: number, H: number, r: PixelRect, bg: Rgb): Corners | null {
  const near = Math.max(2, Math.round(r.h * 0.12))
  const pick = (left: boolean, top: boolean): Rgb => {
    const cs: number[][] = [[], [], []]
    const add = (x: number, y: number) => {
      const i = (clamp(Math.round(y), 0, H - 1) * W + clamp(Math.round(x), 0, W - 1)) * 4
      for (let c = 0; c < 3; c++) cs[c].push(px[i + c])
    }
    const y = top ? r.y - near : r.y + r.h - 1 + near
    const x = left ? r.x - near : r.x + r.w - 1 + near
    const span = Math.min(r.w / 2, r.h * 2)
    for (let t = 0; t < 1; t += 1 / 16) {
      add(left ? r.x + t * span : r.x + r.w - t * span, y)
      if (t < 0.5) add(x, top ? r.y + t * r.h : r.y + r.h - t * r.h)
    }
    return cs.map((v) => v.sort((a, b) => a - b)[v.length >> 1]) as Rgb
  }
  const out: Corners = [pick(true, true), pick(false, true), pick(true, false), pick(false, false)]
  const off = Math.max(...out.flatMap((c) => c.map((v, i) => Math.abs(v - bg[i]))))
  return off > 10 && off < 90 ? out : null
}

/**
 * 一块底色的像素：逐点抵消下面的原文。shown：想看到的颜色，或者四角的颜色（中间过渡）；
 * round：四角的圆角半径（左上、右上、右下、左下），圆角外留透明
 */
export function fillPixels(px: Uint8Array, W: number, H: number, r: PixelRect, shown: Rgb | Corners, alpha: number, round: [number, number, number, number]): Uint8ClampedArray<ArrayBuffer> {
  if (shown.length === 4) return soften(px, W, H, r, shown, alpha, Math.max(3, Math.round(Math.max(...round) / 2.5)))
  const out = new Uint8ClampedArray(r.w * r.h * 4)
  const lut = shown.map((want) => Uint8Array.from({ length: 256 }, (_, under) => compensate(want, under, alpha)))
  for (let y = 0; y < r.h; y++) {
    const sy = clamp(r.y + y, 0, H - 1)
    // 这一行两端被圆角切掉多少
    const cut = (top: number, bottom: number) => {
      const d = y < top ? top - y - 0.5 : y >= r.h - bottom ? y - (r.h - bottom) + 0.5 : 0
      const rad = y < top ? top : bottom
      return d > 0 ? Math.ceil(rad - Math.sqrt(Math.max(0, rad * rad - d * d))) : 0
    }
    const from = cut(round[0], round[3])
    const to = r.w - cut(round[1], round[2])
    for (let x = from; x < to; x++) {
      const i = (sy * W + clamp(r.x + x, 0, W - 1)) * 4
      const o = (y * r.w + x) * 4
      out[o] = lut[0][px[i]]
      out[o + 1] = lut[1][px[i + 1]]
      out[o + 2] = lut[2][px[i + 2]]
      out[o + 3] = 255
    }
  }
  return out
}

/** 四角过渡的底色。边上 soft 个像素逐渐变透明，和周围接得上 */
function soften(px: Uint8Array, W: number, H: number, r: PixelRect, corners: Corners, alpha: number, soft: number): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(r.w * r.h * 4)
  for (let y = 0; y < r.h; y++) {
    const v = r.h > 1 ? y / (r.h - 1) : 0
    const sy = clamp(r.y + y, 0, H - 1)
    for (let x = 0; x < r.w; x++) {
      const u = r.w > 1 ? x / (r.w - 1) : 0
      const i = (sy * W + clamp(r.x + x, 0, W - 1)) * 4
      const o = (y * r.w + x) * 4
      for (let c = 0; c < 3; c++) {
        const want = (corners[0][c] * (1 - u) + corners[1][c] * u) * (1 - v) + (corners[2][c] * (1 - u) + corners[3][c] * u) * v
        out[o + c] = compensate(want, px[i + c], alpha)
      }
      out[o + 3] = Math.min(1, (Math.min(x, y, r.w - 1 - x, r.h - 1 - y) + 1) / soft) * 255
    }
  }
  return out
}

export interface Fill extends PixelRect {
  round: [number, number, number, number]
}

/**
 * 一段译文的底色块。底色和页面略有不同，一行一块会成一道道长短不齐的条纹，所以同一段相邻的几行合成一整块。
 * flat：这块地方是不是只有底色——多盖住的地方有别的东西（图标、表情）时不合成整块，只把行与行之间的缝填上
 */
export function joinRows(rows: PixelRect[], radius: number, flat: (r: PixelRect) => boolean): Fill[] {
  const out: Fill[] = []
  const left = mergeOverlaps(rows).sort((a, b) => a.y - b.y)
  while (left.length) {
    const group = [left.shift()!]
    for (let i = 0; i < left.length; ) {
      const a = group[group.length - 1]
      const b = left[i]
      const gap = b.y - (a.y + a.h)
      const shared = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      if (gap <= Math.min(a.h, b.h) * 0.9 && shared >= Math.min(a.w, b.w) * 0.5) group.push(...left.splice(i, 1))
      else i++
    }
    const x = Math.min(...group.map((r) => r.x))
    const y = group[0].y
    const right = Math.max(...group.map((r) => r.x + r.w))
    const bottom = Math.max(...group.map((r) => r.y + r.h))
    const spare = group.flatMap((r, i) => {
      const next = group[i + 1]
      return [
        { x, y: r.y, w: r.x - x, h: r.h },
        { x: r.x + r.w, y: r.y, w: right - r.x - r.w, h: r.h },
        ...(next ? [{ x, y: r.y + r.h, w: right - x, h: next.y - r.y - r.h }] : [])
      ].filter((q) => q.w > 0 && q.h > 0)
    })
    if (spare.every(flat)) {
      out.push({ x, y, w: right - x, h: bottom - y, round: [radius, radius, radius, radius] })
      continue
    }
    group.forEach((r, i) => {
      const next = group[i + 1]
      const top = i ? 0 : radius
      const end = next ? 0 : radius
      out.push({ ...r, round: [top, top, end, end] })
      const x0 = next ? Math.max(r.x, next.x) : 0
      const x1 = next ? Math.min(r.x + r.w, next.x + next.w) : 0
      const gap = next ? next.y - r.y - r.h : 0
      if (next && gap > 0) out.push({ x: x0, y: r.y + r.h, w: x1 - x0, h: gap, round: [0, 0, 0, 0] })
    })
  }
  return out
}

/** 同一行上交叠的（原文的位置、译文的位置）合成一个，不然边上会有高低错落的台阶 */
function mergeOverlaps(rows: PixelRect[]): PixelRect[] {
  const out: PixelRect[] = []
  for (const r of rows) {
    let m = r
    for (let i = 0; i < out.length; ) {
      const b = out[i]
      const dx = Math.min(m.x + m.w, b.x + b.w) - Math.max(m.x, b.x)
      const dy = Math.min(m.y + m.h, b.y + b.h) - Math.max(m.y, b.y)
      if (dx > 0 && dy >= Math.min(m.h, b.h) * 0.6) {
        const x = Math.min(m.x, b.x)
        const y = Math.min(m.y, b.y)
        m = { x, y, w: Math.max(m.x + m.w, b.x + b.w) - x, h: Math.max(m.y + m.h, b.y + b.h) - y }
        out.splice(i, 1)
        i = 0
      } else i++
    }
    out.push(m)
  }
  return out
}

/** 这块地方是不是（几乎）只有底色 */
export function isFlat(px: Uint8Array, W: number, H: number, r: PixelRect, bg: Rgb): boolean {
  let seen = 0
  let other = 0
  for (let y = Math.max(0, r.y); y < Math.min(H, r.y + r.h); y += 2)
    for (let x = Math.max(0, r.x); x < Math.min(W, r.x + r.w); x += 2) {
      const i = (y * W + x) * 4
      seen++
      if (Math.abs(px[i] - bg[0]) > 24 || Math.abs(px[i + 1] - bg[1]) > 24 || Math.abs(px[i + 2] - bg[2]) > 24) other++
    }
  return other <= seen * 0.01
}
