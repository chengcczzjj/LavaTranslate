// 译文排版：字号估计、单行适配、多行按原文"行槽位"流式排版。宽度一律用 canvas 测量（快、与 DOM 渲染一致）

// ------------------------------------------------------------------ 字体
const FAMILIES: Record<string, string> = {
  'zh-Hans': '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif',
  'zh-Hant': '"Segoe UI Variable Text", "Segoe UI", "Microsoft JhengHei UI", "Microsoft JhengHei", "PingFang TC", sans-serif',
  ja: '"Segoe UI Variable Text", "Segoe UI", "Yu Gothic UI", "Meiryo UI", "Hiragino Sans", sans-serif',
  ko: '"Segoe UI Variable Text", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", sans-serif',
  default: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif'
}

export const MONO = '"Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", monospace'

export function familyFor(lang: string) {
  return FAMILIES[lang] ?? FAMILIES.default
}

export function isCjk(lang: string) {
  return /^(zh|ja|ko)(?:-|$)/i.test(lang)
}

export const isRtl = (lang: string) => /^(ar|fa|he|ur)(?:-|$)/i.test(lang)

const CJK_RE = /[぀-ヿ㐀-鿿가-힯豈-﫿＀-￯]/

/** 文本里中日韩字符是否占多数 */
export function mostlyCjk(text: string) {
  const t = [...text.replace(/\s/g, '')]
  if (!t.length) return false
  return t.filter((c) => CJK_RE.test(c)).length / t.length > 0.4
}

// ------------------------------------------------------------------ 测量
let ctx: CanvasRenderingContext2D | null = null
let lastFont = ''
const CACHE_GEN_LIMIT = 12_000
let hotWidthCache = new Map<string, number>()
let warmWidthCache = new Map<string, number>()

export function measure(font: string, s: string) {
  if (!s) return 0
  const k = font + '\u0000' + s
  let w = hotWidthCache.get(k)
  if (w !== undefined) return w
  w = warmWidthCache.get(k)
  if (w !== undefined) {
    if (hotWidthCache.size >= CACHE_GEN_LIMIT) {
      warmWidthCache = hotWidthCache
      hotWidthCache = new Map()
    }
    hotWidthCache.set(k, w)
    return w
  }
  if (!ctx) ctx = document.createElement('canvas').getContext('2d')!
  if (font !== lastFont) {
    ctx.font = font
    lastFont = font
  }
  w = ctx.measureText(s).width
  if (hotWidthCache.size >= CACHE_GEN_LIMIT) {
    warmWidthCache = hotWidthCache
    hotWidthCache = new Map()
  }
  hotWidthCache.set(k, w)
  return w
}

/** 量化字号到 0.25px 网格：Canvas 测量与 CSS 渲染使用完全一致的字号，且大幅提升跨段落字宽缓存命中率 */
export const quantizeFs = (fs: number) => Math.round(fs * 4) / 4

export const fontOf = (weight: number, fs: number, family: string) => `${weight} ${quantizeFs(fs)}px ${family}`

// ------------------------------------------------------------------ 字号
/**
 * 笔画实际高度占字号的比例，取决于文本里有没有上伸/下伸字母：
 * 方块字 ≈ 0.87em；拉丁 同时有上伸(bdfhklt、大写、数字)和下伸(gjpqy) ≈ 0.95em，只有上伸 ≈ 0.73em，只有下伸 ≈ 0.71em，都没有 ≈ 0.53em（x 高度）
 */
