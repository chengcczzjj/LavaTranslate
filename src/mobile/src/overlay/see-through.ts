// 半透明悬浮窗上的颜色补偿。
//
// Android 12 起，触摸要能穿过悬浮窗，窗口的不透明度最多 0.8（见 OverlayHost.passAlpha），所以屏幕上看到的是
//   看到的 = alpha × 画的 + (1 - alpha) × 下面的原文
// 直接画译文，原文会透出两成，叠成重影。截图里有下面每个像素的颜色，于是反过来算出该画什么，让看到的正好是想要的颜色：
//   画的 = (想要的 - (1 - alpha) × 原文) / alpha
// 画的颜色超不出 0..255，所以白底最多只能盖到浅灰（约 208）、黑底最多盖到深灰（约 47），文字颜色跟着一起移，保持对比度。

export type Rgb = [number, number, number]

/** 允许原文留下的痕迹（0..255 的色差）：小到看不出来 */
const GHOST = 4

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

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
    const min = (1 - alpha) * hi - GHOST
    const max = 255 * alpha + (1 - alpha) * lo + GHOST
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

/** 文字该画的颜色：底色从 bg 变成 shown 时跟着移同样多，再抵消透出来的底色 */
export function inkColor(fg: Rgb, bg: Rgb, shown: Rgb, alpha: number): Rgb {
  return [0, 1, 2].map((c) => compensate(clamp(fg[c] + shown[c] - bg[c], 0, 255), bg[c], alpha)) as Rgb
}

/** 一块底色的像素：逐点抵消下面的原文。round：四角的圆角半径（左上、右上、右下、左下），圆角外留透明 */
export function fillPixels(px: Uint8Array, W: number, H: number, r: PixelRect, shown: Rgb, alpha: number, round: [number, number, number, number]): Uint8ClampedArray<ArrayBuffer> {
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

export interface Fill extends PixelRect {
  round: [number, number, number, number]
}

/**
 * 一段译文的底色块。底色和页面略有不同，一行一块会成一道道长短不齐的条纹，所以同一段相邻的几行合成一整块。
 * flat：这块地方是不是只有底色——多盖住的地方有别的东西（图标、表情）时不合成整块，只把行与行之间的缝填上
 */
export function joinRows(rows: PixelRect[], radius: number, flat: (r: PixelRect) => boolean): Fill[] {
  const out: Fill[] = []
  const left = [...rows].sort((a, b) => a.y - b.y)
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
