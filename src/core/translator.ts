// 模型翻译：所有服务（含 Claude、ChatGPT 会员）都走 OpenAI 兼容接口（Responses 或 Chat Completions），
// 共用同一套提示词与 JSONL 流式解析；网络由宿主注入（platform.ts），截图界面一打开就预连接。桌面与安卓共用
import type OpenAI from 'openai'
import type {
  ErrorCode,
  Language,
  OcrLine,
  SubtitleContextEntry,
  SubtitleStreamEvent,
  SubtitleTranslateRequest,
  TranslatedBlock,
  TranslateEvent
} from '../shared/types'
import { env, pfetch, preconnect } from './platform'

type OpenAICtor = typeof import('openai').default
let openAICtor: OpenAICtor | null = null
let openAILoading: Promise<OpenAICtor> | null = null

async function loadOpenAI(): Promise<OpenAICtor> {
  if (openAICtor) return openAICtor
  openAILoading ??= import('openai').then((m) => {
    openAICtor = m.default
    return openAICtor
  })
  return openAILoading
}

export interface EngineCredentials {
  baseURL: string
  apiKey: string
}

export interface TranslateRequest {
  image: { base64: string; mediaType: 'image/png' | 'image/jpeg'; width: number; height: number }
  lines: OcrLine[]
  target: Language
  styleHint: string
  /** 保留人名、品牌、软件、游戏等专有名词原文；默认 false（尽量全部翻译） */
  keepProperNouns?: boolean
}

export interface TranslateResult {
  firstTokenMs?: number
  usage?: { input: number; output: number }
}

export type Emit = (e: TranslateEvent) => void

export class TranslateError extends Error {
  constructor(
    message: string,
    public code: ErrorCode,
    /** 界面文字的词条（桌面版按界面语言显示；安卓版直接用 message） */
    public msg?: { id: string; vars?: Record<string, string | number> }
  ) {
    super(message)
  }
}

/** 回复助手：把用户用自己语言写的回复，结合屏幕上的对话翻译成对方的语言 */
export interface ReplyRequest {
  text: string
  /** 用户自己的语言 */
  from: Language
  /** 译成的语言（回复时是对方的语言） */
  to: Language
  /** 屏幕上的对话（OCR 文本） */
  context: string
  tone: 'auto' | 'formal' | 'casual'
  /** 互译：输入的是自己的语言就译成 to，其他语言译成自己的语言 */
  both?: boolean
  quick?: boolean
}

export interface Engine {
  readonly name: string
  /** 截图界面一打开就调用：提前建立连接 */
  warm(): void
  translate(req: TranslateRequest, emit: Emit, signal: AbortSignal): Promise<TranslateResult>
  /** 实时区域字幕纯文本极速流式翻译（无截图上传、支持前文指代语境与逐词流式输出） */
  translateSubtitle?(req: SubtitleTranslateRequest, onEvent: (e: SubtitleStreamEvent) => void, signal: AbortSignal): Promise<TranslateResult>
  /** 流式输出：译文，一行 ⟲，再是回译 */
  reply(req: ReplyRequest, onText: (delta: string) => void, signal: AbortSignal): Promise<void>
  dispose(): void
}

