// 从截图像素中分析一行原文的视觉样式：背景色、文字色、粗细、对齐、两侧空白、笔画上下边界
import type { BlockColors, Rect } from '@shared/types'

interface Bucket {
  n: number
  r: number
  g: number
  b: number
}

// 复用 12-bit 颜色直方图（4096 桶），避免每行 OCR 分配两个 Map 与数百个 Bucket 对象
const histN = new Int32Array(4096)
const histR = new Int32Array(4096)
const histG = new Int32Array(4096)
const histB = new Int32Array(4096)
const histTouched = new Uint16Array(4096)
let histLen = 0

function resetHist() {
  for (let i = 0; i < histLen; i++) histN[histTouched[i]] = 0
  histLen = 0
}

function addHist(r: number, g: number, b: number) {
  const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
  const n = histN[k]
  if (n === 0) {
    histTouched[histLen++] = k
    histN[k] = 1
    histR[k] = r
    histG[k] = g
    histB[k] = b
  } else {
    histN[k] = n + 1
    histR[k] += r
    histG[k] += g
    histB[k] += b
  }
}

function finishHist(): { top: Bucket | null; total: number } {
  let bestK = -1
  let bestN = 0
  let total = 0
  for (let i = 0; i < histLen; i++) {
    const k = histTouched[i]
    const n = histN[k]
    total += n
    if (n > bestN) {
      bestN = n
      bestK = k
    }
  }
  const top = bestK >= 0 ? { n: bestN, r: histR[bestK], g: histG[bestK], b: histB[bestK] } : null
  resetHist()
  return { top, total }
}

function distSq(r0: number, g0: number, b0: number, r: number, g: number, b: number) {
  const dr = r0 - r
  const dg = g0 - g
  const db = b0 - b
  return dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11
}

function dist(a: number[], r: number, g: number, b: number) {
  return Math.sqrt(distSq(a[0], a[1], a[2], r, g, b)) * 1.7
}

const sqThr = (thr: number) => (thr / 1.7) * (thr / 1.7)
const THR_60_SQ = sqThr(60)
const THR_45_SQ = sqThr(45)
const THR_30_SQ = sqThr(30)

