// 主进程与渲染进程共享的数据结构
import type { ProviderId } from './providers'

export * from './providers'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** OCR 识别出的一行文字，坐标为截图物理像素（相对选区左上角） */
export interface OcrLine {
  id: number
  text: string
  score: number
  box: Rect
  vertical?: boolean
  /** Tall text that is a rotated horizontal line, rather than upright glyphs. */
  rotation?: 90 | 270
  /** 每个字符中心相对 box.x 的横坐标（物理像素），来自 CTC 时间步；用于裁掉误识别成文字的图标 */
  cx?: number[]
}

/** 翻译后的文本块：由一行或多行 OCR 结果合并而成 */
export interface TranslatedBlock {
  key: string
  lineIds: number[]
  source: string
  translation: string
  /** 模型判断此块无需翻译（代码、URL、已是目标语言等） */
  keep?: boolean
  /** 块的语义角色，用于排版微调 */
  role?: 'title' | 'paragraph' | 'ui' | 'code' | 'caption' | 'other'
}

export type Phase = 'idle' | 'ocr' | 'translating' | 'done' | 'error'

export type TranslateEvent =
  | { type: 'ocr'; lines: OcrLine[]; ms: number }
  | { type: 'translating' }
  | { type: 'recognized'; reason: 'ocr-only' | 'same-language' }
  /** chat：模型判断截图是不是可以回复的对话（聊天、私信、评论、邮件） */
  | { type: 'lang'; code: string; name: string; chat?: boolean }
  | { type: 'block'; block: TranslatedBlock }
  | { type: 'done'; ms: number; firstTokenMs?: number; engine: string; usage?: { input: number; output: number } }
  | { type: 'error'; message: string; code?: ErrorCode }

/** config：翻译服务没配好（没填 Key、没选模型、找不到 Claude Code），界面上引导去设置 */
export type ErrorCode = 'auth' | 'config' | 'network' | 'no-text' | 'rate-limit' | 'unknown'

export interface Language {
  code: string
  name: string
  native: string
}

export const LANGUAGES: Language[] = [
  { code: 'zh-Hans', name: '简体中文', native: '简体中文' },
  { code: 'zh-Hant', name: '繁體中文', native: '繁體中文' },
  { code: 'en', name: '英语', native: 'English' },
  { code: 'ja', name: '日语', native: '日本語' },
  { code: 'ko', name: '韩语', native: '한국어' },
  { code: 'fr', name: '法语', native: 'Français' },
  { code: 'de', name: '德语', native: 'Deutsch' },
  { code: 'es', name: '西班牙语', native: 'Español' },
  { code: 'ru', name: '俄语', native: 'Русский' },
  { code: 'pt', name: '葡萄牙语', native: 'Português' },
  { code: 'it', name: '意大利语', native: 'Italiano' },
  { code: 'vi', name: '越南语', native: 'Tiếng Việt' },
  { code: 'th', name: '泰语', native: 'ไทย' },
  { code: 'ar', name: '阿拉伯语', native: 'العربية' }
]

/** 某个翻译服务的配置：Key 落盘加密，界面上为打码形式（•••• 末四位）；接口地址留空表示用默认 */
export interface ProviderConfig {
  key: string
  baseUrl: string
  model: string
  /** 界面显示用（ChatGPT 登录的账号邮箱） */
  label?: string
  /** ChatGPT 登录已失效（刷新令牌过期或被吊销）：保留登录信息以便沿用 client_id，但不再使用，等用户重新登录 */
  expired?: boolean
}