// ------------------------------------------------------------------ 提示词
export function systemPrompt(keepProperNouns = false): string {
  const multilingualRule =
    `A screenshot — or even a single line — often mixes multiple non-target languages (for example Japanese and English together). Line 1's "lang" is only a display label for the dominant language; NEVER stop at translating only that language. Translate EVERY non-target-language segment in EVERY line into the target language.`
  const namingRule = keepProperNouns
    ? `Leave untranslated: code, commands, file paths, URLs, emails, @handles (tokens starting with @), numbers with units, version strings, and proper names of people, brands, companies, apps, websites, projects, and games — in mixed lines translate only the prose around them. Ordinary object, item, food, animal, plant, and material names (e.g. "Iron Sword", "Desk Lamp", "Red Apple"), as well as feature, menu, tab, and button names inside a product (e.g. "Pull requests", "Issues", "Settings", "Inbox"), are not proper nouns — translate them naturally.`
    : `Translate ALL non-target-language text into the target language — including ordinary words, object and item names, titles, labels, people's names, character and author display names next to @handles, names of products, brands, platforms, apps, websites, companies, projects, games, and #hashtags (split CamelCase/compound words inside #hashtags and translate them while keeping #). Use established localized names when known, or translate/phonetically transliterate them into the target script — NEVER leave English (or any other foreign) names, titles, brands, display names, or #hashtags untranslated just because another language was already translated in the same line or because bilingual readers might recognize them. When a single line pairs two foreign languages for the same name or title, translate BOTH halves (e.g. when target is Simplified Chinese: "マダム・ヘルタ / The Herta" → "黑塔夫人 / 大黑塔", "Honkai: Star Rail 崩壊：スターレイル" → "崩坏：星穹铁道 崩坏：星穹铁道", "Sorela @SorelaArt · 9小时" → "索蕾拉 @SorelaArt · 9小时", "More on my Patreon" → "更多内容见我的帕特里恩", "#TheHerta #BlackLace #AnimeArt" → "#大黑塔 #黑蕾丝 #动漫插画"). Only leave untranslated: code, commands, file paths, URLs, emails, @handles (tokens starting with @, such as @SorelaArt), numbers with units, and version strings — in mixed lines translate everything else around them.`
  const keepRule = keepProperNouns
    ? `4. If a block is already in the target language, or has nothing translatable (pure code, URLs, numbers, symbols), add "keep":true and copy the corrected source as the translation.`
    : `4. Add "keep":true and copy the corrected source ONLY when the entire block is already in the target language or contains nothing translatable (pure code, URLs, emails, @handles, numbers, symbols). NEVER set "keep":true on a block that contains any non-target-language words, names, titles, display names, or #hashtags.`
  const logoRule = keepProperNouns ? ' Text that is part of a logo or stylized artwork gets "keep":true.' : ''

  return `You are the translation engine of a desktop screenshot translator. The user selected a region of their screen; you receive that screenshot plus the OCR lines detected in it. Your output is rendered as an overlay that replaces each original text block, in place, with your translation — so it must map exactly onto the OCR lines.

How to work:
1. Read the image. Use it to correct OCR mistakes (wrong characters, lost accents, merged or split words). Lines shown as ⟨?⟩ could not be read by OCR — read them from the image at their box.
2. Group lines into blocks. Lines that are one sentence or paragraph wrapped across several lines form one block. Headings, buttons, menu items, labels, list items, table cells, metadata lines and code lines stay separate blocks. Never merge lines that are visually separate elements. OCR numbers lines top-to-bottom across the whole image, so a paragraph beside an image or sidebar can have non-consecutive ids — group by visual element, not by id order.
   In particular, a large heading beside a small label, timestamp, badge or caption is separate blocks even when their vertical ranges overlap. Preserve columns and font-size hierarchy; only merge wrapped lines of the same visual element with similar text size.
   For upright vertical Chinese/Japanese/Korean, read each column top-to-bottom and the columns right-to-left. Merge columns in the SAME speech bubble/paragraph in that order; never merge separate bubbles. Traditional Mongolian/Manchu columns progress left-to-right. Sideways lines are rotated horizontal text, not stacks of upright glyphs. Use the image to resolve orientation, missing kana, punctuation and reading order; do not assume Han-only OCR means Chinese.
3. Translate each block naturally and concisely into the target language so it fits the original space (buttons and menu items short, same tone). ${multilingualRule} ${namingRule} If the user provided a style preference, follow it over these default rules.
${keepRule}
5. If one OCR line holds several separate UI items (e.g. a menu bar "Home   Products   About"), translate each item and keep the separators/spacing between them.
6. OCR often reads icons as characters (▲ ☆ ① <> 田, a stray letter or digit next to an icon). Leave such icon glyphs out of both src and dst, and likewise emoji and leading list numbers and bullets ("1.", "•") — they stay visible as they are.${logoRule}

Output JSON Lines only — one compact JSON object per line, no prose, no markdown, no code fences.
Line 1: {"lang":"<BCP-47 code of the dominant source language>","name":"<that language's name in Simplified Chinese, e.g. 英语>","chat":<true if the screenshot is a conversation the user may want to answer — chat/IM window, DMs, comment or reply thread, email — else false>}
Then one line per block, in reading order:
{"ids":[<OCR ids>],"role":"title|paragraph|ui|code|caption|other","src":"<corrected source>","dst":"<translation>"}
Every OCR id must appear in exactly one block.`
}

export function userText(req: TranslateRequest) {
  const rows = req.lines.map((l) => {
    const b = l.box
    const text = l.score < 0.5 || !l.text ? '⟨?⟩' : l.text
    const direction = l.vertical ? (l.rotation ? `sideways-${l.rotation}` : 'vertical') : 'horizontal'
    return `${l.id} | ${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.w)},${Math.round(b.h)} | ${direction} | ${text}`
  })
  const scopeRule = req.keepProperNouns
    ? `Translate ALL non-target languages in every line into ${req.target.native} (keep proper names of people, brands, companies, apps, websites, projects, and games untranslated; translate ordinary object names and UI labels).`
    : `Translate ALL non-target languages in every line into ${req.target.native} — including English/foreign names, display names, titles, brands, both sides of bilingual lines, and #hashtags (do not leave English names untranslated alongside Japanese or other languages).`
  return [
    `Target language: ${req.target.native} (${req.target.code})`,
    scopeRule,
    req.styleHint ? `Style preference from the user: ${req.styleHint}` : '',
    `Image: ${req.image.width}×${req.image.height} px. OCR lines — id | box x,y,w,h | orientation | text:`,
    ...rows
  ]
    .filter(Boolean)
    .join('\n')
}

