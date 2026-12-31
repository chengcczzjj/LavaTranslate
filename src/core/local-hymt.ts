// 本地离线翻译引擎（腾讯混元 Hy-MT3-1.8B）：
// - 无视觉编码器、无默认 system_prompt，采用本地几何聚合成段 + 官方单轮提示词协议；
// - 多段文本采用 ⟦序号⟧ 批量流式输出，缺漏段自动单段兜底，100% 保证不丢行、不串段；
// - 回复助手 / 快速输入拆为两次确定性单轮翻译（正向流式 + ⟲ + 回译流式）。
import {
  LANGUAGES,
  type Language,
  type OcrLine,
  type SubtitleStreamEvent,
  type SubtitleTranslateRequest,
  type TranslatedBlock,
  type TranslateEvent
} from '../shared/types'
import { pfetch } from './platform'
import { TranslateError, type Engine, type ReplyRequest, type TranslateRequest, type TranslateResult } from './translator'

export interface LocalEndpoint {
  baseURL: string
  apiKey: string
}

export interface DetectedLang {
  code: string
  name: string
}

export interface LocalHyMtOptions {
  /** 直连本地回环 HTTP 客户端（绕过系统代理与 Chromium 流缓冲，实现零延迟逐 token 推送） */
  rpcFetch?: typeof fetch
  detectLang?: (text: string) => Promise<DetectedLang | null> | DetectedLang | null
  toTraditional?: (text: string) => string
  warm?: () => void
  onActivity?: () => void
  onDispose?: () => void
}

export interface GroupedBlock {
  lineIds: number[]
  source: string
  keep: boolean
  role: NonNullable<TranslatedBlock['role']>
}

const ZH_LANG_NAMES: Record<string, string> = {
  'zh-Hans': '中文',
  'zh-Hant': '繁体中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语',
  ru: '俄语',
  pt: '葡萄牙语',
  it: '意大利语',
  vi: '越南语',
  th: '泰语',
  ar: '阿拉伯语'
}

const EN_LANG_NAMES: Record<string, string> = {
  'zh-Hans': 'Simplified Chinese',
  'zh-Hant': 'Traditional Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  ru: 'Russian',
  pt: 'Portuguese',
  it: 'Italian',
  vi: 'Vietnamese',
  th: 'Thai',
  ar: 'Arabic'
}

function baseCode(code: string): string {
  const c = code.toLowerCase()
  if (c.startsWith('zh')) return /(tw|hk|mo|hant)/.test(c) ? 'zh-hant' : 'zh-hans'
  return c.split(/[-_]/)[0]
}

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const HAS_TRANSLATABLE_LETTER = /[\p{L}]/u
const URL_OR_EMAIL_OR_PATH =
  /^(?:https?:\/\/\S+|www\.\S+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|@[A-Za-z0-9._-]+|[A-Za-z]:\\[^\s]+|\/(?:usr|etc|var|opt|home|Users|Applications)\/[^\s]+)$/i
const CODE_OR_VERSION =
  /^(?:[vV]?\d+(?:\.\d+){1,4}(?:-[0-9A-Za-z.-]+)?|0[xX][0-9a-fA-F]+|#[0-9a-fA-F]{3,8}|(?=[A-Z0-9_/]*[\d_])[A-Z0-9_]{2,}(?:\/[A-Z0-9_]+)+)$/

/** 判断单行是否无需送入大模型（纯数字、金额、时间戳、URL、邮箱、@账号、纯符号等） */
export function shouldKeepText(raw: string): boolean {
  const t = raw.trim()
  if (!t) return true
  if (!HAS_TRANSLATABLE_LETTER.test(t)) return true
  if (URL_OR_EMAIL_OR_PATH.test(t) || CODE_OR_VERSION.test(t)) return true
  return false
}

/** 按文字脚本在合并多行时决定连接符（中日文直接拼接，拉丁词尾软连字符还原，其余加空格） */
function joinLineTexts(texts: string[]): string {
  let out = ''
  for (const raw of texts) {
    const cur = raw.trim()
    if (!cur) continue
    if (!out) {
      out = cur
      continue
    }
    if (/[-\u2010]\s*$/.test(out) && /^[a-z]/.test(cur)) {
      out = out.replace(/[-\u2010]\s*$/, '') + cur
      continue
    }
    const prevLast = out[out.length - 1]
    const nextFirst = cur[0]
    if (CJK_CHAR.test(prevLast) || CJK_CHAR.test(nextFirst)) {
      out += cur
    } else {
      out += ' ' + cur
    }
  }
  return out
}

function canMergeHorizontal(a: OcrLine, b: OcrLine): boolean {
  if (a.vertical || b.vertical) return false
  if (shouldKeepText(a.text) || shouldKeepText(b.text)) return false
  const hMin = Math.min(a.box.h, b.box.h)
  const hMax = Math.max(a.box.h, b.box.h)
  if (hMin <= 0 || hMax / hMin > 1.38) return false
  const avgH = (a.box.h + b.box.h) / 2
  const aBottom = a.box.y + a.box.h
  const gapY = b.box.y - aBottom
  // 同一水平行上的左右分列按钮 / 表格单元格不合并
  if (gapY < -avgH * 0.35 || gapY > avgH * 0.9) return false
  const overlapLeft = Math.max(a.box.x, b.box.x)
  const overlapRight = Math.min(a.box.x + a.box.w, b.box.x + b.box.w)
  if (overlapRight - overlapLeft < Math.min(a.box.w, b.box.w) * 0.2 && Math.abs(a.box.x - b.box.x) > avgH * 2.4) {
    return false
  }
  const leftDiff = Math.abs(a.box.x - b.box.x)
  const centerDiff = Math.abs(a.box.x + a.box.w / 2 - (b.box.x + b.box.w / 2))
  // 左对齐（含首行缩进 2 字以内）或居中对齐
  const aligned = leftDiff <= avgH * 2.6 || centerDiff <= Math.max(a.box.w, b.box.w) * 0.22
  if (!aligned) return false
  // 上一行明显提前结束（句末独立短标题或列表项）且下一行明显更宽时，避免把标题并进正文
  const aTrim = a.text.trim()
  const aUnits = [...aTrim].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e7f ? 1 : 0.5), 0)
  if (a.box.w < b.box.w * 0.52 && !/[,;:\u3001\uff0c—-]$/.test(aTrim) && aUnits <= 16) {
    return false
  }
  return true
}

