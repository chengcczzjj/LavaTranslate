// 实时区域动态字幕翻译 — 三级漏斗变化检测、文本防抖稳定器与分段后整块记忆
// 1. Stage 1 稀疏交错网格像素初筛（<0.1ms）：画面静止或仅有闪烁光标时 0 算力直接跳过；
// 2. Stage 2 原字幕框笔画边缘指纹门控（<0.2ms）：视频背景高速运动但前景字幕未换句时，抑制无效高频 OCR；
// 3. Stage 3 自适应全场景文本稳定器：
//    - 视频硬切字幕（非前缀突变）：0ms 等待，立即触发翻译；
//    - 游戏/直播打字机逐字吐字（前缀增长）：自动挂起 220ms（慢速档 450ms）等吐完再翻，超上限分段先出；
//    - 会议/滚动聊天（多行位移重合）：始终先对完整 OCR 行做 groupOcrLines，分段后再查会话整块记忆（0ms 复用），绝不删减残缺 OCR 行；
//    - 短暂空帧保持（400ms）：过滤影视台词切句间隙的瞬时无字帧，消除字幕条闪烁。
import type { OcrLine, SubtitleContextEntry, TranslatedBlock } from '../shared/types'
import { groupOcrLines, type GroupedBlock } from './local-hymt'

export interface SparseSample {
  width: number
  height: number
  cols: number
  rows: number
  /** 打包后的 24-bit RGB 采样点 (R << 16 | G << 8 | B) */
  rgb: Uint32Array
}

const SAMPLE_MAX_COLS = 48
const SAMPLE_MAX_ROWS = 16
const PIXEL_CHANNEL_THRESHOLD = 16
const PIXEL_STATIC_RATIO = 0.008

/** 提取选区 RGBA 的交错稀疏网格采样（约数百个像素点，避免均值被滚动文字抵消） */
export function sampleRegionPixels(rgba: Uint8Array, width: number, height: number): SparseSample {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { width: 0, height: 0, cols: 0, rows: 0, rgb: new Uint32Array(0) }
  }
  const cols = Math.min(SAMPLE_MAX_COLS, Math.max(6, width >> 3))
  const rows = Math.min(SAMPLE_MAX_ROWS, Math.max(4, height >> 3))
  const rgb = new Uint32Array(cols * rows)
  let idx = 0
  for (let r = 0; r < rows; r++) {
    const py = Math.min(height - 1, Math.floor(((r + 0.5) * height) / rows))
    const rowShift = r % 2 === 0 ? 0.3 : 0.78
    for (let c = 0; c < cols; c++) {
      const px = Math.min(width - 1, Math.floor(((c + rowShift) * width) / cols))
      const off = (py * width + px) * 4
      rgb[idx++] = ((rgba[off] << 16) | (rgba[off + 1] << 8) | rgba[off + 2]) >>> 0
    }
  }
  return { width, height, cols, rows, rgb }
}

/** 计算两帧稀疏采样的变化点占比（0..1） */
export function sampleDiffRatio(a: SparseSample | null, b: SparseSample): number {
  if (!a || a.width !== b.width || a.height !== b.height || a.rgb.length !== b.rgb.length || b.rgb.length === 0) {
    return 1
  }
  const len = b.rgb.length
  let diff = 0
  for (let i = 0; i < len; i++) {
    const va = a.rgb[i]
    const vb = b.rgb[i]
    if (va === vb) continue
    const dr = Math.abs(((va >>> 16) & 0xff) - ((vb >>> 16) & 0xff))
    const dg = Math.abs(((va >>> 8) & 0xff) - ((vb >>> 8) & 0xff))
    const db = Math.abs((va & 0xff) - (vb & 0xff))
    if (dr > PIXEL_CHANNEL_THRESHOLD || dg > PIXEL_CHANNEL_THRESHOLD || db > PIXEL_CHANNEL_THRESHOLD) {
      diff++
    }
  }
  return diff / len
}

