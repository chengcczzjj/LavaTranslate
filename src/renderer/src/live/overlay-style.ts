// 实时区域翻译「覆盖模式」字号与样式识别：
// 不再沿用静态截图的原框槽位排版或缩放截断，而是从覆盖区域 OCR 行与笔画高度识别原文字号，
// 以同等视觉字号在覆盖框内完整流式展示全部译文。
import type { BlockColors, OcrLine } from '@shared/types'
import { familyFor, inkFactor, isCjk, mostlyCjk, quantizeFs, scriptRatio } from '../lib/fit'

export interface LiveOverlayStyle {
  fontSize: number
  family: string
  weight: number
  fg: string
  bg: string
  align: 'center' | 'start'
  isDarkBg: boolean
}

function parseHexRgb(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback
  const v = parseInt(hex.slice(1), 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

function relLum([r, g, b]: [number, number, number]): number {
  const ch = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = relLum(a)
  const l2 = relLum(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function toHex([r, g, b]: [number, number, number]): string {
  return (
    '#' +
    [r, g, b]
      .map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0'))
      .join('')
  )
}

function ensureReadableFg(fg: [number, number, number], bg: [number, number, number]): [number, number, number] {
  if (contrastRatio(fg, bg) >= 4.5) return fg
  const darkBg = relLum(bg) < 0.36
  const pole: [number, number, number] = darkBg ? [248, 249, 252] : [20, 22, 28]
  for (const t of [0.35, 0.55, 0.75, 1]) {
    const cand: [number, number, number] = [
      fg[0] + (pole[0] - fg[0]) * t,
      fg[1] + (pole[1] - fg[1]) * t,
      fg[2] + (pole[2] - fg[2]) * t
    ]
    if (contrastRatio(cand, bg) >= 4.6 || t === 1) return cand
  }
  return pole
}

/** 估计单行原文的实际 CSS 字号（优先依据像素级笔画上下边界，无像素采样时退回检测框高度） */
export function estimateOcrLineFontSize(line: OcrLine, st: BlockColors | undefined, scale: number): number {
  const sc = scale > 0 ? scale : 1
  if (line.vertical) {
    return Math.max(8, line.box.w * 0.72) / sc
  }
  const boxFs = Math.max(8, (line.box.h - 3.5) / 1.03)
  if (st && st.inkTop.length > 0 && line.score >= 0.5) {
    let cols = 0
    let inkT = Infinity
    let inkB = -Infinity
    for (let x = 0; x < st.inkTop.length; x++) {
      if (st.inkTop[x] < 0) continue
      cols++
      if (st.inkTop[x] < inkT) inkT = st.inkTop[x]
      if (st.inkBot[x] + 1 > inkB) inkB = st.inkBot[x] + 1
    }
    if (cols >= 3 && inkB > inkT) {
      const inkFs = (inkB - inkT) / inkFactor(line.text || 'A')
      return Math.min(boxFs * 1.2, Math.max(boxFs * 0.42, inkFs)) / sc
    }
  }
  return boxFs / sc
}

function weightedMedian(items: { value: number; weight: number }[]): number {
  const sorted = [...items].sort((a, b) => a.value - b.value)
  const total = sorted.reduce((acc, it) => acc + it.weight, 0)
  let acc = 0
  for (const it of sorted) {
    acc += it.weight
    if (acc >= total * 0.5) return it.value
  }
  return sorted[sorted.length - 1]?.value ?? 20
}

function weightedMajority(items: { key: string; weight: number }[], fallback: string): string {
  const map = new Map<string, number>()
  for (const it of items) {
    map.set(it.key, (map.get(it.key) ?? 0) + it.weight)
  }
  let best = fallback
  let bestW = -1
  for (const [k, w] of map) {
    if (w > bestW) {
      best = k
      bestW = w
    }
  }
  return best
}

export function estimateLiveOverlayStyle(opts: {
  lines: OcrLine[]
  colors: Record<number, BlockColors>
  scale: number
  targetLang: string
  regionWidthCss: number
  paragraphCount?: number
  fallbackFontSize?: number
}): LiveOverlayStyle {
  const {
    lines,
    colors,
    scale,
    targetLang,
    regionWidthCss,
    paragraphCount = 1,
    fallbackFontSize = 20
  } = opts
  const sc = scale > 0 ? scale : 1
  const family = familyFor(targetLang)
  const dstCjk = isCjk(targetLang)
  const validLines = lines.filter((l) => l.text && l.text.trim().length > 0 && l.box.w > 0 && l.box.h > 0)

  if (!validLines.length) {
    const fs = quantizeFs(Math.max(12, Math.min(64, fallbackFontSize)))
    return {
      fontSize: fs,
      family,
      weight: dstCjk && fs > 26 ? 500 : 550,
      fg: '#f6f7fb',
      bg: 'rgba(18, 20, 28, 0.92)',
      align: 'center',
      isDarkBg: true
    }
  }

  const fsSamples: { value: number; weight: number }[] = []
  const bgVotes: { key: string; weight: number }[] = []
  const fgVotes: { key: string; weight: number }[] = []
  let boldWeight = 0
  let centerWeight = 0
  let totalWeight = 0

  const regionPhysW = Math.max(1, regionWidthCss * sc)

  for (const l of validLines) {
    const st = colors[l.id]
    const charWeight = Math.max(1, [...l.text.replace(/\s+/g, '')].length)
    totalWeight += charWeight
    fsSamples.push({ value: estimateOcrLineFontSize(l, st, sc), weight: charWeight })
    if (st) {
      bgVotes.push({ key: st.bg, weight: charWeight })
      fgVotes.push({ key: st.fg, weight: charWeight })
      if (st.bold) boldWeight += charWeight
      if (st.center) centerWeight += charWeight
    } else {
      const marginL = Math.max(0, l.box.x)
      const marginR = Math.max(0, regionPhysW - (l.box.x + l.box.w))
      if (marginL >= regionPhysW * 0.08 && marginR >= regionPhysW * 0.08 && Math.abs(marginL - marginR) <= regionPhysW * 0.18) {
        centerWeight += charWeight
      }
    }
  }

  // 补充几何居中判定：视频硬字幕通常在选区内左右留白对称，即使背景纹理变化导致 sampleColors 未标 center 也能稳定识别居中
  let geomCenterWeight = 0
  for (const l of validLines) {
    const charWeight = Math.max(1, [...l.text.replace(/\s+/g, '')].length)
    const marginL = Math.max(0, l.box.x)
    const marginR = Math.max(0, regionPhysW - (l.box.x + l.box.w))
    if (marginL >= regionPhysW * 0.1 && marginR >= regionPhysW * 0.1 && Math.abs(marginL - marginR) <= regionPhysW * 0.16) {
      geomCenterWeight += charWeight
    }
  }

  const rawSrcFs = weightedMedian(fsSamples)
  const srcCjk = mostlyCjk(validLines.map((l) => l.text).join(''))
  const fontSize = quantizeFs(Math.max(12, Math.min(64, rawSrcFs * scriptRatio(srcCjk, dstCjk))))

  const domBgHex = weightedMajority(bgVotes, '#141620')
  const domFgHex = weightedMajority(fgVotes, '#f6f7fb')
  const bgRgb = parseHexRgb(domBgHex, [20, 22, 32])
  const darkBg = relLum(bgRgb) < 0.36
  const fgRgb = ensureReadableFg(parseHexRgb(domFgHex, darkBg ? [246, 247, 251] : [22, 24, 30]), bgRgb)

  const isBold = boldWeight * 2 > totalWeight
  const weight = isBold ? (dstCjk && fontSize > 26 ? 550 : 600) : 500

  // 多条独立聊天记录（>= 3 段）一律按阅读起点对齐；1~2 段字幕若原文居中则居中，否则按起点对齐（对话框/列表）
  const isCentered = paragraphCount <= 2 && Math.max(centerWeight, geomCenterWeight) * 2 >= totalWeight

  return {
    fontSize,
    family,
    weight,
    fg: toHex(fgRgb),
    bg: `rgba(${bgRgb[0]}, ${bgRgb[1]}, ${bgRgb[2]}, ${darkBg ? 0.9 : 0.94})`,
    align: isCentered ? 'center' : 'start',
    isDarkBg: darkBg
  }
}