function canMergeVertical(a: OcrLine, b: OcrLine): boolean {
  if (!a.vertical || !b.vertical) return false
  if (shouldKeepText(a.text) || shouldKeepText(b.text)) return false
  const wMin = Math.min(a.box.w, b.box.w)
  const wMax = Math.max(a.box.w, b.box.w)
  if (wMin <= 0 || wMax / wMin > 1.45) return false
  const avgW = (a.box.w + b.box.w) / 2
  // 竖排阅读顺序从右向左或紧邻列
  const gapX = a.box.x >= b.box.x ? a.box.x - (b.box.x + b.box.w) : b.box.x - (a.box.x + a.box.w)
  if (gapX < -avgW * 0.35 || gapX > avgW * 1.15) return false
  const topDiff = Math.abs(a.box.y - b.box.y)
  const overlapY = Math.min(a.box.y + a.box.h, b.box.y + b.box.h) - Math.max(a.box.y, b.box.y)
  return overlapY > Math.min(a.box.h, b.box.h) * 0.35 && topDiff <= avgW * 2.5
}

function canMergeInlineSplit(a: OcrLine, b: OcrLine): boolean {
  if (a.vertical || b.vertical) return false
  if (shouldKeepText(a.text) || shouldKeepText(b.text)) return false
  const hMin = Math.min(a.box.h, b.box.h)
  const hMax = Math.max(a.box.h, b.box.h)
  if (hMin <= 0 || hMax / hMin > 1.32) return false
  const avgH = (a.box.h + b.box.h) / 2
  const overlapY = Math.min(a.box.y + a.box.h, b.box.y + b.box.h) - Math.max(a.box.y, b.box.y)
  if (overlapY < hMin * 0.65) return false
  const gapX = b.box.x - (a.box.x + a.box.w)
  if (gapX < -avgH * 0.25 || gapX > avgH * 0.95) return false
  const aTrim = a.text.trim()
  if (/[.!?。！？]$/.test(aTrim)) return false
  return a.box.w >= avgH * 4 || aTrim.includes(' ')
}

/** 将本地 OCR 行按版面几何聚合成语义块，无需视觉大模型即可保持自然整句翻译与原位排版 */
export function groupOcrLines(lines: OcrLine[]): GroupedBlock[] {
  const valid = lines.filter((l) => l.text.trim().length > 0)
  if (!valid.length) return []
  const heights = valid.map((l) => (l.vertical ? l.box.w : l.box.h)).sort((a, b) => a - b)
  const medianH = heights[Math.floor(heights.length / 2)] || 16

  const groups: OcrLine[][] = []
  for (const line of valid) {
    const prevGroup = groups[groups.length - 1]
    const prevLine = prevGroup?.[prevGroup.length - 1]
    if (
      prevGroup &&
      prevLine &&
      prevGroup.length < 10 &&
      (canMergeInlineSplit(prevLine, line) || canMergeHorizontal(prevLine, line) || canMergeVertical(prevLine, line))
    ) {
      prevGroup.push(line)
    } else {
      groups.push([line])
    }
  }

  return groups.map((g): GroupedBlock => {
    const source = joinLineTexts(g.map((l) => l.text))
    const keep = g.every((l) => shouldKeepText(l.text)) || shouldKeepText(source)
    const maxLineH = Math.max(...g.map((l) => (l.vertical ? l.box.w : l.box.h)))
    let role: NonNullable<TranslatedBlock['role']> = 'paragraph'
    if (keep && CODE_OR_VERSION.test(source.trim())) role = 'code'
    else if (g.length === 1 && maxLineH >= medianH * 1.45 && valid.length > 1) role = 'title'
    else if (g.length === 1 && source.length <= 22) role = 'ui'
    return {
      lineIds: g.map((l) => l.id),
      source,
      keep,
      role
    }
  })
}