/**
 * 已知文字框的水平高对比笔画边缘指纹：
 * 视频字幕通常带描边或高对比文字，当背景画面流动但原字幕仍停留原地时，框内 32 桶水平边缘分布高度稳定。
 */
export interface BoxEdgeSignature {
  boxes: { x: number; y: number; w: number; h: number }[]
  /** 每个框 3 条扫描线（25% / 50% / 75% 高度）各自的 32-bit 强边缘掩码 */
  masks: Uint32Array
}

const EDGE_GRAD_THRESHOLD = 42

function computeLineEdgeMask(rgba: Uint8Array, imgW: number, imgH: number, x0: number, w: number, y: number): number {
  const sy = Math.max(0, Math.min(imgH - 1, Math.round(y)))
  const sx0 = Math.max(0, Math.min(imgW - 3, Math.round(x0)))
  const sx1 = Math.max(sx0 + 2, Math.min(imgW - 2, Math.round(x0 + w)))
  const span = sx1 - sx0
  if (span < 4) return 0
  let mask = 0
  for (let bin = 0; bin < 32; bin++) {
    const bx0 = sx0 + Math.floor((bin * span) / 32)
    const bx1 = Math.max(bx0 + 1, sx0 + Math.floor(((bin + 1) * span) / 32))
    let hit = false
    for (let x = bx0; x < bx1 && x + 2 < imgW; x += 2) {
      const p0 = (sy * imgW + x) * 4
      const p1 = p0 + 8
      const l0 = (rgba[p0] * 77 + rgba[p0 + 1] * 150 + rgba[p0 + 2] * 29) >> 8
      const l1 = (rgba[p1] * 77 + rgba[p1 + 1] * 150 + rgba[p1 + 2] * 29) >> 8
      if (Math.abs(l1 - l0) >= EDGE_GRAD_THRESHOLD) {
        hit = true
        break
      }
    }
    if (hit) mask = (mask | (1 << bin)) >>> 0
  }
  return mask >>> 0
}

export function buildEdgeSignature(rgba: Uint8Array, width: number, height: number, lines: OcrLine[]): BoxEdgeSignature | null {
  if (!lines.length || width < 8 || height < 8 || rgba.length < width * height * 4) return null
  const valid = lines.filter((l) => l.box.w >= 8 && l.box.h >= 6)
  if (!valid.length) return null
  const boxes = valid.map((l) => ({ x: l.box.x, y: l.box.y, w: l.box.w, h: l.box.h }))
  const masks = new Uint32Array(boxes.length * 3)
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]
    masks[i * 3] = computeLineEdgeMask(rgba, width, height, b.x, b.w, b.y + b.h * 0.28)
    masks[i * 3 + 1] = computeLineEdgeMask(rgba, width, height, b.x, b.w, b.y + b.h * 0.5)
    masks[i * 3 + 2] = computeLineEdgeMask(rgba, width, height, b.x, b.w, b.y + b.h * 0.72)
  }
  return { boxes, masks }
}

