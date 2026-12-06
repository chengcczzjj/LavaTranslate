import type { Rect } from '../shared/types'
import type { RgbaImage } from './ocr'

const histR = new Uint32Array(256)
const histG = new Uint32Array(256)
const histB = new Uint32Array(256)

function histMedian(hist: Uint32Array, total: number): number {
  const target = (total >> 1) + 1
  let acc = 0
  for (let v = 0; v < 256; v++) {
    acc += hist[v]
    if (acc >= target) return v
  }
  return 255
}

/** Turn upright glyphs in a vertical column into a horizontal recognition strip.
 * Projection gaps separate glyphs; nearby fragments (こ / 三 / ellipsis) stay
 * together. Samples remain upright and preserve their relative dimensions. */
export function unfoldVertical(img: RgbaImage, rect: Rect): (RgbaImage & { glyphs: number }) | null {
  const { data, width, height } = img
  const x0 = Math.max(0, Math.ceil(rect.x + rect.w * 0.12))
  const x1 = Math.min(width, Math.floor(rect.x + rect.w * 0.88))
  const y0 = Math.max(0, Math.floor(rect.y))
  const y1 = Math.min(height, Math.ceil(rect.y + rect.h))
  if (x1 <= x0 || y1 <= y0) return null

  histR.fill(0)
  histG.fill(0)
  histB.fill(0)
  let edgeCount = 0
  const xR = x1 - 1
  for (let y = y0; y < y1; y++) {
    const pL = (y * width + x0) * 4
    histR[data[pL]]++
    histG[data[pL + 1]]++
    histB[data[pL + 2]]++
    const pR = (y * width + xR) * 4
    histR[data[pR]]++
    histG[data[pR + 1]]++
    histB[data[pR + 2]]++
    edgeCount += 2
  }
  const bg0 = histMedian(histR, edgeCount)
  const bg1 = histMedian(histG, edgeCount)
  const bg2 = histMedian(histB, edgeCount)

  const runs: { top: number; bottom: number }[] = []
  let left = x1, right = x0, start = -1
  for (let y = y0; y < y1; y++) {
    let ink = false
    const rowOff = y * width
    for (let x = x0; x < x1; x++) {
      const p = (rowOff + x) * 4
      const dr = Math.abs(bg0 - data[p])
      const dg = Math.abs(bg1 - data[p + 1])
      const db = Math.abs(bg2 - data[p + 2])
      if (dr < 64 && dg < 64 && db < 64) continue
      ink = true
      if (x < left) left = x
      if (x + 1 > right) right = x + 1
    }
    if (ink && start < 0) start = y
    if (!ink && start >= 0) { runs.push({ top: start, bottom: y }); start = -1 }
  }
  if (start >= 0) runs.push({ top: start, bottom: y1 })
  const em = right - left
  if (em < 4 || !runs.length) return null
  const glyphs: typeof runs = []
  for (const run of runs) {
    const prev = glyphs.at(-1)
    if (prev && run.bottom - prev.top <= em * 1.15 && run.top - prev.bottom < em * 0.5) prev.bottom = run.bottom
    else glyphs.push({ ...run })
  }
  // Connected script / noise is not a stack of upright square glyphs. Let the
  // rotated candidates or vision model handle it instead of slicing letters.
  if (glyphs.length < 2 || glyphs.some((g) => g.bottom - g.top > em * 1.65)) return null
  const side = 48, outW = side * glyphs.length
  const out = new Uint8Array(outW * side * 4)
  const out32 = new Uint32Array(out.buffer)
  const bgWord = ((255 << 24) | (bg2 << 16) | (bg1 << 8) | bg0) >>> 0
  out32.fill(bgWord)

  const aligned = data.byteOffset % 4 === 0
  const src32 = aligned ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2) : null

  glyphs.forEach((g, i) => {
    const h = g.bottom - g.top
    const scale = 40 / Math.max(em, h)
    const wOut = Math.round(em * scale), hOut = Math.round(h * scale)
    const padX = i * side + ((side - wOut) >> 1)
    const padY = (side - hOut) >> 1
    for (let y = 0; y < hOut; y++) {
      const sy = (g.top + Math.min(h - 1, (y / scale) | 0)) * width + left
      const dy = (y + padY) * outW + padX
      if (src32) {
        for (let x = 0; x < wOut; x++) {
          out32[dy + x] = src32[sy + Math.min(em - 1, (x / scale) | 0)]
        }
      } else {
        for (let x = 0; x < wOut; x++) {
          const source = (sy + Math.min(em - 1, (x / scale) | 0)) * 4
          const dest = (dy + x) * 4
          out[dest] = data[source]
          out[dest + 1] = data[source + 1]
          out[dest + 2] = data[source + 2]
          out[dest + 3] = data[source + 3]
        }
      }
    }
  })
  return { data: out, width: outW, height: side, glyphs: glyphs.length }
}