/** 轻量脚本回退语种检测（主进程注入 eld 时优先走 eld） */
export function heuristicDetectLang(text: string): DetectedLang | null {
  const s = text.trim()
  if (!s) return null
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s)) return { code: 'ja', name: '日语' }
  if (/[\p{Script=Hangul}]/u.test(s)) return { code: 'ko', name: '韩语' }
  if (/[\p{Script=Thai}]/u.test(s)) return { code: 'th', name: '泰语' }
  if (/[\p{Script=Arabic}]/u.test(s)) return { code: 'ar', name: '阿拉伯语' }
  if (/[\p{Script=Cyrillic}]/u.test(s)) return { code: 'ru', name: '俄语' }
  const han = (s.match(/[\p{Script=Han}]/gu) ?? []).length
  const latin = (s.match(/[A-Za-z]/g) ?? []).length
  if (han > 0 && han >= latin * 0.4) return { code: 'zh-Hans', name: '简体中文' }
  if (latin >= 2) return { code: 'en', name: '英语' }
  return null
}

function inferIsChat(lines: OcrLine[], blocks: GroupedBlock[]): boolean {
  if (!blocks.length || blocks.length > 18) return false
  const avgLen = blocks.reduce((sum, b) => sum + b.source.length, 0) / blocks.length
  if (avgLen > 140) return false
  // 典型聊天界面常见时间戳（12:34）或短句气泡交替
  const hasTimestamp = lines.some((l) => /\b\d{1,2}:\d{2}\b/.test(l.text))
  const hasConversationalPunct = blocks.some((b) => /[?？!！~～]$/.test(b.source.trim()))
  return hasTimestamp || (blocks.length >= 2 && avgLen <= 70 && hasConversationalPunct)
}

function involvesChinese(srcCode: string | null | undefined, targetCode: string): boolean {
  const tb = baseCode(targetCode)
  if (tb === 'zh-hans' || tb === 'zh-hant') return true
  if (!srcCode) return true
  const sb = baseCode(srcCode)
  return sb === 'zh-hans' || sb === 'zh-hant'
}

function zhTargetLabel(target: Language): string {
  return ZH_LANG_NAMES[target.code] ?? target.name ?? target.native
}

function enTargetLabel(target: Language): string {
  return EN_LANG_NAMES[target.code] ?? target.native ?? target.code
}

/** 构造 Hy-MT3 官方推荐的单轮翻译指令（不传 system prompt） */
export function buildSinglePrompt(
  source: string,
  target: Language,
  opts: { srcCode?: string | null; styleHint?: string; keepProperNouns?: boolean; context?: string; tone?: 'auto' | 'formal' | 'casual' } = {}
): string {
  const useZh = involvesChinese(opts.srcCode, target.code)
  const notes: string[] = []
  if (opts.keepProperNouns === true) {
    notes.push(
      useZh
        ? '翻译文中所有非目标语言；人名、品牌、软件、网站、公司和游戏等专有名词保留原文，普通物体名和界面词正常翻译'
        : 'Translate all non-target languages; keep proper names of people, brands, companies, apps, websites, and games untranslated, while translating ordinary object names and UI labels.'
    )
  } else if (opts.keepProperNouns === false) {
    notes.push(
      useZh
        ? '若包含多种外语（如日英混排）、英文人名、作品/品牌名或 #标签，请全部译为目标语言，不要略过英文部分'
        : 'Translate every non-target language in the text (including English names, titles, brands, both halves of bilingual names, and #hashtags); do not leave English segments untranslated.'
    )
  }
  if (opts.styleHint?.trim()) notes.push(opts.styleHint.trim())
  if (opts.tone === 'formal') notes.push(useZh ? '语气正式、礼貌' : 'Use a polite and formal register.')
  else if (opts.tone === 'casual') notes.push(useZh ? '语气自然、口语化' : 'Use a natural, casual register.')

  if (useZh) {
    const prefixParts: string[] = []
    if (opts.context?.trim()) {
      prefixParts.push(`参考对话上下文（仅供把握称呼和语境，不要翻译上下文）：\n${opts.context.trim().slice(-800)}`)
    }
    if (notes.length) {
      prefixParts.push(`翻译要求：${notes.join('；')}`)
    }
    const head = prefixParts.length ? `${prefixParts.join('\n\n')}\n\n` : ''
    return `${head}将以下文本翻译为${zhTargetLabel(target)}，注意只需要输出翻译后的结果，不要额外解释：\n\n${source}`
  }

  const prefixParts: string[] = []
  if (opts.context?.trim()) {
    prefixParts.push(`Context for reference only (do not translate the context):\n${opts.context.trim().slice(-800)}`)
  }
  if (notes.length) {
    prefixParts.push(`Style notes: ${notes.join(' ')}`)
  }
  const head = prefixParts.length ? `${prefixParts.join('\n\n')}\n\n` : ''
  return `${head}Translate the following segment into ${enTargetLabel(target)}, without additional explanation.\n\n${source}`
}