export interface Settings {
  hotkey: string
  targetLang: string
  autoTranslate: boolean
  /** 当前使用的翻译服务 */
  provider: ProviderId
  /** 各服务分别保存 Key、接口地址、模型，切换时互不影响 */
  providers: Partial<Record<ProviderId, ProviderConfig>>
  /** 自动检查并下载更新（GitHub Releases） */
  autoUpdate: boolean
  /** 回复助手：翻译完成后自动打开回复框 */
  replyAssist: boolean
  replyTone: 'auto' | 'formal' | 'casual'
  launchAtLogin: boolean
  /** 开启本地离线翻译（桌面端混元 Hy-MT3-1.8B） */
  localTranslate: boolean
  /** 用户手动导入的本地 GGUF 模型路径（为空则使用默认下载路径） */
  localModelPath: string
  /** Offline-pack vote was acknowledged by the server. */
  offlineSurveyDismissed: boolean
  /** Separate random survey ID, unrelated to translation accounts. */
  offlineSurveyId: string
  /** 显示模式：覆盖原文 / 原文下方对照 */
  displayMode: 'overlay' | 'side'
  /** 实时区域动态翻译默认展示形态：分离式悬浮字幕条 | 选区内原位覆盖 */
  liveMode: LiveDisplayMode
  /** 实时区域翻译（悬浮字幕模式）默认显示双语对照 */
  liveBilingual: boolean
  /** 实时区域翻译（悬浮字幕模式）默认译文字号（px，14~34） */
  liveFontSize: number
  /** 实时区域翻译默认开启慢速打字机防抖 */
  liveSlowTyping: boolean
  /** 翻译风格补充说明 */
  styleHint: string
  /** 保留人名、品牌、软件、游戏等专有名词原文（关闭时尽量全部翻译） */
  keepProperNouns: boolean
  firstRunDone: boolean
  /** 本机安装的标识（ChatGPT 登录要求每台设备一个固定的 ext_agent_host_id） */
  installId: string
  /** 界面语言（桌面版）：'auto' 跟随系统，或 i18n 里的某种语言 */
  uiLang: string
}

/** 更新设置用：providers 可以只改某个服务的部分字段 */
export type SettingsPatch = Omit<Partial<Settings>, 'providers'> & {
  providers?: Partial<Record<ProviderId, Partial<ProviderConfig>>>
}

export const DEFAULT_SETTINGS: Settings = {
  hotkey: 'Super+Space',
  targetLang: 'zh-Hans',
  autoTranslate: true,
  provider: 'gemini',
  providers: {},
  autoUpdate: true,
  replyAssist: true,
  replyTone: 'auto',
  launchAtLogin: false,
  localTranslate: false,
  localModelPath: '',
  offlineSurveyDismissed: false,
  offlineSurveyId: '',
  displayMode: 'overlay',
  liveMode: 'detached',
  liveBilingual: false,
  liveFontSize: 20,
  liveSlowTyping: false,
  styleHint: '',
  keepProperNouns: false,
  firstRunDone: false,
  installId: '',
  uiLang: 'auto'
}

/** 在本机找到的 OpenAI 兼容凭据（Codex 配置 / CC Switch） */
export interface OpenAISource {
  id: string
  label: string
  baseURL: string
  hasKey: boolean
  model?: string
}

/** 回复助手：渲染进程 → 主进程 */
export interface ReplyStartMsg {
  requestId: number
  text: string
  /** 译成的语言代码（回复默认取截图识别出的语言） */
  to: string
  toName?: string
  /** 用户自己的语言（界面语言）；旧版不传时用截图翻译的目标语言 */
  from?: string
  /** 互译：输入的是自己的语言就译成 to，其他语言译成自己的语言（快速输入的「自动」） */
  both?: boolean
  tone: 'auto' | 'formal' | 'casual'
  /** 屏幕上的对话文本，供模型把握语气和称呼 */
  context: string
  /** 快速输入模式 */
  quick?: boolean
}

export type ReplyEvent = { type: 'delta'; text: string } | { type: 'done'; ms: number } | { type: 'error'; message: string }

/** 模型列表里的一项（价格来自 models.dev） */
export interface ModelInfo {
  id: string
  input: number | null
  output: number | null
  vision: boolean | null
  perCall: number | null
}

export type UpdateState = { manualInstall?: boolean } & (
  | { state: 'idle' | 'checking' | 'latest' | 'disabled'; version: string; message?: string }
  | { state: 'available' | 'downloading'; version: string; next: string; percent: number }
  | { state: 'ready'; version: string; next: string }
  | { state: 'error'; version: string; message: string }
)

export interface EngineStatus {
  provider: ProviderId
  ok: boolean
  detail: string
  locked?: boolean
  local?: boolean
}