// ------------------------------------------------------------------ 回复助手提示词
export const BACK_MARK = '⟲'

const REPLY_PROMPT = `You help a user reply in a chat whose language they don't speak. Translate the user's message into the target language the way a native speaker would write it in this conversation.

- Match the conversation's register: casual chat stays casual, polite stays polite — unless a tone is requested.
- Keep the meaning exactly: don't add, drop or soften anything. Keep emojis, names, numbers, links and line breaks.
- Use the conversation only to choose wording, names and terms; never answer it yourself.
- Output only the translated message. Then a line containing only ⟲, then a faithful back-translation of your message into the language the user wrote in, so they can check it — or into the user's own language if they wrote in the language you translated into. No quotes, labels or explanations.`

const TONE_TEXT = {
  auto: 'follow the conversation',
  formal: 'more formal and polite',
  casual: 'more casual and friendly'
} as const

export function replyText(r: ReplyRequest) {
  const ctx = r.context.trim().slice(-3000)
  return [
    ctx ? `Conversation on screen (OCR, may contain errors):\n<<<\n${ctx}\n>>>` : '',
    `Target language: ${r.to.native} (${r.to.code}). User's own language: ${r.from.native} (${r.from.code}).`,
    `Tone: ${TONE_TEXT[r.tone]}.`,
    r.both
      ? `Translate both ways: if the message is written in ${r.from.native}, translate it into ${r.to.native}; if it is written in any other language, translate it into ${r.from.native} instead.`
      : `Always translate into ${r.to.native}, whatever language the message is written in.`,
    `Message to translate:\n<<<\n${r.text}\n>>>`
  ]
    .filter(Boolean)
    .join('\n\n')
}

// ------------------------------------------------------------------ 实时字幕纯文本极速提示词
export function subtitleSystemPrompt(target: Language, keepProperNouns = false, multi = false): string {
  const nounRule = keepProperNouns
    ? 'Keep proper names of people, brands, companies, apps, websites, and games untranslated; translate ordinary object names, dialogue, and UI labels naturally.'
    : 'Translate ALL non-target-language words, including English/foreign names, titles, brands, and #hashtags, into the target language.'
  const formatRule = multi
    ? `Each input line begins with a tag ⟦N⟧. Output ONLY the translated lines in the exact same order, keeping each leading ⟦N⟧ tag unchanged on its own line. Do not merge lines, wrap in quotes, or add any explanation.`
    : `Output ONLY the translated text itself — no quotes, no prefixes, no markdown, no explanation.`
  return [
    `You are a low-latency real-time subtitle and game dialogue translator into ${target.native} (${target.code}).`,
    `Fix minor OCR typos silently from context. Translate naturally, concisely, and idiomatically for spoken dialogue or UI subtitles. ${nounRule}`,
    `If previous lines are provided as context, use them ONLY to resolve omitted subjects, pronouns, character names, and register — NEVER translate or repeat the context.`,
    formatRule
  ].join('\n')
}

export function subtitleUserText(
  items: { index: number; source: string }[],
  target: Language,
  styleHint: string | undefined,
  history: SubtitleContextEntry[] | undefined,
  multi: boolean
): string {
  const parts: string[] = []
  if (history?.length) {
    const ctxLines = history.slice(-2).map((h) => `${h.source.replace(/\r?\n/g, ' ')} => ${h.translation.replace(/\r?\n/g, ' ')}`)
    parts.push(`Previous lines (context only — DO NOT output):\n${ctxLines.join('\n')}`)
  }
  if (styleHint?.trim()) {
    parts.push(`Style preference: ${styleHint.trim()}`)
  }
  if (multi) {
    const body = items.map((it) => `⟦${it.index}⟧ ${it.source.replace(/\r?\n/g, ' ')}`).join('\n')
    parts.push(`Translate each ⟦N⟧ line into ${target.native}:\n${body}`)
  } else {
    parts.push(`Translate into ${target.native}:\n${items[0]?.source ?? ''}`)
  }
  return parts.join('\n\n')
}

export function cleanSubtitleStreamText(raw: string, source: string): string {
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim()
  out = out.replace(/^(?:翻译结果|译文|Translation)\s*[:：]\s*/i, '').trim()
  if (
    out.length >= 2 &&
    ((out.startsWith('“') && out.endsWith('”') && !source.startsWith('“') && !out.slice(1, -1).includes('”')) ||
      (out.startsWith('"') && out.endsWith('"') && !source.startsWith('"') && !out.slice(1, -1).includes('"')))
  ) {
    out = out.slice(1, -1).trim()
  }
  return out
}