/** 多段合并单轮翻译指令：保持每段 ⟦序号⟧ 前缀，支持边流式生成边逐段上屏 */
export function buildBatchPrompt(
  items: { index: number; source: string }[],
  target: Language,
  opts: { srcCode?: string | null; styleHint?: string; keepProperNouns?: boolean } = {}
): string {
  const body = items.map((it) => `⟦${it.index}⟧ ${it.source.replace(/\r?\n/g, ' ')}`).join('\n')
  const useZh = involvesChinese(opts.srcCode, target.code)
  const notes: string[] = []
  if (opts.keepProperNouns === true) {
    notes.push(
      useZh
        ? '翻译文中所有非目标语言；人名、品牌、软件、网站、公司和游戏等专有名词保留原文，普通物体名和界面词正常翻译'
        : 'translate all non-target languages; keep proper names of people, brands, companies, apps, websites, and games untranslated, while translating ordinary object names and UI labels'
    )
  } else if (opts.keepProperNouns === false) {
    notes.push(
      useZh
        ? '若包含多种外语（如日英混排）、英文人名、作品/品牌名或 #标签，请全部译为目标语言，不要略过英文部分'
        : 'translate every non-target language in each item (including English names, titles, brands, both halves of bilingual names, and #hashtags); do not leave English segments untranslated'
    )
  }
  if (opts.styleHint?.trim()) notes.push(opts.styleHint.trim())
  if (useZh) {
    const extra = notes.length ? `（要求：${notes.join('；')}）` : ''
    return `将以下每条带 ⟦序号⟧ 的文本分别翻译为${zhTargetLabel(target)}${extra}。严格保留每条开头的 ⟦序号⟧，按原顺序每行输出一条译文，不要合并条目，不要输出任何额外解释：\n\n${body}`
  }
  const extra = notes.length ? ` (${notes.join('; ')})` : ''
  return `Translate each numbered ⟦N⟧ item below into ${enTargetLabel(target)}${extra}. Keep every leading ⟦N⟧ tag unchanged on its own line in the exact same order, without merging items or adding explanations:\n\n${body}`
}

/** 清理小模型偶发输出的标签残留或冗余空白 */
export function cleanHyMtOutput(raw: string, source: string): string {
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
  out = out.replace(/^(?:翻译结果|译文|Translation)\s*[:：]\s*/i, '').trim()
  // 若原文不带外层引号但输出包了一整对引号，仅在首尾成对且内部无同种引号时剥离
  if (
    out.length >= 2 &&
    ((out.startsWith('“') && out.endsWith('”') && !source.startsWith('“') && !out.slice(1, -1).includes('”')) ||
      (out.startsWith('"') && out.endsWith('"') && !source.startsWith('"') && !out.slice(1, -1).includes('"')))
  ) {
    out = out.slice(1, -1).trim()
  }
  return out
}

/** 解析批量输出中的 ⟦序号⟧ 段落；completedOnly=true 时只提取后续已出现下一个 ⟦序号⟧ 的完整段 */
export function extractTaggedSegments(raw: string, completedOnly: boolean): Map<number, string> {
  const result = new Map<number, string>()
  const re = /⟦(\d+)⟧\s*/g
  const matches: { id: number; start: number; contentStart: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    matches.push({ id: Number(m[1]), start: m.index, contentStart: m.index + m[0].length })
  }
  if (!matches.length) return result
  const limit = completedOnly ? matches.length - 1 : matches.length
  for (let i = 0; i < limit; i++) {
    const cur = matches[i]
    const end = i + 1 < matches.length ? matches[i + 1].start : raw.length
    const text = raw.slice(cur.contentStart, end).trim()
    if (text && !result.has(cur.id)) result.set(cur.id, text)
  }
  return result
}