export interface LocalModelState {
  /** 内置 llama-server 推理引擎是否已就绪 */
  engineReady: boolean
  /** 模型权重文件是否已下载或导入就绪 */
  ready: boolean
  /** 推理进程当前是否驻留显存 / 内存 */
  loaded: boolean
  /** 模型总字节数 */
  totalBytes: number
  /** 已下载字节数 */
  downloadedBytes: number
  /** 0~100 */
  percent: number
  /** 当前下载速率（字节/秒） */
  speedBytesPerSec: number
  phase: 'idle' | 'downloading' | 'verifying' | 'error'
  imported?: boolean
  fileName?: string
  error?: string
}

/** 截图帧：主进程 → 遮罩窗口 */
export interface CaptureFrame {
  displayId: number
  width: number
  height: number
  scale: number
  /** RGBA 像素 */
  pixels: Uint8Array
  /** 截图时鼠标所在位置（CSS 像素，相对显示器） */
  cursor: { x: number; y: number } | null
  /** 显示器可用工作区（扣除任务栏 / Dock / 菜单栏，CSS 像素，相对显示器） */
  workArea?: Rect
  /** 可见窗口区域（物理像素，按 z 序从上到下），用于单击选中窗口 */
  windows: Rect[]
  targetLang: string
  autoTranslate: boolean
  displayMode: Settings['displayMode']
  hotkey: string
  replyAssist: boolean
  replyTone: Settings['replyTone']
  /** 连按两次快捷键：不框选，直接输入一句话翻译 */
  quick: boolean
  /** 按住空格操作完下面的软件、松开后重新截的图（保留原来的选区） */
  refresh: boolean
  /** 快捷键触发时保持 1:1 原亮度定格（暂不压暗黑膜与提示条）的毫秒数，鼠标移动或按下立即提前解除 */
  dimDelayMs?: number
}

/** 切换到快速输入翻译模式：主进程 → 遮罩窗口 */
export interface QuickOpenMsg {
  show: boolean
  cursor: { x: number; y: number } | null
  workArea?: Rect
}

/** 独立快速输入悬浮窗内部卡片布局：主进程 → quick 窗口 */
export interface QuickBoxMsg {
  cardLeft: number
  cardTop: number
  cardWidth: number
  menuUp: boolean
  menuMaxH: number
}

/** 打开/重置独立快速输入悬浮窗：主进程 → quick 窗口 */
export interface QuickShowMsg extends QuickBoxMsg {
  sessionId: number
  tone: Settings['replyTone']
}

/** 独立快速输入悬浮窗尺寸上报：quick 窗口 → 主进程 */
export interface QuickLayoutMsg {
  height: number
  menuOpen: boolean
  menuHeight: number
}

export interface PinPayload {
  /** 选区在屏幕上的位置（DIP） */
  screenRect: Rect
  /** 选区截图（物理像素 RGBA → PNG dataURL） */
  image: string
  scale: number
  lines: OcrLine[]
  blocks: TranslatedBlock[]
  /** 按 OCR 行 id 采样的颜色 */
  colors: Record<number, BlockColors>
  langName: string
  targetLang: string
  targetName: string
  /** 钉的是不翻译的原图（按着 Alt 钉的） */
  original?: boolean
}

/** 一行原文的视觉样式（从截图像素分析得到） */
export interface BlockColors {
  /** Pixel-verified safe text area in a shared vertical-text bubble. */
  textRegion?: { id: number; box: Rect; lineIds: number[] }
  bg: string
  fg: string
  bold: boolean
  /** 文字在其所在容器（按钮、标签、对话框）里是否居中 */
  center: boolean
  /** 右对齐（右侧紧贴边界、左侧空白很大，如表格里靠右的时间列） */
  right: boolean
  /** 框左右两侧连续背景的宽度（物理像素），译文可向其中扩展 */
  freeL: number
  freeR: number
  /** 逐列文字笔画的上下边界（相对框顶，物理像素；-1 表示该列无笔画） */
  inkTop: number[]
  inkBot: number[]
}

export interface TranslateRequestMsg {
  requestId: number
  displayId: number
  /** 选区（物理像素，相对显示器） */
  rect: Rect
  targetLang: string
  reuseOcr: boolean
  /** 用户主动点击翻译；仅此操作可以覆盖「只识别」设置。 */
  manual?: boolean
}