function lum([r, g, b]: number[]) {
  const f = (c: number) => {
    c /= 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

function contrast(a: number[], b: number[]) {
  const la = lum(a)
  const lb = lum(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const hex = (c: number[]) => '#' + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')

const chanHist = new Uint32Array(256)

/**
 * 文字色。不能用众数或整体平均：ClearType 次像素抗锯齿时 R/G/B 三个子像素各有各的覆盖率，
 * 小字号笔画边缘带蓝/橙色边，数量往往比笔画中心还多。但每个通道在其"完全覆盖"的像素上
 * 取到的正好是文字色 —— 所以逐通道取极值方向的分位数。
 */
function inkColor(px: Uint8Array, ink: number[], bg: number[]): number[] {
  const len = ink.length
  const out = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    chanHist.fill(0)
    let sum = 0
    for (let k = 0; k < len; k++) {
      const v = px[ink[k] + c]
      sum += v
      chanHist[v]++
    }
    const target = Math.round((len - 1) * (sum / len < bg[c] ? 0.06 : 0.94))
    let acc = 0
    for (let v = 0; v < 256; v++) {
      acc += chanHist[v]
      if (acc > target) {
        out[c] = v
        break
      }
    }
  }
  return out
}

let scratchCore = new Uint8Array(0)
let scratchRunH = new Uint16Array(0)
let scratchThickHist = new Uint32Array(256)

const FREE_CAP = 1600

/**
 * @param px 整屏（或横向条带）RGBA 像素
 * @param W  整屏宽（物理像素）
 * @param r  一行文字的 OCR 框（物理像素，与 px 坐标系一致）
 * @param lineH 行高（物理像素）
 */
export function sampleColors(px: Uint8Array, W: number, H: number, r: Rect, lineH: number): BlockColors {
  const x0 = Math.max(0, Math.floor(r.x))
  const y0 = Math.max(0, Math.floor(r.y))
  const x1 = Math.min(W - 1, Math.ceil(r.x + r.w) - 1)
  const y1 = Math.min(H - 1, Math.ceil(r.y + r.h) - 1)
  const bw = x1 - x0 + 1
  const bh = y1 - y0 + 1

  // ---- 背景：框外 1~3px 一圈像素的众数；若外圈被别的元素占据而框内主色更显著，用框内主色
  resetHist()
  const at = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return
    const i = (y * W + x) * 4
    addHist(px[i], px[i + 1], px[i + 2])
  }
  for (let t = 1; t <= 3; t++) {
    for (let x = x0 - t; x <= x1 + t; x++) {
      at(x, y0 - t)
      at(x, y1 + t)
    }
    for (let y = y0 - t; y <= y1 + t; y++) {
      at(x0 - t, y)
      at(x1 + t, y)
    }
  }
  const { top: rb, total: ringTotal } = finishHist()

  for (let y = y0; y <= y1; y++) {
    let i = (y * W + x0) * 4
    for (let x = x0; x <= x1; x++, i += 4) {
      addHist(px[i], px[i + 1], px[i + 2])
    }
  }
  const { top: ib, total: innerTotal } = finishHist()
  let bgB = rb ?? ib!
  if (rb && ib && (ib.n / Math.max(1, innerTotal) > 0.55 || (ib.n / Math.max(1, innerTotal) > 0.45 && rb.n / Math.max(1, ringTotal) < 0.35))) bgB = ib
  const bg0 = bgB.r / bgB.n
  const bg1 = bgB.g / bgB.n
  const bg2 = bgB.b / bgB.n
  const bg = [bg0, bg1, bg2]

  // ---- 文字色：按横向分段各自取色，再取墨迹最多的那一类（行内夹着彩色链接时以正文颜色为准）
  const segW = Math.max(24, Math.round(lineH * 2.5))
  const segs: { ink: number[]; color: number[] }[] = []
  const collectSegs = (thrSq: number) => {
    for (let sx = x0; sx <= x1; sx += segW) {
      const ink: number[] = []
      const sxEnd = Math.min(x1 + 1, sx + segW)
      for (let y = y0; y <= y1; y++) {
        let i = (y * W + sx) * 4
        for (let x = sx; x < sxEnd; x++, i += 4) {
          if (distSq(bg0, bg1, bg2, px[i], px[i + 1], px[i + 2]) > thrSq) ink.push(i)
        }
      }
      if (ink.length >= 6) segs.push({ ink, color: inkColor(px, ink, bg) })
    }
  }
  collectSegs(THR_60_SQ)
  if (!segs.length) collectSegs(THR_30_SQ)
  let fg: number[]
  let sampledFg: number[] | null = null
  if (segs.length) {
    const groups: { segs: typeof segs; n: number }[] = []
    for (const s of segs) {
      const g = groups.find((g) => distSq(g.segs[0].color[0], g.segs[0].color[1], g.segs[0].color[2], s.color[0], s.color[1], s.color[2]) < THR_45_SQ)
      if (g) {
        g.segs.push(s)
        g.n += s.ink.length
      } else groups.push({ segs: [s], n: s.ink.length })
    }
    const best = groups.sort((a, b) => b.n - a.n)[0]
    sampledFg = inkColor(
      px,
      best.segs.flatMap((s) => s.ink),
      bg
    )
    fg = [...sampledFg]
  } else fg = lum(bg) > 0.4 ? [24, 24, 28] : [240, 240, 244]

  // ---- 笔画：用真实采样到的文字色计算墨迹阈值（避免低对比度占位文字被提亮成纯黑后阈值飙升而漏检笔画）
  const fgD = dist(bg, (sampledFg ?? fg)[0], (sampledFg ?? fg)[1], (sampledFg ?? fg)[2])
  const thrCoreSq = sqThr(Math.max(sampledFg ? 28 : 40, fgD * 0.62))
  const thrInkSq = sqThr(Math.max(sampledFg ? 24 : 36, fgD * 0.45))

  if (contrast(fg, bg) < 2.2) {
    const pole = lum(bg) > 0.4 ? [24, 24, 28] : [245, 245, 248]
    if (!sampledFg) fg = pole
    else {
      for (const t of [0.35, 0.55, 0.75, 1]) {
        const cand = sampledFg.map((v, idx) => v + (pole[idx] - v) * t)
        if (contrast(cand, bg) >= 2.8 || t === 1) {
          fg = cand
          break
        }
      }
    }
  }

  // 检测框外扩常把输入框、按钮的左右竖边框一并框入；剔除紧贴框两侧且贯通上下的边框列，防止它们把上下横边框连进文字行带
  let borderCol: Uint8Array | null = null
  if (bw >= bh && bh >= 10) {
    const edgeW = Math.min(bw >> 2, Math.ceil(bh * 0.45))
    const checkEdgeCol = (x: number) => {
      let topY = -1
      let botY = -1
      let cnt = 0
      for (let y = 0; y < bh; y++) {
        const i = ((y0 + y) * W + x0 + x) * 4
        if (distSq(bg0, bg1, bg2, px[i], px[i + 1], px[i + 2]) > thrInkSq) {
          if (topY < 0) topY = y
          botY = y
          cnt++
        }
      }
      if (topY >= 0 && topY <= 1 && botY >= bh - 2 && cnt >= Math.ceil(bh * 0.7)) {
        borderCol ??= new Uint8Array(bw)
        borderCol[x] = 1
      }
    }
    for (let x = 0; x < edgeW; x++) checkEdgeCol(x)
    for (let x = Math.max(edgeW, bw - edgeW); x < bw; x++) checkEdgeCol(x)
  }

  // 笔画所在的连续行带：取墨迹总量最大的一段连续非空行（行距处为空行），
  // 排除上下相邻行的笔画，也避免被输入框上下边框或下划线带偏
  const rows = new Int32Array(bh)
  for (let y = 0; y < bh; y++) {
    let i = ((y0 + y) * W + x0) * 4
    let cnt = 0
    for (let x = 0; x < bw; x++, i += 4) {
      if (!borderCol?.[x] && distSq(bg0, bg1, bg2, px[i], px[i + 1], px[i + 2]) > thrInkSq) cnt++
    }
    rows[y] = cnt
  }
  let bandT = 0
  let bandB = -1
  let bestSum = 0
  let bestInterior = false
  for (let y = 0; y < bh; ) {
    if (!rows[y]) {
      y++
      continue
    }
    let e = y
    let sum = 0
    while (e < bh && rows[e]) sum += rows[e++]
    const edgeStrip = bw >= bh && bh >= 12 && e - y <= 3 && (y === 0 || e === bh)
    const interior = !edgeStrip
    if ((interior && !bestInterior) || (interior === bestInterior && sum > bestSum)) {
      bestInterior = interior
      bestSum = sum
      bandT = y
      bandB = e - 1
    }
    y = e
  }

  const inkTop = new Array<number>(bw).fill(-1)
  const inkBot = new Array<number>(bw).fill(-1)
  const area = bw * bh
  if (scratchCore.length < area) scratchCore = new Uint8Array(area)
  const core = scratchCore
  let stroke = 0

  if (bestSum > 0) {
    if (scratchRunH.length < area) scratchRunH = new Uint16Array(area)
    const runH = scratchRunH
    for (let y = bandT; y <= bandB; y++) {
      const rowOff = y * bw
      let i = ((y0 + y) * W + x0) * 4
      let runStart = -1
      for (let x = 0; x < bw; x++, i += 4) {
        const dSq = borderCol?.[x] ? 0 : distSq(bg0, bg1, bg2, px[i], px[i + 1], px[i + 2])
        if (dSq > thrInkSq) {
          if (inkTop[x] < 0) inkTop[x] = y
          inkBot[x] = y
          if (dSq > thrCoreSq) {
            core[rowOff + x] = 1
            if (runStart < 0) runStart = x
            continue
          }
        }
        core[rowOff + x] = 0
        if (runStart >= 0) {
          const hLen = x - runStart
          for (let k = runStart; k < x; k++) runH[rowOff + k] = hLen
          runStart = -1
        }
      }
      if (runStart >= 0) {
        const hLen = bw - runStart
        for (let k = runStart; k < bw; k++) runH[rowOff + k] = hLen
      }
    }

    // 粗细：每个笔画像素所在的横向/纵向连续段取较短者 ≈ 该处笔画厚度（竖笔看横向、横笔看纵向），取中位数。
    // 用横向+纵向两次线性游程替代四向 while 扫描与排序，耗时从 O(bw^2 * bh) 降到 O(bw * bh)
    const maxThick = Math.min(bw, bandB - bandT + 1)
    if (scratchThickHist.length <= maxThick) scratchThickHist = new Uint32Array(maxThick + 64)
    const thickHist = scratchThickHist
    thickHist.fill(0, 0, maxThick + 1)
    let coreTotal = 0
    for (let x = 0; x < bw; x++) {
      let yStart = -1
      for (let y = bandT; y <= bandB; y++) {
        if (core[y * bw + x]) {
          if (yStart < 0) yStart = y
        } else if (yStart >= 0) {
          const vLen = y - yStart
          for (let ky = yStart; ky < y; ky++) {
            const hLen = runH[ky * bw + x]
            thickHist[hLen < vLen ? hLen : vLen]++
          }
          coreTotal += vLen
          yStart = -1
        }
      }
      if (yStart >= 0) {
        const vLen = bandB - yStart + 1
        for (let ky = yStart; ky <= bandB; ky++) {
          const hLen = runH[ky * bw + x]
          thickHist[hLen < vLen ? hLen : vLen]++
        }
        coreTotal += vLen
      }
    }
    if (coreTotal > 0) {
      const mid = coreTotal >> 1
      let acc = 0
      for (let t = 1; t <= maxThick; t++) {
        acc += thickHist[t]
        if (acc > mid) {
          stroke = t
          break
        }
      }
    }
  }

  const bandH = Math.max(1, bandB - bandT + 1)
  // 实测（Segoe/Arial/Verdana/雅黑/游ゴシック 多页面）：常规体 ≤ 0.111，粗体 ≥ 0.123；1px 的笔画一律视为常规体
  const bold = stroke >= 2 && stroke / bandH > 0.118

  // ---- 两侧空白：沿笔画带的几条水平线向外走，直到碰到非背景像素
  const p0 = (y0 + Math.round(bandT + (bandB - bandT) * 0.25)) * W
  const p1 = (y0 + Math.round(bandT + (bandB - bandT) * 0.5)) * W
  const p2 = (y0 + Math.round(bandT + (bandB - bandT) * 0.75)) * W
  const probeHit = (x: number) => {
    const i0 = (p0 + x) * 4
    if (distSq(bg0, bg1, bg2, px[i0], px[i0 + 1], px[i0 + 2]) > THR_30_SQ) return true
    const i1 = (p1 + x) * 4
    if (distSq(bg0, bg1, bg2, px[i1], px[i1 + 1], px[i1 + 2]) > THR_30_SQ) return true
    const i2 = (p2 + x) * 4
    return distSq(bg0, bg1, bg2, px[i2], px[i2 + 1], px[i2 + 2]) > THR_30_SQ
  }
  const free = (dir: -1 | 1) => {
    let x = dir < 0 ? x0 - 1 : x1 + 1
    let n = 0
    while (n < FREE_CAP && x >= 0 && x < W) {
      if (probeHit(x)) break
      x += dir
      n++
    }
    return n
  }
  const freeL = free(-1)
  const freeR = free(1)
  // 居中：两侧都碰到了边界且宽度相当。空白较小（按钮、标签）时允许 30% 误差；
  // 空白很大时（对话框里的居中文字）必须几乎相等，避免把左对齐的文字误判为居中
  const lo = Math.min(freeL, freeR)
  const hi = Math.max(freeL, freeR)
  const center = hi < FREE_CAP && (lo <= lineH * 4 ? hi - lo <= Math.max(5, hi * 0.3) : hi - lo <= Math.max(4, hi * 0.02))

  const right = !center && freeR <= lineH * 1.5 && freeL >= lineH * 2 && freeR < freeL * 0.25

  return { bg: hex(bg), fg: hex(fg), bold, center, right, freeL, freeR, inkTop, inkBot }
}

export function isDark(color: string) {
  const v = parseInt(color.slice(1), 16)
  return lum([(v >> 16) & 255, (v >> 8) & 255, v & 255]) < 0.25
}