let localRunSeq = 0

export class LocalHyMtEngine implements Engine {
  readonly name = 'Hy-MT3-1.8B'

  constructor(
    private ensureEndpoint: (signal: AbortSignal) => Promise<LocalEndpoint>,
    private opts: LocalHyMtOptions = {}
  ) {}

  warm() {
    this.opts.warm?.()
  }

  dispose() {
    this.opts.onDispose?.()
  }

  private estimateMaxTokens(sourceChars: number): number {
    return Math.min(1280, Math.max(64, Math.ceil(sourceChars * 3.5) + 48))
  }

  private finalizeText(raw: string, source: string, targetCode: string): string {
    const cleaned = cleanHyMtOutput(raw, source)
    if (baseCode(targetCode) === 'zh-hant' && this.opts.toTraditional) {
      return this.opts.toTraditional(cleaned)
    }
    return cleaned
  }

  /** 调用本地 llama-server /v1/chat/completions（单轮 user 消息、直连回环流式 SSE、启用槽位前缀 KV 复用） */
  private async streamCompletion(
    prompt: string,
    maxTokens: number,
    signal: AbortSignal,
    onDelta: (delta: string) => void
  ): Promise<{ text: string; usage?: { input: number; output: number } }> {
    if (signal.aborted) throw new TranslateError('已取消', 'unknown', { id: 'err.cancelled' })
    const ep = await this.ensureEndpoint(signal)
    this.opts.onActivity?.()
    const doFetch = this.opts.rpcFetch ?? pfetch
    let res: Response
    try {
      res = await doFetch(`${ep.baseURL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ep.apiKey}`
        },
        body: JSON.stringify({
          model: 'Hy-MT3-1.8B',
          messages: [{ role: 'user', content: prompt }],
          stream: true,
          cache_prompt: true,
          stream_options: { include_usage: true },
          temperature: 0.15,
          top_p: 0.85,
          top_k: 20,
          repeat_penalty: 1.05,
          max_tokens: maxTokens
        }),
        signal
      })
    } catch (err) {
      if (signal.aborted) throw new TranslateError('已取消', 'unknown', { id: 'err.cancelled' })
      throw new TranslateError(err instanceof Error ? err.message : String(err), 'network')
    }
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`)
      throw new TranslateError(`本地推理服务错误 (${res.status})：${detail.slice(0, 180)}`, 'unknown')
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let sseBuf = ''
    let fullText = ''
    let usage: { input: number; output: number } | undefined

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        this.opts.onActivity?.()
        sseBuf += decoder.decode(value, { stream: true })
        let nl: number
        while ((nl = sseBuf.indexOf('\n')) >= 0) {
          const line = sseBuf.slice(0, nl).trim()
          sseBuf = sseBuf.slice(nl + 1)
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (!payload || payload === '[DONE]') continue
          let parsed: any
          try {
            parsed = JSON.parse(payload)
          } catch {
            continue
          }
          const delta = parsed?.choices?.[0]?.delta?.content
          if (typeof delta === 'string' && delta.length > 0) {
            fullText += delta
            onDelta(delta)
          }
          if (parsed?.usage && typeof parsed.usage.prompt_tokens === 'number') {
            usage = {
              input: parsed.usage.prompt_tokens,
              output: typeof parsed.usage.completion_tokens === 'number' ? parsed.usage.completion_tokens : 0
            }
          }
        }
      }
    } catch (err) {
      if (signal.aborted) throw new TranslateError('已取消', 'unknown', { id: 'err.cancelled' })
      throw err instanceof TranslateError ? err : new TranslateError(err instanceof Error ? err.message : String(err), 'unknown')
    } finally {
      reader.releaseLock()
    }
    return { text: fullText, usage }
  }

  private async detectSource(text: string): Promise<DetectedLang | null> {
    if (this.opts.detectLang) {
      try {
        const d = await this.opts.detectLang(text)
        if (d) return d
      } catch {
        /* 退回脚本启发式检测 */
      }
    }
    return heuristicDetectLang(text)
  }

  async translate(req: TranslateRequest, onEvent: (e: TranslateEvent) => void, signal?: AbortSignal): Promise<TranslateResult> {
    const sig = signal ?? new AbortController().signal
    const t0 = Date.now()
    const runId = ++localRunSeq
    const grouped = groupOcrLines(req.lines)
    if (!grouped.length) {
      throw new TranslateError('没有识别到文字', 'no-text', { id: 'err.noText' })
    }

    const combinedText = grouped
      .filter((g) => !g.keep)
      .map((g) => g.source)
      .join('\n')
    const sampleForDetect = combinedText || grouped.map((g) => g.source).join('\n')
    const targetIsZh = baseCode(req.target.code).startsWith('zh')

    // 目标语言已是中文时，提示词模板固定为中文，无需阻塞首字等待 eld 语种检测，改为与推理并行执行
    const detectedBox: { value: DetectedLang | null } = { value: null }
    const emitDetected = (d: DetectedLang | null) => {
      if (!d || sig.aborted) return
      detectedBox.value = d
      onEvent({
        type: 'lang',
        code: d.code,
        name: d.name,
        chat: inferIsChat(req.lines, grouped)
      })
    }
    let langPromise: Promise<void> | null = null
    if (targetIsZh) {
      langPromise = this.detectSource(sampleForDetect).then(emitDetected, () => {})
    } else {
      emitDetected(await this.detectSource(sampleForDetect))
    }

    let firstTokenMs: number | undefined
    let totalInput = 0
    let totalOutput = 0
    let hasUsage = false
    let blockSeq = 0
    const nextKey = () => `l${runId}b${++blockSeq}`

    const emitFinalBlock = (g: GroupedBlock, key: string, rawTranslation: string, forceKeep = false) => {
      const translation = forceKeep ? g.source : this.finalizeText(rawTranslation, g.source, req.target.code) || g.source
      const same =
        forceKeep ||
        translation.replace(/\s+/g, ' ').trim() === g.source.replace(/\s+/g, ' ').trim()
      onEvent({
        type: 'block',
        block: {
          key,
          lineIds: g.lineIds,
          source: g.source,
          translation: same ? g.source : translation,
          keep: same || undefined,
          role: g.role
        }
      })
    }

    // 免翻块（数字、时间、链接）不消耗推理算力，但随译文按阅读顺序一并定稿，使骨架消退与进度条节奏同云端模型一致
    type TrackedItem = { index: number; group: GroupedBlock; key: string; done: boolean }
    const allItems: TrackedItem[] = grouped.map((group, index) => ({
      index,
      group,
      key: nextKey(),
      done: false
    }))
    const pending = allItems.filter((it) => !it.group.keep)
    if (!pending.length) {
      for (const it of allItems) {
        it.done = true
        emitFinalBlock(it.group, it.key, it.group.source, true)
      }
      if (langPromise) await langPromise
      return { firstTokenMs: 0 }
    }

    let flushCursor = 0
    const emitResolved = (item: TrackedItem, rawTranslation: string) => {
      while (flushCursor < item.index && (allItems[flushCursor].done || allItems[flushCursor].group.keep)) {
        const cur = allItems[flushCursor]
        if (!cur.done) {
          cur.done = true
          emitFinalBlock(cur.group, cur.key, cur.group.source, true)
        }
        flushCursor++
      }
      if (!item.done) {
        item.done = true
        emitFinalBlock(item.group, item.key, rawTranslation)
      }
      while (flushCursor < allItems.length && (allItems[flushCursor].done || allItems[flushCursor].group.keep)) {
        const cur = allItems[flushCursor]
        if (!cur.done) {
          cur.done = true
          emitFinalBlock(cur.group, cur.key, cur.group.source, true)
        }
        flushCursor++
      }
    }

    const markFirstToken = () => {
      if (firstTokenMs === undefined) firstTokenMs = Date.now() - t0
    }
    const addUsage = (u?: { input: number; output: number }) => {
      if (!u) return
      hasUsage = true
      totalInput += u.input
      totalOutput += u.output
    }

    const translateSingle = async (item: TrackedItem) => {
      const { group: g } = item
      const prompt = buildSinglePrompt(g.source, req.target, {
        srcCode: detectedBox.value?.code,
        styleHint: req.styleHint,
        keepProperNouns: req.keepProperNouns ?? false
      })
      const res = await this.streamCompletion(prompt, this.estimateMaxTokens(g.source.length), sig, () => {
        markFirstToken()
      })
      addUsage(res.usage)
      const cleaned = cleanHyMtOutput(res.text, g.source)
      if (!cleaned) throw new TranslateError('模型没有返回可用的译文，请重试', 'unknown', { id: 'err.noOutput' })
      emitResolved(item, cleaned)
    }

    if (pending.length === 1) {
      await translateSingle(pending[0])
      if (langPromise) await langPromise
      return {
        firstTokenMs,
        usage: hasUsage ? { input: totalInput, output: totalOutput } : undefined
      }
    }

    // 首屏极速微分批：多段选区下第一批控制在 1~2 短段（<=120 字），把 Prefill 压到最低让首段译文迅速整段淡入；后续按最多 4 段（<=600 字）逐段闭合上屏
    const batches: TrackedItem[][] = []
    let curBatch: TrackedItem[] = []
    let curChars = 0
    for (const item of pending) {
      const len = item.group.source.length
      const isFirstBatch = batches.length === 0
      const maxItems = isFirstBatch ? (curChars >= 60 || len >= 60 ? 1 : 2) : 4
      const maxChars = isFirstBatch ? 120 : 600
      if (curBatch.length >= maxItems || (curBatch.length > 0 && curChars + len > maxChars)) {
        batches.push(curBatch)
        curBatch = []
        curChars = 0
      }
      curBatch.push(item)
      curChars += len
    }
    if (curBatch.length) batches.push(curBatch)

    for (const batch of batches) {
      if (batch.length === 1) {
        await translateSingle(batch[0])
        continue
      }
      const indexed = batch.map((it, idx) => ({ index: idx + 1, source: it.group.source, group: it.group, key: it.key }))
      const prompt = buildBatchPrompt(indexed, req.target, {
        srcCode: detectedBox.value?.code,
        styleHint: req.styleHint,
        keepProperNouns: req.keepProperNouns ?? false
      })
      const batchChars = batch.reduce((s, it) => s + it.group.source.length, 0)
      const emitted = new Set<number>()
      let acc = ''

      const res = await this.streamCompletion(prompt, this.estimateMaxTokens(batchChars + batch.length * 8), sig, (delta) => {
        markFirstToken()
        acc += delta
        // 流式检测已闭合的 ⟦k⟧ 完整段落并立即定稿上屏，触发与云端一致的高斯模糊渐显动画
        const completed = extractTaggedSegments(acc, true)
        for (const [id, text] of completed) {
          if (id >= 1 && id <= batch.length && !emitted.has(id)) {
            const targetItem = batch[id - 1]
            const cleaned = cleanHyMtOutput(text, targetItem.group.source)
            if (cleaned) {
              emitted.add(id)
              emitResolved(targetItem, cleaned)
            }
          }
        }
      })
      addUsage(res.usage)

      const finalMap = extractTaggedSegments(res.text, false)
      for (let idx = 1; idx <= batch.length; idx++) {
        if (emitted.has(idx)) continue
        const hit = finalMap.get(idx)
        if (hit) {
          const targetItem = batch[idx - 1]
          const cleaned = cleanHyMtOutput(hit, targetItem.group.source)
          if (cleaned) {
            emitted.add(idx)
            emitResolved(targetItem, cleaned)
          }
        }
      }
      for (let idx = 1; idx <= batch.length; idx++) {
        if (!emitted.has(idx)) {
          await translateSingle(batch[idx - 1])
        }
      }
    }

    for (const it of allItems) {
      if (!it.done && it.group.keep) {
        it.done = true
        emitFinalBlock(it.group, it.key, it.group.source, true)
      }
    }

    if (langPromise) await langPromise
    return {
      firstTokenMs,
      usage: hasUsage ? { input: totalInput, output: totalOutput } : undefined
    }
  }

  async reply(req: ReplyRequest, onDelta: (text: string) => void, signal?: AbortSignal): Promise<void> {
    const sig = signal ?? new AbortController().signal
    const text = req.text.trim()
    if (!text) return
    const detected = await this.detectSource(text)
    const fromBase = baseCode(req.from.code)
    const toBase = baseCode(req.to.code)
    const inputBase = detected ? baseCode(detected.code) : fromBase

    // 快速输入互译（both=true）：输入是母语则译成目标外语，输入是其他语言则译回母语
    let forwardTarget: Language = req.to
    if (req.both && inputBase !== fromBase) {
      forwardTarget = LANGUAGES.find((l) => baseCode(l.code) === fromBase) ?? req.from
    }

    const forwardPrompt = buildSinglePrompt(text, forwardTarget, {
      srcCode: detected?.code,
      context: req.context,
      tone: req.tone
    })

    const needTradForward = baseCode(forwardTarget.code) === 'zh-hant' && !!this.opts.toTraditional
    let forwardRaw = ''
    await this.streamCompletion(forwardPrompt, this.estimateMaxTokens(text.length), sig, (delta) => {
      forwardRaw += delta
      onDelta(needTradForward ? this.opts.toTraditional!(delta) : delta)
    })
    const forwardClean = this.finalizeText(forwardRaw, text, forwardTarget.code)
    if (!forwardClean) throw new TranslateError('模型没有返回可用的译文，请重试', 'unknown', { id: 'err.noOutput' })

    // 译成外语时追加第二轮单轮回译（\n⟲\n 分隔），供用户核对语义；译回母语时无需冗余回译
    const forwardBase = baseCode(forwardTarget.code)
    let backTarget: Language | null = null
    if (forwardBase !== fromBase) {
      backTarget = LANGUAGES.find((l) => baseCode(l.code) === fromBase) ?? req.from
    } else if (!req.both && inputBase === toBase && toBase !== fromBase) {
      backTarget = LANGUAGES.find((l) => baseCode(l.code) === fromBase) ?? req.from
    }

    if (backTarget && !sig.aborted) {
      onDelta('\n⟲\n')
      const backPrompt = buildSinglePrompt(forwardClean, backTarget, {
        srcCode: forwardTarget.code
      })
      const needTradBack = baseCode(backTarget.code) === 'zh-hant' && !!this.opts.toTraditional
      await this.streamCompletion(backPrompt, this.estimateMaxTokens(forwardClean.length), sig, (delta) => {
        onDelta(needTradBack ? this.opts.toTraditional!(delta) : delta)
      })
    }
  }

  /**
   * 实时区域动态字幕极速翻译：
   * - 将固定翻译指令放在最前以最大化 llama-server cache_prompt KV 前缀命中；
   * - 单段字幕逐 token 实时流式回调 partial，分离式字幕条首字 <100ms 即刻上屏；
   * - 多段区域走 ⟦序号⟧ 批量流式 + 漏段单段兜底。
   */
  async translateSubtitle(
    req: SubtitleTranslateRequest,
    onEvent: (e: SubtitleStreamEvent) => void,
    signal?: AbortSignal
  ): Promise<TranslateResult> {
    const sig = signal ?? new AbortController().signal
    if (!req.items.length) return { firstTokenMs: 0 }
    const t0 = Date.now()
    let firstTokenMs: number | undefined
    let totalIn = 0
    let totalOut = 0
    let hasUsage = false
    const markFirst = () => {
      if (firstTokenMs === undefined) firstTokenMs = Date.now() - t0
    }
    const addUsage = (u?: { input: number; output: number }) => {
      if (!u) return
      hasUsage = true
      totalIn += u.input
      totalOut += u.output
    }
    const ctxText = req.history?.length
      ? req.history
          .slice(-2)
          .map((h) => h.source.replace(/\r?\n/g, ' '))
          .join('\n')
      : undefined

    const runOne = async (item: { index: number; source: string }) => {
      const prompt = buildSinglePrompt(item.source, req.target, {
        styleHint: req.styleHint,
        keepProperNouns: req.keepProperNouns ?? false,
        context: ctxText
      })
      let acc = ''
      const res = await this.streamCompletion(prompt, this.estimateMaxTokens(item.source.length), sig, (delta) => {
        markFirst()
        acc += delta
        const partial = this.finalizeText(acc, item.source, req.target.code)
        if (partial) onEvent({ type: 'partial', index: item.index, text: partial })
      })
      addUsage(res.usage)
      const finalText = this.finalizeText(res.text, item.source, req.target.code)
      if (!finalText) throw new TranslateError('模型没有返回可用的译文，请重试', 'unknown', { id: 'err.noOutput' })
      onEvent({ type: 'segment', index: item.index, translation: finalText })
    }

    if (req.items.length === 1) {
      await runOne(req.items[0])
      return { firstTokenMs, usage: hasUsage ? { input: totalIn, output: totalOut } : undefined }
    }

    const numbered = req.items.map((it, idx) => ({ tag: idx + 1, item: it }))
    const prompt = buildBatchPrompt(
      numbered.map((n) => ({ index: n.tag, source: n.item.source })),
      req.target,
      {
        styleHint: req.styleHint,
        keepProperNouns: req.keepProperNouns ?? false
      }
    )
    const batchChars = req.items.reduce((s, it) => s + it.source.length, 0)
    const emitted = new Set<number>()
    let acc = ''
    const res = await this.streamCompletion(prompt, this.estimateMaxTokens(batchChars + req.items.length * 8), sig, (delta) => {
      markFirst()
      acc += delta
      const completed = extractTaggedSegments(acc, true)
      for (const [tag, raw] of completed) {
        if (tag >= 1 && tag <= numbered.length && !emitted.has(tag)) {
          const targetItem = numbered[tag - 1].item
          const cleaned = this.finalizeText(raw, targetItem.source, req.target.code)
          if (cleaned) {
            emitted.add(tag)
            onEvent({ type: 'segment', index: targetItem.index, translation: cleaned })
          }
        }
      }
    })
    addUsage(res.usage)

    const finalMap = extractTaggedSegments(res.text, false)
    for (const n of numbered) {
      if (emitted.has(n.tag)) continue
      const hit = finalMap.get(n.tag)
      const cleaned = hit ? this.finalizeText(hit, n.item.source, req.target.code) : ''
      if (cleaned) {
        emitted.add(n.tag)
        onEvent({ type: 'segment', index: n.item.index, translation: cleaned })
      }
    }
    for (const n of numbered) {
      if (!emitted.has(n.tag)) {
        await runOne(n.item)
      }
    }
    return { firstTokenMs, usage: hasUsage ? { input: totalIn, output: totalOut } : undefined }
  }
}