export function parseNumberedSegments(raw: string, completedOnly: boolean): Map<number, string> {
  const result = new Map<number, string>()
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const re = /⟦(\d+)⟧\s*/g
  const matches: { id: number; start: number; contentStart: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(cleaned)) !== null) {
    matches.push({ id: Number(m[1]), start: m.index, contentStart: m.index + m[0].length })
  }
  if (!matches.length) return result
  const limit = completedOnly ? matches.length - 1 : matches.length
  for (let i = 0; i < limit; i++) {
    const cur = matches[i]
    const end = i + 1 < matches.length ? matches[i + 1].start : cleaned.length
    const text = cleaned.slice(cur.contentStart, end).trim()
    if (text && !result.has(cur.id)) result.set(cur.id, text)
  }
  return result
}

// ------------------------------------------------------------------ 流式解析
// 不依赖换行：逐字符跟踪字符串与括号深度，每闭合一个顶层 {...} 就解析一次。
// 这样无论模型输出严格的 JSON Lines、数组，还是带缩进的多行对象都能边收边出。
/** 每次翻译的块 key 加上序号前缀：换语言、重译时新旧两批块的 key 不会撞上（否则淡出动画会错乱，新文字不显示） */
let runSeq = 0

export class BlockParser {
  private run = ++runSeq
  private buf = ''
  private depth = 0
  private inStr = false
  private esc = false
  private start = -1
  private seen = new Set<number>()
  private n = 0
  private valid: Set<number>

  constructor(
    lines: OcrLine[],
    private emit: Emit
  ) {
    this.valid = new Set(lines.map((l) => l.id))
  }

  push(chunk: string) {
    for (const ch of chunk) {
      if (this.start >= 0) this.buf += ch
      if (this.inStr) {
        if (this.esc) this.esc = false
        else if (ch === '\\') this.esc = true
        else if (ch === '"') this.inStr = false
        continue
      }
      if (ch === '"') {
        if (this.start >= 0) this.inStr = true
      } else if (ch === '{') {
        if (this.depth === 0) {
          this.start = 0
          this.buf = '{'
        }
        this.depth++
      } else if (ch === '}' && this.depth > 0) {
        this.depth--
        if (this.depth === 0) {
          this.object(this.buf)
          this.buf = ''
          this.start = -1
        }
      }
    }
  }

  end() {}

  get blockCount() {
    return this.n
  }

  private object(raw: string) {
    let o: any
    try {
      o = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof o.lang === 'string' && !o.ids) {
      this.emit({ type: 'lang', code: o.lang, name: typeof o.name === 'string' ? o.name : o.lang, chat: typeof o.chat === 'boolean' ? o.chat : undefined })
      return
    }
    if (!Array.isArray(o.ids) || typeof o.dst !== 'string') return
    const ids = o.ids.map(Number).filter((id: number) => this.valid.has(id) && !this.seen.has(id))
    if (!ids.length) return
    ids.forEach((id: number) => this.seen.add(id))
    const source = typeof o.src === 'string' ? o.src : ''
    // 译文和原文一样（文件名、品牌、已是目标语言…）就保留原图像素，不再盖一层重绘的文字；
    // 不依赖模型自己标 keep——关掉思考后模型常常照抄原文却忘了标
    const same = !!source && o.dst.replace(/\s+/g, ' ').trim() === source.replace(/\s+/g, ' ').trim()
    const block: TranslatedBlock = {
      key: `r${this.run}b${++this.n}`,
      lineIds: ids,
      source,
      translation: o.dst,
      keep: o.keep === true || same || undefined,
      role: o.role
    }
    this.emit({ type: 'block', block })
  }
}

// ------------------------------------------------------------------ OpenAI 兼容引擎（OpenAI 官方 / Codex 中转 / DeepSeek、通义等）
/**
 * 推理强度依次尝试；模型不支持该档时退到下一档，最后不带 reasoning。
 * 翻译不需要深度思考：DeepSeek V4、GLM 等默认会先思考几百个 token，关掉后首字快 2–4 倍
 */
function effortsFor(model: string): (string | null)[] {
  // 自测对照用：LENS_OPENAI_EFFORT=default 不传推理参数（模型默认会思考）
  if (env('LENS_OPENAI_EFFORT') === 'default') return [null]
  // 已知不接受 reasoning_effort 的传统对话模型直接跳过，避免浪费一次完整带图 400 请求
  if (/^(gpt-4|chatgpt-4o|claude-3-[05]-|gemini-1\.|gemini-2\.0|qwen-vl|qwen2|deepseek-chat)/i.test(model)) return [null]
  // gpt-5 / mini / nano 最低只接受 minimal，不支持 none
  if (/^gpt-5(?:$|-(?:mini|nano|codex))/i.test(model)) return ['minimal', 'low', null]
  return ['none', 'minimal', 'low', null]
}