// ------------------------------------------------------------------ 实时区域动态翻译
/** 实时翻译展示形态：分离式悬浮字幕条 | 选区内原位覆盖 */
export type LiveDisplayMode = 'detached' | 'overlay'

export interface SubtitleContextEntry {
  source: string
  translation: string
}

export interface SubtitleTranslateRequest {
  items: { index: number; source: string }[]
  target: Language
  styleHint: string
  keepProperNouns?: boolean
  history?: SubtitleContextEntry[]
}

export type SubtitleStreamEvent =
  | { type: 'partial'; index: number; text: string }
  | { type: 'segment'; index: number; translation: string }

/** 从截图遮罩工具条一键切入实时区域翻译时的初始参数 */
export interface LiveStartPayload {
  displayId: number
  /** 选区在对应显示器内的 CSS 像素坐标（相对 display.bounds 左上角） */
  rect: Rect
  targetLang: string
  /** 若截图阶段已有识别/翻译结果，首帧无缝带入，零等待展示 */
  initialLines?: OcrLine[]
  initialBlocks?: TranslatedBlock[]
  initialColors?: Record<number, BlockColors>
  initialScale?: number
}

/** 实时会话状态：主进程 ⇄ 渲染窗 & 小锁控制胶囊窗 */
export interface LiveSessionState {
  sessionId: number
  /** 锁定穿透态（true = 选区与字幕 100% 鼠标穿透且正在监测；false = 解锁可拖拽/缩放监控框与独立字幕条） */
  locked: boolean
  /** 用户主动暂停抓帧与翻译 */
  paused: boolean
  mode: LiveDisplayMode
  targetLang: string
  /** 分离式字幕条是否同时显示识别原文（双语对照） */
  bilingual: boolean
  /** 分离式字幕条译文字号（px，14~32） */
  fontSize: number
  /** 慢速打字机防抖（开启后前缀增长等待从 220ms 放宽至 450ms，适配慢速复古 RPG） */
  slowTyping: boolean
  /** 监控选区在全局屏幕 DIP 坐标系中的位置 */
  region: Rect
  /** 原位覆盖模式下实际覆盖卡片在全局屏幕 DIP 坐标系中的位置（最小高度等于 region.h，长译文按原字号自动完整展开） */
  overlayRect?: Rect
  /** 分离式悬浮字幕条在全局屏幕 DIP 坐标系中的位置 */
  subtitle: Rect
  /** 当前展示窗（LiveViewWin）在全局屏幕 DIP 坐标系中的窗口 origin，供内部相对定位 */
  viewBounds: Rect
  /** 鼠标当前是否悬停在小锁控制胶囊上（锁定态下悬停即显示监控选区虚线框） */
  pillHovered: boolean
  /** 当前是否正在拖拽移动/缩放监控选区 */
  dragging: boolean
  phase: Phase
  error: string | null
}

/** 实时画面与译文推送：主进程 → LiveViewWin */
export interface LiveRenderUpdate {
  sessionId: number
  seq: number
  scale: number
  regionSize: { w: number; h: number }
  /** 原位覆盖采样颜色所需的当帧局部 RGBA（仅在完整帧触发更新时携带） */
  pixels?: Uint8Array
  pixelWidth?: number
  pixelHeight?: number
  lines: OcrLine[]
  blocks: TranslatedBlock[]
  /** 预设颜色表（如从截图首帧直接带入时使用） */
  presetColors?: Record<number, BlockColors>
  sourceText: string
  translatedText: string
  streaming: boolean
  targetLang: string
}

/** 小锁胶囊控制窗上报内部实际宽高（含语言下拉菜单展开高度） */
export interface LivePillLayoutMsg {
  width: number
  height: number
}

export type LiveDragTarget = 'region' | 'subtitle' | 'pill'
export type LiveResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export interface LivePointerBeginMsg {
  kind: 'move' | 'resize'
  target: LiveDragTarget
  edge?: LiveResizeEdge
}

export interface LiveConfigPatch {
  locked?: boolean
  paused?: boolean
  mode?: LiveDisplayMode
  targetLang?: string
  bilingual?: boolean
  fontSize?: number
  slowTyping?: boolean
}