export function inkFactor(text: string) {
  // 方块字本身约 0.87em；全角括号、书名号与拉丁下伸字母会超出方块字的上下范围，合起来约 1em
  if (CJK_RE.test(text)) return /[（）「」『』【】〔〕()[\]{}gjpqy]/.test(text) ? 1.0 : 0.87
  const asc = /[A-Z0-9bdfhiklt'"!?#$%&@/\\|(){}[\]]/.test(text)
  const desc = /[gjpqy(),;{}[\]|@$]/.test(text)
  return asc && desc ? 0.95 : asc ? 0.73 : desc ? 0.71 : 0.53
}

/** 目标文字相对原文字号的视觉补偿：同字号下方块字看起来比拉丁字母大 */
export function scriptRatio(srcCjk: boolean, cjk: boolean) {
  return cjk && !srcCjk ? 0.92 : !cjk && srcCjk ? 1.06 : 1
}

// ------------------------------------------------------------------ 折行
const NO_START = /^[，。、；：？！）」』”’》〉】〕…—,.;:!?)\]}%·]/
const NO_END = /[（「『“‘《〈【〔([{]$/
const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const THAI_WORD_SEG = new Intl.Segmenter('th', { granularity: 'word' })

export function segmentGraphemes(text: string): string[] {
  return Array.from(GRAPHEME_SEG.segment(text), (s) => s.segment)
}

/** 切成不可再分的排版单元：方块字逐字、拉丁词整体（带后随空格），并处理避头尾 */
export function tokenize(text: string): string[] {
  const raw = text.match(/[⺀-鿿가-힯豈-﫿＀-￯　-〿]|[^\s⺀-鿿가-힯豈-﫿＀-￯　-〿]+\s*|\s+/g) ?? []
  const out: string[] = []
  for (const u of raw) {
    const prev = out[out.length - 1]
    if (prev !== undefined && (NO_START.test(u) || NO_END.test(prev) || !u.trim())) out[out.length - 1] = prev + u
    else out.push(u)
  }
  return out
}

export interface Slot {
  x: number
  y: number
  w: number
  h: number
}

/** 一个排版单元比当前行还宽时怎么办：按字符硬断 / 拉丁单词加连字符断开 / 空出本行放到下一行 / 放弃这种排法 */
export type Wide = 'break' | 'hyphen' | 'skip' | 'fail'

/** 长网址、路径这类很长的单元：只有它们才允许按字符硬断，普通单词宁可缩小字号 */
export const longUnit = (u: string) => u.trim().length >= 16

/** 把排版单元依次排进各行，第 k 行宽 widthOf(k)，最多 maxLines 行；放不下返回 null */
export function breakLines(
  units: string[],
  font: string,
  widthOf: (k: number) => number,
  maxLines: number,
  wide: (unit: string, k: number) => Wide = () => 'break'
): string[] | null {
  let us: string[] | null = null
  const lines: string[] = []
  let i = 0
  const get = (idx: number) => (us ? us[idx] : units[idx])
  const len = () => (us ? us.length : units.length)
  const mutate = (idx: number, val: string) => {
    if (!us) us = [...units]
    us[idx] = val
  }
  while (i < len()) {
    const k = lines.length
    if (k >= maxLines) return null
    const w = widthOf(k)
    if (!(w > 0)) return null
    let line = ''
    while (i < len()) {
      const cur = get(i)
      const next = line + cur
      if (measure(font, next.trimEnd()) <= w) {
        line = next
        i++
        continue
      }
      if (line) break
      const how = wide(cur, k)
      if (how === 'fail') return null
      const word = cur.trimEnd()
      if (how === 'hyphen' && /^[A-Za-zÀ-ɏ]{6,}$/.test(word)) {
        // 两侧各至少留 3 个字母
        let n = 3
        if (measure(font, word.slice(0, n) + '-') > w) return null
        while (n < word.length - 3 && measure(font, word.slice(0, n + 1) + '-') <= w) n++
        line = word.slice(0, n) + '-'
        mutate(i, cur.slice(n))
      } else if (how === 'break' || how === 'hyphen') {
        let cut = ''
        for (const { segment: ch } of GRAPHEME_SEG.segment(cur)) {
          if (measure(font, cut + ch) > w) break
          cut += ch
        }
        if (!cut) return null
        line = cut
        const rest = cur.slice(cut.length)
        mutate(i, rest)
        if (!rest) i++
      }
      // 不允许在无上限的空行里一直跳过同一个单元。
      if (how === 'skip' && !Number.isFinite(maxLines)) return null
      break
    }
    lines.push(line.trimEnd())
  }
  return lines
}

/** Thai has dictionary word boundaries even without spaces. */
function proseUnits(text: string, language: string): string[] {
  if (/^th(?:-|$)/i.test(language)) {
    const units: string[] = []
    for (const { segment } of THAI_WORD_SEG.segment(text)) {
      const prev = units.at(-1)
      if (prev !== undefined && (NO_START.test(segment) || NO_END.test(prev) || !segment.trim())) units[units.length - 1] += segment
      else units.push(segment)
    }
    return units
  }
  return tokenize(text)
}

/** Fast O(U) line-count probe matching wrapProse's exact feasibility & row count without running O(U^2) balancing DP. */
export function countProseLines(
  text: string, font: string, widthOf: (k: number) => number,
  maxLines: number, language: string, emergency = false
): number | null {
  const greedy = breakLines(proseUnits(text, language), font, widthOf, maxLines, () => (emergency ? 'break' : 'fail'))
  return greedy ? greedy.length : null
}

/** Keep the minimum column count that fits this font, then balance lengths.
 * Try smaller fonts before emergency grapheme breaks; bound work for huge text. */
export function wrapProse(
  text: string, font: string, widthOf: (k: number) => number,
  maxLines: number, language: string, emergency = false
): string[] | null {
  const units = proseUnits(text, language)
  const greedy = breakLines(units, font, widthOf, maxLines, () => emergency ? 'break' : 'fail')
  if (!greedy || greedy.length < 2 || emergency || units.length > 100 || greedy.length > 20) return greedy
  const count = greedy.length
  const stride = count + 1
  const seen = new Uint8Array((units.length + 1) * stride)
  const memo = new Array<{ cost: number; rows: string[] } | null>((units.length + 1) * stride)
  const solve = (start: number, row: number): { cost: number; rows: string[] } | null => {
    if (row === count) return start === units.length ? { cost: 0, rows: [] } : null
    const idx = start * stride + row
    if (seen[idx]) return memo[idx]
    const capacity = widthOf(row)
    let best: { cost: number; rows: string[] } | null = null, value = ''
    for (let end = start + 1; end <= units.length - (count - row - 1); end++) {
      value += units[end - 1]
      const advance = measure(font, value.trimEnd())
      if (advance > capacity) break
      const tail = solve(end, row + 1)
      if (!tail) continue
      const cost = (1 - advance / capacity) ** 2 + tail.cost
      if (!best || cost < best.cost) best = { cost, rows: [value.trimEnd(), ...tail.rows] }
    }
    seen[idx] = 1
    memo[idx] = best
    return best
  }
  return solve(0, 0)?.rows ?? greedy
}

/** Keep whole words at the visible tail too; full text remains available to copy. */
export function ellipsizeProse(text: string, font: string, widthOf: (k: number) => number, maxLines: number, language: string) {
  const units = proseUnits(text, language)
  let lo = 0, hi = units.length, bestN = -1
  while (lo <= hi) {
    const n = (lo + hi) >> 1
    const cand = units.slice(0, n).join('').trimEnd() + '…'
    if (countProseLines(cand, font, widthOf, maxLines, language) !== null) {
      bestN = n
      lo = n + 1
    } else {
      hi = n - 1
    }
  }
  if (bestN < 0) return wrapProse('…', font, widthOf, maxLines, language)
  return wrapProse(units.slice(0, bestN).join('').trimEnd() + '…', font, widthOf, maxLines, language)
}