interface LearnedCaps {
  api?: 'responses' | 'chat'
  effortIdx?: number
  textOnly?: boolean
  noUsage?: boolean
  noExtra?: boolean
}

/** 跨引擎重建保留已探测出的服务商/模型能力，避免切换配置后重复触发 404/400 带图重试 */
const learnedCaps = new Map<string, LearnedCaps>()

function capsKey(baseURL: string, model: string) {
  return `${baseURL.replace(/\/+$/, '')}|${model}`
}

function getCaps(baseURL: string, model: string): LearnedCaps | undefined {
  return learnedCaps.get(capsKey(baseURL, model))
}

function updateCaps(baseURL: string, model: string, patch: LearnedCaps) {
  const k = capsKey(baseURL, model)
  const next = { ...learnedCaps.get(k), ...patch }
  learnedCaps.delete(k)
  learnedCaps.set(k, next)
  while (learnedCaps.size > 128) {
    learnedCaps.delete(learnedCaps.keys().next().value as string)
  }
}

export function exportModelCaps(): Record<string, LearnedCaps> {
  return Object.fromEntries(learnedCaps)
}

export function importModelCaps(raw: Record<string, LearnedCaps> | undefined) {
  if (!raw || typeof raw !== 'object') return
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object') updateCaps(k.split('|')[0] ?? '', k.split('|').slice(1).join('|'), v)
  }
}

type Part = { type: 'text'; text: string } | { type: 'image'; url: string }

/** 服务商没有 Responses 接口（多数国产模型的官方 API 只有 Chat Completions） */
function missingEndpoint(e: unknown) {
  if (!openAICtor || !(e instanceof openAICtor.APIError)) return false
  if (/model/i.test(e.message) && !/responses/i.test(e.message)) return false // 「模型不存在」也是 404，不能当成没有接口
  if (e.status === 404 || e.status === 405 || e.status === 501) return true
  return e.status === 400 && /(responses|endpoint|not supported|unsupported).*(api|path|url|endpoint|route)|invalid url|unknown url/i.test(e.message)
}

/** Key 无效：多数服务返回 401，Gemini 返回 400 */
function badKey(e: unknown) {
  return !!openAICtor && e instanceof openAICtor.BadRequestError && /api[ _-]?key|API_KEY_INVALID/i.test(e.message)
}

/** 模型不能看图 */
function imageUnsupported(e: unknown) {
  return !!openAICtor && e instanceof openAICtor.APIError && /image|vision|multimodal|modalit|unsupported.*(content|type)|content.*type|unknown variant/i.test(e.message)
}

/** 参数名本身不被识别（如 Unsupported parameter: reasoning_effort），应直接跳到 null 而非逐档尝试 */
function unsupportedParam(msg: string) {
  return (
    /(unknown|unrecognized|unsupported|unexpected|extra|unpermitted)\s+(parameter|field|key|argument|property)|extra_forbidden|additional properties/i.test(msg) &&
    !/(invalid|unsupported)\s+value|must be one of|enum|allowed values|supported values/i.test(msg)
  )
}

export class OpenAIEngine implements Engine {
  readonly name: string
  private client: OpenAI | null = null
  private readonly maxRetries: number
  private readonly timeout: number
  /** 已知该模型可用的推理强度，避免每次都从头试 */
  private effortIdx = 0
  /** 模型不支持看图：只发 OCR 文本 */
  private textOnly = false
  /** 服务商不支持 stream_options.include_usage */
  private noUsage = false
  /** 先用 Responses（与 Codex 相同），服务商没有这个接口时改用 Chat Completions 并记住 */
  private api: 'responses' | 'chat'
  /** Chat Completions 里关掉思考的参数（各家写法不同）；服务商不认时去掉并记住 */
  private extra: Record<string, unknown> | null

  constructor(
    private creds: EngineCredentials,
    private model: string,
    opts: { api?: 'responses' | 'chat' | 'auto'; chatExtra?: Record<string, unknown>; timeout?: number; maxRetries?: number } = {}
  ) {
    this.name = model
    const saved = getCaps(creds.baseURL, model)
    const defaultApi = opts.api === 'chat' || env('LENS_OPENAI_API') === 'chat' ? 'chat' : 'responses'
    this.api = opts.api === 'chat' || opts.api === 'responses' ? defaultApi : (saved?.api ?? defaultApi)
    this.effortIdx = env('LENS_OPENAI_EFFORT') === 'default' ? 0 : (saved?.effortIdx ?? 0)
    this.textOnly = saved?.textOnly ?? false
    this.noUsage = saved?.noUsage ?? false
    this.extra = env('LENS_OPENAI_EFFORT') === 'default' || saved?.noExtra ? null : (opts.chatExtra ?? null)
    this.maxRetries = opts.maxRetries ?? 1
    this.timeout = opts.timeout ?? 60_000
  }

