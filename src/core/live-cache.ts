// 块级译文缓存（桌面与安卓共用）：按住空格滚动后重新读屏、微调选区或来回切换目标语言时，
// 已经翻过的文字块直接 0ms 复用缓存译文，只把新出现的行发给大模型。
import type { OcrLine, TranslatedBlock } from '../shared/types'

export interface CachedLangMeta {
  code: string
  name: string
  chat?: boolean
}

interface Entry {
  scope: string
  lines: string[]
  translation: string
  source: string
  keep?: boolean
  role?: TranslatedBlock['role']
  lang?: CachedLangMeta
}

const LIMIT = 1200

/** 比较用：统一全角半角、空白，忽略大小写（OCR 偶尔认错大小写） */
const norm = (t: string) => t.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()

export class LiveCache {
  private scope = ''
  private entries = new Map<string, Entry>()
  /** `${scope}\0${firstLine}` → 完整缓存键集合 */
  private byFirst = new Map<string, Set<string>>()
  /** 每个 scope 最近一次识别出的源语言信息（用于全命中时恢复语言标签与回复助手判断） */
  private scopeLang = new Map<string, CachedLangMeta>()

  /** 设置当前缓存命名空间（移动端传 targetLang，桌面端可传 provider|model|targetLang|styleHint）；保留其他语言的历史缓存走 LRU 淘汰 */
  useTarget(scope: string) {
    this.scope = scope
  }

  setLang(lang: CachedLangMeta) {
    if (!this.scope) return
    this.scopeLang.delete(this.scope)
    this.scopeLang.set(this.scope, lang)
    while (this.scopeLang.size > 32) {
      const oldest = this.scopeLang.keys().next().value as string
      this.scopeLang.delete(oldest)
    }
  }

  add(lines: OcrLine[], b: TranslatedBlock, lang?: CachedLangMeta) {
    if (!this.scope || !b.lineIds.length) return
    const lineMap = new Map(lines.map((l) => [l.id, l]))
    const picked = b.lineIds.map((id) => lineMap.get(id))
    // 低置信度行（模型靠看图补全的 ⟨?⟩）不按残缺 OCR 文本写入缓存，避免误命中其他图片
    if (picked.some((l) => !l || l.score < 0.5 || !l.text.trim())) return
    const texts = picked.map((l) => norm(l!.text))
    if (texts.some((t) => !t)) return
    if (lang) this.setLang(lang)
    const effectiveLang = lang ?? this.scopeLang.get(this.scope)
    const key = `${this.scope}\u0000${texts.join('\n')}`
    this.entries.delete(key)
    this.entries.set(key, {
      scope: this.scope,
      lines: texts,
      translation: b.translation,
      source: b.source,
      keep: b.keep,
      role: b.role,
      lang: effectiveLang
    })
    const firstKey = `${this.scope}\u0000${texts[0]}`
    let set = this.byFirst.get(firstKey)
    if (!set) this.byFirst.set(firstKey, (set = new Set()))
    set.add(key)
    while (this.entries.size > LIMIT) {
      const old = this.entries.keys().next().value as string
      const e = this.entries.get(old)!
      this.entries.delete(old)
      const fk = `${e.scope}\u0000${e.lines[0]}`
      const s = this.byFirst.get(fk)
      if (s) {
        s.delete(old)
        if (!s.size) this.byFirst.delete(fk)
      }
    }
  }

  /** 新屏幕的行（按阅读顺序排好）里能直接套用缓存的块、剩余未命中行、以及源语言信息 */
  match(lines: OcrLine[], frame: number): { blocks: TranslatedBlock[]; rest: OcrLine[]; lang?: CachedLangMeta } {
    if (!this.scope || !lines.length) return { blocks: [], rest: lines }
    const ns = lines.map((l) => (l.score >= 0.5 && l.text.trim() ? norm(l.text) : ''))
    const used = new Uint8Array(lines.length)
    const blocks: TranslatedBlock[] = []
    let hitLang: CachedLangMeta | undefined
    for (let i = 0; i < lines.length; i++) {
      if (used[i] || !ns[i]) continue
      const keys = this.byFirst.get(`${this.scope}\u0000${ns[i]}`)
      if (!keys?.size) continue
      const cands = [...keys]
        .map((k) => this.entries.get(k))
        .filter((e): e is Entry => !!e)
        .sort((a, b) => b.lines.length - a.lines.length)
      for (const e of cands) {
        const n = e.lines.length
        if (i + n > lines.length) continue
        let ok = true
        for (let j = 0; j < n; j++) {
          if (used[i + j] || !ns[i + j] || ns[i + j] !== e.lines[j]) {
            ok = false
            break
          }
        }
        if (!ok) continue
        const ids = lines.slice(i, i + n).map((l) => l.id)
        for (let j = 0; j < n; j++) used[i + j] = 1
        blocks.push({
          key: `c${frame}-${ids.join('-')}`,
          lineIds: ids,
          source: e.source,
          translation: e.translation,
          keep: e.keep,
          role: e.role
        })
        if (!hitLang && e.lang) hitLang = e.lang
        // 命中项移到 LRU 队尾
        const key = `${e.scope}\u0000${e.lines.join('\n')}`
        this.entries.delete(key)
        this.entries.set(key, e)
        break
      }
    }
    return {
      blocks,
      rest: lines.filter((_, i) => !used[i]),
      lang: hitLang ?? (blocks.length ? this.scopeLang.get(this.scope) : undefined)
    }
  }

  clear() {
    this.entries.clear()
    this.byFirst.clear()
    this.scopeLang.clear()
  }
}