function popcount32(x: number): number {
  let v = x >>> 0
  v = v - ((v >>> 1) & 0x55555555)
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

/** 比较新帧在旧文字框位置上的笔画边缘保持度（0..1） */
export function matchEdgeSignature(rgba: Uint8Array, width: number, height: number, sig: BoxEdgeSignature | null): number {
  if (!sig || !sig.boxes.length || width < 8 || height < 8 || rgba.length < width * height * 4) return 0
  let interBits = 0
  let unionBits = 0
  for (let i = 0; i < sig.boxes.length; i++) {
    const b = sig.boxes[i]
    if (b.x + b.w > width + 2 || b.y + b.h > height + 2) return 0
    const m0 = computeLineEdgeMask(rgba, width, height, b.x, b.w, b.y + b.h * 0.28)
    const m1 = computeLineEdgeMask(rgba, width, height, b.x, b.w, b.y + b.h * 0.5)
    const m2 = computeLineEdgeMask(rgba, width, height, b.x, b.w, b.y + b.h * 0.72)
    const s0 = sig.masks[i * 3]
    const s1 = sig.masks[i * 3 + 1]
    const s2 = sig.masks[i * 3 + 2]
    interBits += popcount32(m0 & s0) + popcount32(m1 & s1) + popcount32(m2 & s2)
    unionBits += popcount32(m0 | s0) + popcount32(m1 | s1) + popcount32(m2 | s2)
  }
  return unionBits < 6 ? 0 : interBits / unionBits
}

/** 归一化比较文本：消除 OCR 在运动视频背景下常见的全半角标点、空格与中点微抖动 */
export function normalizeSubtitleText(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[·・•∙]/g, '·')
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[—–―ー]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 用于编辑距离去重的核心骨架串（弱化句末单个标点抖动对整句重译的误触发） */
function skeletonText(norm: string): string {
  const stripped = norm.replace(/^[.,!?;:，。！？；：、"'~～·\-\s]+|[.,!?;:，。！？；：、"'~～·\-\s]+$/g, '').toLowerCase()
  return stripped || norm.toLowerCase()
}

/** 一维滚动数组计算字符级 Levenshtein 编辑距离 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  const sa = [...a]
  const sb = [...b]
  const m = sa.length
  const n = sb.length
  if (m === 0) return n
  if (n === 0) return m
  const dp = new Int32Array(n + 1)
  for (let j = 0; j <= n; j++) dp[j] = j
  for (let i = 1; i <= m; i++) {
    let prevDiag = dp[0]
    dp[0] = i
    const ca = sa[i - 1]
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]
      const cost = ca === sb[j - 1] ? 0 : 1
      let best = dp[j] + 1
      if (dp[j - 1] + 1 < best) best = dp[j - 1] + 1
      if (prevDiag + cost < best) best = prevDiag + cost
      dp[j] = best
      prevDiag = temp
    }
  }
  return dp[n]
}

/** 归一化文本相似度（0..1） */
export function subtitleSimilarity(a: string, b: string): number {
  const na = skeletonText(normalizeSubtitleText(a))
  const nb = skeletonText(normalizeSubtitleText(b))
  if (!na && !nb) return 1
  if (!na || !nb) return 0
  if (na === nb) return 1
  const lenA = [...na].length
  const lenB = [...nb].length
  const maxLen = Math.max(lenA, lenB)
  if (Math.abs(lenA - lenB) / maxLen > 0.45) {
    return 1 - Math.abs(lenA - lenB) / maxLen - 0.1
  }
  return Math.max(0, 1 - editDistance(na, nb) / maxLen)
}

/**
 * 判断 next 是否为 prev 的「打字机 / 流式逐词追加」前缀生长：
 * 容忍 prev 末尾 1~2 个字符在半透明渐显过程中的 OCR 修正（例如 "勇者よ、" -> "勇者よ、目を覚ませ"）。
 */
export function isTypewriterGrowth(prevRaw: string, nextRaw: string): boolean {
  const prev = skeletonText(normalizeSubtitleText(prevRaw))
  const next = skeletonText(normalizeSubtitleText(nextRaw))
  if (!prev || !next) return false
  const pChars = [...prev]
  const nChars = [...next]
  if (nChars.length <= pChars.length) return false
  if (pChars.length <= 2) {
    return next.startsWith(prev)
  }
  // 截掉上一帧最后 1 个可能半显的字符后比较前缀相似度
  const prefixCheckLen = Math.max(2, pChars.length - 1)
  const prevPrefix = pChars.slice(0, prefixCheckLen).join('')
  const nextPrefix = nChars.slice(0, prefixCheckLen).join('')
  if (prevPrefix === nextPrefix) return true
  const maxDiff = Math.max(1, Math.floor(prefixCheckLen * 0.14))
  return editDistance(prevPrefix, nextPrefix) <= maxDiff
}

/** 过滤视频背景里的低置信度微小杂字框（如路牌残影、角落模糊台标），保留真实字幕与对话框文本 */
export function filterSubtitleOcrLines(lines: OcrLine[]): OcrLine[] {
  const nonEmpty = lines.filter((l) => l.text.trim().length > 0 && l.score >= 0.46)
  if (nonEmpty.length <= 1) return nonEmpty
  const confident = nonEmpty.filter((l) => l.score >= 0.72)
  if (!confident.length) return nonEmpty
  const heights = confident.map((l) => (l.vertical ? l.box.w : l.box.h)).sort((a, b) => a - b)
  const mainH = heights[Math.floor(heights.length * 0.65)] || heights[0] || 16
  return nonEmpty.filter((l) => {
    const h = l.vertical ? l.box.w : l.box.h
    // 字高不足主字幕 42% 且置信度偏低的碎框视作背景噪声剔除
    if (h < mainH * 0.42 && l.score < 0.66) return false
    return true
  })
}

/**
 * 会话级整块译文记忆（LRU，容量 256）：
 * 铁律：只在完整 OCR 行经 groupOcrLines 聚合成完整 GroupedBlock 之后，按整块文本查询/写入，绝不删减原始 OcrLine！
 */
export class SessionBlockMemory {
  private map = new Map<string, string>()

  constructor(private readonly capacity = 256) {}

  private keyOf(targetLang: string, source: string): string {
    return `${targetLang}|${normalizeSubtitleText(source)}`
  }

  get(targetLang: string, source: string): string | undefined {
    const cleanSrc = normalizeSubtitleText(source)
    if (!cleanSrc) return undefined
    const k = `${targetLang}|${cleanSrc}`
    const hit = this.map.get(k)
    if (hit !== undefined) {
      this.map.delete(k)
      this.map.set(k, hit)
      return hit
    }
    if ([...cleanSrc].length >= 10) {
      const prefix = `${targetLang}|`
      let bestKey = ''
      let bestVal: string | undefined
      let bestSim = 0.92
      for (const [mk, mv] of this.map) {
        if (!mk.startsWith(prefix)) continue
        const sim = subtitleSimilarity(mk.slice(prefix.length), cleanSrc)
        if (sim >= bestSim) {
          bestSim = sim
          bestKey = mk
          bestVal = mv
        }
      }
      if (bestVal !== undefined) {
        this.map.delete(bestKey)
        this.map.set(bestKey, bestVal)
        return bestVal
      }
    }
    return undefined
  }

  set(targetLang: string, source: string, translation: string): void {
    const cleanSrc = normalizeSubtitleText(source)
    const cleanDst = translation.trim()
    if (!cleanSrc || !cleanDst) return
    const k = `${targetLang}|${cleanSrc}`
    this.map.delete(k)
    this.map.set(k, cleanDst)
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }

  clear(): void {
    this.map.clear()
  }
}

export type FrameGateDecision =
  | { action: 'skip-static' }
  | { action: 'skip-bg-motion' }
  | { action: 'run-ocr' }

export interface PreparedBlockItem {
  index: number
  group: GroupedBlock
  cachedTranslation?: string
}

export type OcrStabilizeDecision =
  /** 当前帧与已上屏字幕属同一句（或微小抖动），保持现译文不动；若坐标微移则可选刷新框位置 */
  | { action: 'unchanged'; lines: OcrLine[] }
  /** 打字机正在逐字吐字中，等待短暂停稳窗口后再翻 */
  | { action: 'debounce-typing'; waitMs: number }
  /** 切句空档保持旧字幕防闪烁 */
  | { action: 'hold-blank'; remainMs: number }
  /** 确认字幕已消失，清空屏幕译文 */
  | { action: 'clear' }
  /** 确认出现稳定新字幕（或滚动新增行），立即送译（或全命中整块记忆 0ms 上屏） */
  | {
      action: 'commit'
      lines: OcrLine[]
      items: PreparedBlockItem[]
      pendingIndices: number[]
      combinedSource: string
      allCached: boolean
    }

export interface StabilizerOptions {
  /** 标准打字机停稳窗口（默认 220ms） */
  typingSettleMs?: number
  /** 慢速打字机停稳窗口（默认 450ms） */
  slowTypingSettleMs?: number
  /** 持续吐字最长挂起上限（默认 950ms），超过后先出一次阶段译文 */
  maxTypingHoldMs?: number
  /** 空帧保持时长（默认 400ms） */
  blankHoldMs?: number
  /** 视频背景运动而原文字边缘稳定时的保底 OCR 复核周期（默认 650ms） */
  edgeRecheckMs?: number
  /** 同一句 OCR 抖动容忍相似度阈值（默认 0.86） */
  sameSimilarity?: number
}

export class LiveSubtitleStabilizer {
  private lastSample: SparseSample | null = null
  private lastEdgeSig: BoxEdgeSignature | null = null
  private lastOcrAt = 0

  /** 上一次已确认上屏/送译的合并原文 */
  private committedText = ''
  private committedBlockTexts: string[] = []
  private hasActiveDisplay = false

  /** 打字机前缀生长跟踪 */
  private pendingCandidate = ''
  private candidateChangedAt = 0
  private growthStartedAt = 0

  /** 无字空帧开始时刻 */
  private blankSince = 0

  /** 最近 3 句已完成字幕上下文，供下一句指代消解 */
  private historyRing: SubtitleContextEntry[] = []
  readonly memory = new SessionBlockMemory(256)

  private readonly opts: Required<StabilizerOptions>
  slowTyping = false

  constructor(opts: StabilizerOptions = {}) {
    this.opts = {
      typingSettleMs: opts.typingSettleMs ?? 280,
      slowTypingSettleMs: opts.slowTypingSettleMs ?? 480,
      maxTypingHoldMs: opts.maxTypingHoldMs ?? 1150,
      blankHoldMs: opts.blankHoldMs ?? 400,
      edgeRecheckMs: opts.edgeRecheckMs ?? 650,
      sameSimilarity: opts.sameSimilarity ?? 0.86
    }
  }

  /** 选区移动、切换语言或解锁重定位后重置帧态（保留会话整块记忆与上下文） */
  resetFrameState(clearCommitted = false): void {
    this.lastSample = null
    this.lastEdgeSig = null
    this.lastOcrAt = 0
    this.pendingCandidate = ''
    this.candidateChangedAt = 0
    this.growthStartedAt = 0
    this.blankSince = 0
    if (clearCommitted) {
      this.committedText = ''
      this.committedBlockTexts = []
      this.hasActiveDisplay = false
    }
  }

  /** 用截图首帧已有的识别与译文预热稳定器，避免刚切入实时模式就对同一画面重复请求一次大模型 */
  seedInitial(targetLang: string, lines: OcrLine[], blocks: TranslatedBlock[], rgba?: Uint8Array, width = 0, height = 0, now = Date.now()): void {
    const cleanLines = filterSubtitleOcrLines(lines)
    if (rgba && width > 0 && height > 0) {
      this.lastSample = sampleRegionPixels(rgba, width, height)
      this.lastEdgeSig = buildEdgeSignature(rgba, width, height, cleanLines)
    }
    this.lastOcrAt = now
    const translatable = blocks.filter((b) => !b.keep && b.source.trim())
    for (const b of translatable) {
      this.memory.set(targetLang, b.source, b.translation)
    }
    const combined = translatable.map((b) => normalizeSubtitleText(b.source)).join('\n')
    if (combined) {
      this.committedText = combined
      this.committedBlockTexts = translatable.map((b) => normalizeSubtitleText(b.source))
      this.hasActiveDisplay = true
      const combinedDst = translatable.map((b) => b.translation.trim()).join('\n')
      this.pushHistory(combined, combinedDst)
    }
  }

  /** Stage 1 + Stage 2：决定当次采集到的局部 RGBA 帧是否需要送入 OCR 工作线程 */
  evaluateFrame(rgba: Uint8Array, width: number, height: number, now = Date.now()): FrameGateDecision {
    const sample = sampleRegionPixels(rgba, width, height)
    // 若当前正在等待打字机停稳或空帧确认，即使画面刚停下也必须放行一次 OCR 以完成确认！
    const awaitingConfirm = this.pendingCandidate.length > 0 || this.blankSince > 0
    const diff = sampleDiffRatio(this.lastSample, sample)
    this.lastSample = sample

    if (diff < PIXEL_STATIC_RATIO && !awaitingConfirm) {
      return { action: 'skip-static' }
    }

    if (!awaitingConfirm && this.lastEdgeSig && now - this.lastOcrAt < this.opts.edgeRecheckMs) {
      const edgeKeep = matchEdgeSignature(rgba, width, height, this.lastEdgeSig)
      if (edgeKeep >= 0.86) {
        return { action: 'skip-bg-motion' }
      }
    }

    this.lastOcrAt = now
    return { action: 'run-ocr' }
  }

  /** Stage 3：分析 OCR 行列表，输出防抖、去重与整块缓存命中决策 */
  evaluateOcr(
    rawLines: OcrLine[],
    targetLang: string,
    frame?: { rgba: Uint8Array; width: number; height: number },
    now = Date.now()
  ): OcrStabilizeDecision {
    const lines = filterSubtitleOcrLines(rawLines)
    // 始终对完整 OCR 行集做几何聚合成段，绝不预删任何行
    const grouped = groupOcrLines(lines)
    const activeGroups = grouped.filter((g) => !g.keep && g.source.trim().length > 0)

    if (!activeGroups.length) {
      this.pendingCandidate = ''
      this.growthStartedAt = 0
      this.lastEdgeSig = null
      if (!this.hasActiveDisplay) {
        this.blankSince = 0
        return { action: 'unchanged', lines: [] }
      }
      if (this.blankSince === 0) {
        this.blankSince = now
      }
      const elapsed = now - this.blankSince
      if (elapsed < this.opts.blankHoldMs) {
        return { action: 'hold-blank', remainMs: this.opts.blankHoldMs - elapsed }
      }
      this.blankSince = 0
      this.committedText = ''
      this.committedBlockTexts = []
      this.hasActiveDisplay = false
      return { action: 'clear' }
    }

    // 检测到有效文字，清除空帧倒计时并更新文字框边缘指纹
    this.blankSince = 0
    if (frame) {
      this.lastEdgeSig = buildEdgeSignature(frame.rgba, frame.width, frame.height, lines)
    }

    const normBlocks = activeGroups.map((g) => normalizeSubtitleText(g.source))
    const combinedNorm = normBlocks.join('\n')

    // 1. 与当前已显示句子比较编辑距离，过滤视频背景干扰导致的单字/标点微抖动
    if (this.committedText && this.isSameAsCommitted(combinedNorm, normBlocks)) {
      this.pendingCandidate = ''
      this.growthStartedAt = 0
      return { action: 'unchanged', lines }
    }

    const settleWindow = this.slowTyping ? this.opts.slowTypingSettleMs : this.opts.typingSettleMs
    const maxHold = this.slowTyping ? Math.max(1350, this.opts.maxTypingHoldMs) : this.opts.maxTypingHoldMs

    // 2. 打字机 / 流式逐词前缀生长检测
    if (this.pendingCandidate) {
      if (isTypewriterGrowth(this.pendingCandidate, combinedNorm)) {
        // 仍在继续往后蹦字：刷新候选文本与最近变动时间
        this.pendingCandidate = combinedNorm
        this.candidateChangedAt = now
        if (now - this.growthStartedAt < maxHold) {
          return { action: 'debounce-typing', waitMs: settleWindow }
        }
        // 已连续吐字超过 maxHold 上限：先放行输出一次阶段性翻译，重置起点
      } else if (subtitleSimilarity(this.pendingCandidate, combinedNorm) >= this.opts.sameSimilarity) {
        // 候选文本已停止增长：检查是否满足停稳窗口
        const quietMs = now - this.candidateChangedAt
        if (quietMs < settleWindow) {
          return { action: 'debounce-typing', waitMs: settleWindow - quietMs }
        }
        // 已停稳！放行进入 commit
      }
      // 否则：突然切换成了完全不同的另一句（并非前缀关系），无需再等，立即切句 commit！
    } else if (this.committedText && isTypewriterGrowth(this.committedText, combinedNorm)) {
      // 从上一句已上屏文本尾部继续往后长字（典型如直播滚动追加或阶段分段后的后半句）
      this.pendingCandidate = combinedNorm
      this.candidateChangedAt = now
      this.growthStartedAt = now
      return { action: 'debounce-typing', waitMs: settleWindow }
    } else if (!this.committedText && this.looksLikeIncompleteTypewriterStart(combinedNorm)) {
      // 空白对话框刚蹦出头 1~2 个字且无句末标点时，轻等一拍看是否是打字机开头
      this.pendingCandidate = combinedNorm
      this.candidateChangedAt = now
      this.growthStartedAt = now
      return { action: 'debounce-typing', waitMs: Math.min(160, settleWindow) }
    }

    // 3. 确认提交！清空打字机挂起态，装配整块记忆命中表
    this.pendingCandidate = ''
    this.candidateChangedAt = 0
    this.growthStartedAt = 0
    this.committedText = combinedNorm
    this.committedBlockTexts = normBlocks
    this.hasActiveDisplay = true

    const items: PreparedBlockItem[] = grouped.map((group, index) => {
      if (group.keep) {
        return { index, group, cachedTranslation: group.source }
      }
      const hit = this.memory.get(targetLang, group.source)
      return { index, group, cachedTranslation: hit }
    })

    const pendingIndices = items.filter((it) => !it.group.keep && it.cachedTranslation === undefined).map((it) => it.index)

    return {
      action: 'commit',
      lines,
      items,
      pendingIndices,
      combinedSource: activeGroups.map((g) => g.source).join('\n'),
      allCached: pendingIndices.length === 0
    }
  }

  /** 记录单块翻译定稿结果到会话记忆 */
  recordBlockTranslation(targetLang: string, source: string, translation: string): void {
    this.memory.set(targetLang, source, translation)
  }

  /** 记录整轮字幕用于后续 2~3 句上下文指代参考 */
  pushHistory(source: string, translation: string): void {
    const s = normalizeSubtitleText(source)
    const t = translation.trim()
    if (!s || !t) return
    const last = this.historyRing[this.historyRing.length - 1]
    if (last && subtitleSimilarity(last.source, s) >= 0.85) {
      this.historyRing[this.historyRing.length - 1] = { source: s, translation: t }
      return
    }
    this.historyRing.push({ source: s, translation: t })
    if (this.historyRing.length > 3) this.historyRing.shift()
  }

  recentHistory(limit = 2): SubtitleContextEntry[] {
    return this.historyRing.slice(-limit)
  }

  private isSameAsCommitted(combinedNorm: string, normBlocks: string[]): boolean {
    const chars = [...skeletonText(combinedNorm)]
    // 极短词（<= 5 字，如 "Yes" / "はい" / "Run!"）要求精确匹配，避免把两个短词误判为抖动
    if (chars.length <= 5) {
      return skeletonText(combinedNorm) === skeletonText(this.committedText)
    }
    // 若行数发生明显新增（例如聊天底部新刷出一行短消息），即使总长占比小也必须识别为新内容
    if (normBlocks.length > this.committedBlockTexts.length) {
      const lastNew = normBlocks[normBlocks.length - 1]
      const existed = this.committedBlockTexts.some((old) => subtitleSimilarity(old, lastNew) >= this.opts.sameSimilarity)
      if (!existed) return false
    }
    return subtitleSimilarity(this.committedText, combinedNorm) >= this.opts.sameSimilarity
  }

  private looksLikeIncompleteTypewriterStart(norm: string): boolean {
    const trimmed = norm.trim()
    const len = [...trimmed].length
    if (len === 0 || len > 2) return false
    // 带句末终止标点的完整单字感叹（如 "えっ！"、"No."、"好！"）属于完整短句，立即翻译不等
    if (/[.!?。！？…~～]$/.test(trimmed)) return false
    return true
  }
}