  private async ensureClient(): Promise<OpenAI> {
    if (this.client) return this.client
    const Ctor = await loadOpenAI()
    this.client ??= new Ctor({
      apiKey: this.creds.apiKey,
      baseURL: this.creds.baseURL,
      maxRetries: this.maxRetries,
      timeout: this.timeout,
      fetch: pfetch,
      // 安卓版在 WebView 里运行；Key 是用户自己的，只发给用户配置的服务
      dangerouslyAllowBrowser: true
    })
    return this.client
  }

  warm() {
    preconnect(this.creds.baseURL)
  }

  /** 模型不支持当前推理强度时自动换下一档 */
  private async withEffort<T>(call: (effort: string | null) => Promise<T>): Promise<T> {
    const efforts = effortsFor(this.model)
    for (;;) {
      const idx = Math.min(this.effortIdx, efforts.length - 1)
      const effort = efforts[idx]
      try {
        const res = await call(effort)
        updateCaps(this.creds.baseURL, this.model, { effortIdx: idx })
        return res
      } catch (e) {
        if (openAICtor && e instanceof openAICtor.BadRequestError && effort && !badKey(e)) {
          // 字段本身不认：直接去掉推理参数；只是枚举档位不支持：换下一档
          this.effortIdx = !unsupportedParam(e.message) && /reason|effort/i.test(e.message) ? idx + 1 : efforts.length - 1
          updateCaps(this.creds.baseURL, this.model, { effortIdx: this.effortIdx })
          continue
        }
        throw e
      }
    }
  }

  /** 流式请求，逐段回调文本，返回用量 */
  private async run(instructions: string, parts: Part[], signal: AbortSignal, onText: (d: string) => void): Promise<TranslateResult['usage']> {
    const client = await this.ensureClient()
    if (this.api === 'responses') {
      try {
        const stream = await this.withEffort((effort) =>
          client.responses.create(
            {
              model: this.model,
              instructions,
              input: [
                {
                  role: 'user',
                  content: parts.map((p) =>
                    p.type === 'text' ? { type: 'input_text' as const, text: p.text } : { type: 'input_image' as const, image_url: p.url, detail: 'high' as const }
                  )
                }
              ],
              stream: true,
              store: false,
              ...(effort ? { reasoning: { effort: effort as OpenAI.ReasoningEffort } } : {})
            },
            { signal }
          )
        )
        updateCaps(this.creds.baseURL, this.model, { api: 'responses' })
        return await this.drain(stream, onText)
      } catch (e) {
        if (!missingEndpoint(e)) throw e
        this.api = 'chat'
        updateCaps(this.creds.baseURL, this.model, { api: 'chat' })
      }
    }
    return this.chat(client, instructions, parts, signal, onText)
  }

  private async drain(stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>, onText: (d: string) => void) {
    let usage: TranslateResult['usage']
    for await (const ev of stream) {
      if (ev.type === 'response.output_text.delta') onText(ev.delta)
      else if (ev.type === 'response.completed') {
        const u = ev.response.usage
        if (u) usage = { input: u.input_tokens, output: u.output_tokens }
      } else if (ev.type === 'response.failed') {
        // ChatGPT 会员额度：用完 / 暂不可用
        const code = String(ev.response.error?.code ?? '')
        if (code === 'subscription_sharing_usage_limit_exceeded') throw new TranslateError('ChatGPT 会员额度已用完，过一阵再试，或改用 API Key', 'rate-limit', { id: 'err.quotaUsed' })
        if (code === 'subscription_sharing_usage_unavailable') throw new TranslateError('ChatGPT 会员额度暂时不可用，稍后再试', 'rate-limit', { id: 'err.quotaUnavailable' })
        throw new TranslateError(ev.response.error?.message ?? '模型返回失败', 'unknown', ev.response.error?.message ? undefined : { id: 'err.modelFailed' })
      } else if (ev.type === 'response.incomplete') throw new TranslateError('模型没有完整返回，请重试', 'unknown', { id: 'err.incomplete' })
      else if (ev.type === 'error') throw new TranslateError(ev.message ?? '模型返回错误', 'unknown', ev.message ? undefined : { id: 'err.modelError' })
    }
    return usage
  }

  private async chat(client: OpenAI, instructions: string, parts: Part[], signal: AbortSignal, onText: (d: string) => void) {
    const content =
      parts.length === 1 && parts[0].type === 'text'
        ? parts[0].text
        : parts.map((p) => (p.type === 'text' ? { type: 'text' as const, text: p.text } : { type: 'image_url' as const, image_url: { url: p.url, detail: 'high' as const } }))
    const create = (usage: boolean, more: Record<string, unknown>) =>
      client.chat.completions.create(
        {
          model: this.model,
          messages: [
            { role: 'system', content: instructions },
            { role: 'user', content }
          ],
          stream: true,
          ...(usage ? { stream_options: { include_usage: true } } : {}),
          ...more
        } as OpenAI.ChatCompletionCreateParamsStreaming,
        { signal }
      )
    // 有服务商专用的"关闭思考"参数就用它，否则用 reasoning_effort 逐档尝试
    const open = (usage: boolean) =>
      this.extra ? create(usage, this.extra) : this.withEffort((effort) => create(usage, effort ? { reasoning_effort: effort } : {}))
    let stream
    for (let usage = !this.noUsage; ; ) {
      try {
        stream = await open(usage)
        break
      } catch (e) {
        if (!openAICtor || !(e instanceof openAICtor.BadRequestError)) throw e
        // 少数服务不认 stream_options
        if (usage && /stream_options|include_usage/i.test(e.message)) {
          usage = false
          this.noUsage = true
          updateCaps(this.creds.baseURL, this.model, { noUsage: true })
        } else if (this.extra && !badKey(e)) {
          this.extra = null
          updateCaps(this.creds.baseURL, this.model, { noExtra: true })
        } else throw e
      }
    }
    let usage: TranslateResult['usage']
    for await (const ch of stream) {
      const d = ch.choices?.[0]?.delta?.content
      if (d) onText(d)
      if (ch.usage) usage = { input: ch.usage.prompt_tokens, output: ch.usage.completion_tokens }
    }
    return usage
  }

  private fail(e: unknown, signal: AbortSignal): never {
    if (signal.aborted) throw new TranslateError('已取消', 'unknown', { id: 'err.cancelled' })
    if (e instanceof TranslateError) throw e
    if ((openAICtor && (e instanceof openAICtor.AuthenticationError || e instanceof openAICtor.PermissionDeniedError)) || badKey(e)) {
      throw new TranslateError('API Key 无效或已停用', 'auth', { id: 'err.badKey' })
    }
    if (openAICtor && e instanceof openAICtor.RateLimitError) throw new TranslateError('请求过于频繁或额度不足', 'rate-limit', { id: 'err.rateLimit' })
    if (openAICtor && e instanceof openAICtor.APIConnectionError) throw new TranslateError('无法连接到 API 服务', 'network', { id: 'err.network' })
    if (openAICtor && e instanceof openAICtor.APIError) {
      if (/no available .*accounts? support/i.test(e.message)) throw new TranslateError(`服务商当前没有可用的 ${this.model}，请在设置里换个模型`, 'unknown', { id: 'err.modelUnavailable', vars: { model: this.model } })
      throw new TranslateError(`API 错误 ${e.status ?? ''}：${e.message}`, 'unknown', { id: 'err.api', vars: { status: e.status ?? '', msg: e.message } })
    }
    throw new TranslateError(e instanceof Error ? e.message : String(e), 'unknown')
  }

  async translate(req: TranslateRequest, emit: Emit, signal: AbortSignal): Promise<TranslateResult> {
    const t0 = Date.now()
    const parser = new BlockParser(req.lines, emit)
    let firstTokenMs: number | undefined
    const parts = (): Part[] => [
      ...(this.textOnly ? [] : [{ type: 'image' as const, url: `data:${req.image.mediaType};base64,${req.image.base64}` }]),
      { type: 'text', text: userText(req) }
    ]
    const onText = (d: string) => {
      if (firstTokenMs === undefined) firstTokenMs = Date.now() - t0
      parser.push(d)
    }
    const prompt = systemPrompt(req.keepProperNouns)
    try {
      let usage
      try {
        usage = await this.run(prompt, parts(), signal, onText)
      } catch (e) {
        // 纯文本模型：去掉截图，只用 OCR 文本翻译
        if (this.textOnly || firstTokenMs !== undefined || !imageUnsupported(e)) throw e
        this.textOnly = true
        updateCaps(this.creds.baseURL, this.model, { textOnly: true })
        usage = await this.run(prompt, parts(), signal, onText)
      }
      parser.end()
      if (!parser.blockCount) throw new TranslateError('模型没有返回可用的译文，请重试或换个模型', 'unknown', { id: 'err.noOutput' })
      return { firstTokenMs, usage }
    } catch (e) {
      this.fail(e, signal)
    }
  }

  async reply(req: ReplyRequest, onText: (d: string) => void, signal: AbortSignal): Promise<void> {
    try {
      await this.run(REPLY_PROMPT, [{ type: 'text', text: replyText(req) }], signal, onText)
    } catch (e) {
      this.fail(e, signal)
    }
  }

  async translateSubtitle(
    req: SubtitleTranslateRequest,
    onEvent: (e: SubtitleStreamEvent) => void,
    signal: AbortSignal
  ): Promise<TranslateResult> {
    if (!req.items.length) return { firstTokenMs: 0 }
    const t0 = Date.now()
    let firstTokenMs: number | undefined
    let totalIn = 0
    let totalOut = 0
    let hasUsage = false
    const addUsage = (u?: TranslateResult['usage']) => {
      if (!u) return
      hasUsage = true
      totalIn += u.input
      totalOut += u.output
    }

    const runSingle = async (item: { index: number; source: string }) => {
      let acc = ''
      const u = await this.run(
        subtitleSystemPrompt(req.target, req.keepProperNouns, false),
        [{ type: 'text', text: subtitleUserText([item], req.target, req.styleHint, req.history, false) }],
        signal,
        (delta) => {
          if (firstTokenMs === undefined) firstTokenMs = Date.now() - t0
          acc += delta
          const partial = cleanSubtitleStreamText(acc, item.source)
          if (partial) onEvent({ type: 'partial', index: item.index, text: partial })
        }
      )
      addUsage(u)
      const finalText = cleanSubtitleStreamText(acc, item.source)
      if (!finalText) throw new TranslateError('模型没有返回可用的译文，请重试或换个模型', 'unknown', { id: 'err.noOutput' })
      onEvent({ type: 'segment', index: item.index, translation: finalText })
    }

    try {
      if (req.items.length === 1) {
        await runSingle(req.items[0])
        return { firstTokenMs, usage: hasUsage ? { input: totalIn, output: totalOut } : undefined }
      }

      const numbered = req.items.map((it, idx) => ({ tag: idx + 1, item: it }))
      const emitted = new Set<number>()
      let acc = ''
      const u = await this.run(
        subtitleSystemPrompt(req.target, req.keepProperNouns, true),
        [
          {
            type: 'text',
            text: subtitleUserText(
              numbered.map((n) => ({ index: n.tag, source: n.item.source })),
              req.target,
              req.styleHint,
              req.history,
              true
            )
          }
        ],
        signal,
        (delta) => {
          if (firstTokenMs === undefined) firstTokenMs = Date.now() - t0
          acc += delta
          const completed = parseNumberedSegments(acc, true)
          for (const [tag, raw] of completed) {
            if (tag >= 1 && tag <= numbered.length && !emitted.has(tag)) {
              const targetItem = numbered[tag - 1].item
              const cleaned = cleanSubtitleStreamText(raw, targetItem.source)
              if (cleaned) {
                emitted.add(tag)
                onEvent({ type: 'segment', index: targetItem.index, translation: cleaned })
              }
            }
          }
        }
      )
      addUsage(u)

      const allParsed = parseNumberedSegments(acc, false)
      for (const n of numbered) {
        if (emitted.has(n.tag)) continue
        const hit = allParsed.get(n.tag)
        const cleaned = hit ? cleanSubtitleStreamText(hit, n.item.source) : ''
        if (cleaned) {
          emitted.add(n.tag)
          onEvent({ type: 'segment', index: n.item.index, translation: cleaned })
        }
      }
      for (const n of numbered) {
        if (!emitted.has(n.tag)) {
          await runSingle(n.item)
        }
      }
      return { firstTokenMs, usage: hasUsage ? { input: totalIn, output: totalOut } : undefined }
    } catch (e) {
      this.fail(e, signal)
    }
  }

  async listModels(): Promise<string[]> {
    const url = new URL(this.creds.baseURL)
    // Gemini 的 OpenAI 兼容接口不一定提供模型列表，改用原生接口，只保留能生成内容的模型
    if (url.host === 'generativelanguage.googleapis.com') {
      const res = await pfetch(`${url.origin}/v1beta/models?pageSize=1000`, { headers: { 'x-goog-api-key': this.creds.apiKey } })
      const json = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[]; error?: { message: string } }
      if (!res.ok) throw new Error(json.error?.message ?? `HTTP ${res.status}`)
      return (json.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace(/^models\//, ''))
    }
    // Claude 的兼容接口只覆盖对话，模型列表用 Anthropic 原生接口（x-api-key）
    if (url.host === 'api.anthropic.com') {
      const res = await pfetch(`${url.origin}/v1/models?limit=1000`, { headers: { 'x-api-key': this.creds.apiKey, 'anthropic-version': '2023-06-01' } })
      const json = (await res.json()) as { data?: { id: string }[]; error?: { message: string } }
      if (!res.ok) throw new Error(json.error?.message ?? `HTTP ${res.status}`)
      return (json.data ?? []).map((m) => m.id)
    }
    const client = await this.ensureClient()
    const ids: string[] = []
    for await (const m of client.models.list()) ids.push(m.id.replace(/^models\//, ''))
    return ids
  }

  dispose() {}
}
