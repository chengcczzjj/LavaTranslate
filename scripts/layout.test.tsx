import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { BlockColors, OcrLine, TranslatedBlock } from '../src/shared/types'
import { sampleColors } from '../src/renderer/src/lib/colors'
import { layoutBlocks } from '../src/renderer/src/lib/layout'
import { breakLines, fontOf, measure, tokenize, type Slot } from '../src/renderer/src/lib/fit'
import { TranslationLayer } from '../src/renderer/src/components/TranslationLayer'
import { runBubbleLayoutTests } from './bubble-layout.test'
import { runMultilingualLayoutTests } from './multilingual-layout.test'

function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message) }
const overlap = (a: Slot, b: Slot) => a.x < b.x + b.w - 0.01 && a.x + a.w > b.x + 0.01 && a.y < b.y + b.h - 0.01 && a.y + a.h > b.y + 0.01
const line = (id: number, text: string, x: number, y: number, w: number, h: number): OcrLine => ({ id, text, box: { x, y, w, h }, score: 0.99 })
const block = (key: string, ids: number[], translation: string, role: TranslatedBlock['role'] = 'title', keep = false): TranslatedBlock => ({ key, lineIds: ids, source: '', translation, role, keep })
const style = (patch: Partial<BlockColors> = {}): BlockColors => ({ bg: '#ffffff', fg: '#20232b', bold: false, center: false, right: false, freeL: 0, freeR: 1000, inkTop: [], inkBot: [], ...patch })
interface Case { name: string; lines: OcrLine[]; blocks: TranslatedBlock[]; colors?: Record<number, BlockColors>; lang?: string; truncated?: boolean }
const mixedLines = [line(1, 'Big title', 24, 38, 220, 58), line(2, 'Small label', 270, 39, 100, 12), line(3, 'Following paragraph stays here', 24, 114, 480, 20)]
const cases: Case[] = [
  { name: '大标题旁的小字位于顶部，像素探针可能漏掉', lines: mixedLines, blocks: [block('title', [1], '复杂截图中的标题排版保护'), block('keep', [2], 'Small label', 'caption', true), block('body', [3], '下方正文保持自己的位置', 'paragraph')], truncated: false },
  { name: '极长标题：省略显示，完整译文保留', lines: mixedLines, blocks: [block('title', [1], '这是非常长的标题，需要在空间不足时保护旁边和下方文字的位置。'.repeat(12))], truncated: true },
  { name: '相邻两列同时扩展，后到的译文避让先到的', lines: [line(1, 'Left', 24, 40, 90, 30), line(2, 'Right', 260, 40, 100, 16), line(3, 'Next row', 24, 126, 480, 20)], blocks: [block('left', [1], '左边标题变长之后需要换行'), block('right', [2], '右侧小字也需要翻译并保持位置', 'caption')] },
  { name: '多行段落，右侧侧栏不被遮盖', lines: [line(1, 'A paragraph wraps', 24, 30, 260, 20), line(2, 'across these lines.', 24, 58, 210, 20), line(3, 'Sidebar', 320, 34, 150, 14), line(4, 'Another section', 24, 122, 400, 20)], blocks: [block('p', [1, 2], '这是跨越多行的正文，翻译后需要根据段落本身的范围排版，而且不能进入旁边侧栏。', 'paragraph'), block('side', [3], '独立的小字侧栏', 'caption')] },
  { name: '靠右标题保持右对齐并避开屏幕边缘', lines: [line(1, 'Right title', 350, 38, 168, 44), line(2, 'Left label', 20, 40, 120, 16)], blocks: [block('right', [1], '靠右显示的较长标题')], colors: { 1: style({ right: true, freeL: 800, freeR: 0 }), 2: style() } },
  { name: '居中标题与两侧小字保持间距', lines: [line(1, 'Centered', 170, 38, 180, 44), line(2, 'Left', 24, 40, 90, 14), line(3, 'Right', 420, 40, 100, 14)], blocks: [block('center', [1], '这个较长标题居中显示')], colors: { 1: style({ center: true, freeL: 600, freeR: 600 }), 2: style(), 3: style() } },
  { name: 'OCR 框轻微交叠，背景补丁保护旁边的小字', lines: [line(1, 'Wide title', 24, 38, 250, 58), line(2, 'Tiny', 268, 40, 90, 12)], blocks: [block('title', [1], '标题背景不能涂掉小字')] },
  { name: '紧贴底边的超长翻译与长网址', lines: [line(1, 'Bottom', 24, 142, 170, 22), line(2, 'Keep', 210, 142, 80, 18)], blocks: [block('bottom', [1], 'https://example.com/an/extremely/long/path/that/will/not/fit/inside/this/label'.repeat(5), 'ui')], lang: 'en', truncated: true },
  { name: '保留列表符号', lines: [line(1, '•', 20, 40, 10, 20), line(2, 'List item', 38, 40, 220, 20)], blocks: [block('list', [1, 2], '• 需要保留列表前面的符号', 'paragraph')] },
  { name: '保留下拉箭头，不能用无限宽兜底覆盖它', lines: [{ ...line(1, 'Save ▼', 24, 40, 74, 24), cx: [5, 15, 25, 35, 47, 65] }, line(2, 'Next', 110, 40, 80, 22)], blocks: [{ ...block('icon', [1], '保存这个菜单项目的所有修改', 'ui'), source: 'Save' }] },
  { name: '竖排文字', lines: [{ ...line(1, '縦書き', 24, 20, 30, 130), vertical: true }, line(2, '旁边', 64, 24, 60, 18)], blocks: [block('vertical', [1], '竖排文字')] },
  { name: '漫画多列竖排，从右往左，长短列共享译文', lines: [{ ...line(1, '金木犀ね', 420, 20, 30, 65), vertical: true }, { ...line(2, 'もうすっかり秋だし', 380, 20, 30, 140), vertical: true }, { ...line(3, '別の吹き出し', 220, 20, 32, 130), vertical: true }], blocks: [block('bubble', [2, 1], '是桂花呢，已经完全入秋了。', 'paragraph')] },
  { name: '竖排韩文和全角标点', lines: [{ ...line(1, '縦書き', 70, 20, 30, 130), vertical: true }, { ...line(2, '縦書き', 30, 20, 30, 130), vertical: true }], blocks: [block('ko', [1, 2], '「세로쓰기」문장입니다。')], lang: 'ko' },
  { name: '竖排超长译文有最小字号并截断', lines: [{ ...line(1, '縦書き', 24, 20, 30, 130), vertical: true }], blocks: [block('long-vertical', [1], '很长的竖排文字，'.repeat(40))], truncated: true },
  { name: '竖排日文译成英文，整行顺时针旋转 90 度', lines: [{ ...line(1, '金木犀ね', 70, 20, 30, 90), vertical: true }, { ...line(2, 'もう秋', 30, 20, 30, 130), vertical: true }], blocks: [block('en-bubble', [1, 2], 'Sweet osmanthus. Autumn is here.')], lang: 'en' },
  { name: '旋转英文书脊保持整行旋转', lines: [{ ...line(1, 'BOOK TITLE', 24, 20, 30, 130), vertical: true, rotation: 270 }], blocks: [block('spine', [1], 'Book title')], lang: 'en' },
  { name: '截图真实比例：竖排检测框外扩后重叠', lines: [{ ...line(1, '金木犀ね', 335.95, 54.95, 26.15, 77.65), vertical: true }, { ...line(2, 'もうすっかり秋だし', 315.45, 55.45, 23.1, 112), vertical: true }], blocks: [block('overlap-bubble', [1, 2], '是桂花呢，已经完全入秋了。', 'paragraph')] }
]

function scaled(c: Case, scale: number) {
  const lines = c.lines.map((l) => ({ ...l, box: { x: l.box.x * scale, y: l.box.y * scale, w: l.box.w * scale, h: l.box.h * scale }, cx: l.cx?.map((v) => v * scale) }))
  const colors = Object.fromEntries(lines.map((l) => {
    const s = c.colors?.[l.id] ?? style()
    return [l.id, { ...s, freeL: s.freeL * scale, freeR: s.freeR * scale }]
  }))
  return { lines, colors }
}

function check(c: Case, scale: number) {
  const { lines, colors } = scaled(c, scale)
  const layouts = layoutBlocks(c.blocks, lines, colors, scale, 540, 170, c.lang ?? 'zh-Hans')
  assert(layouts.length === c.blocks.filter((b) => !b.keep).length, `${c.name}: translation disappeared at scale ${scale}`)
  for (const [i, layout] of layouts.entries()) {
    const b = c.blocks.find((b) => b.key === layout.key)!
    assert(layout.fullText === b.translation, `${c.name}: full translation was lost`)
    const foreign = c.lines.filter((l) => !b.lineIds.includes(l.id))
    const textPieces = layout.pieces.filter((p) => p.text)
    for (const [j, p] of textPieces.entries()) {
      assert(p.x >= 0 && p.y >= 0 && p.x + p.w <= 540.01 && p.y + p.h <= 170.01, `${c.name}: outside image`)
      assert(!foreign.some((l) => overlap(p, l.box)), `${c.name}: text covers a neighboring OCR line`)
      assert(!textPieces.slice(0, j).some((q) => overlap(p, q)), `${c.name}: own lines overlap`)
      if (!p.vertical) assert(measure(fontOf(layout.weight, layout.fontSize, layout.family), p.text) <= (p.sideways ? p.h : p.w) + 0.01, `${c.name}: glyph width exceeds assigned width`)
      else assert([...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(p.text)].length * layout.fontSize <= p.h, `${c.name}: vertical glyphs exceed column`)
    }
    for (const p of layout.patches) {
      assert(!foreign.some((l) => overlap(p, l.box)), `${c.name}: patch erases a neighboring OCR line`)
      for (const earlier of layouts.slice(0, i)) assert(!earlier.pieces.filter((q) => q.text).some((q) => overlap(p, q)), `${c.name}: patch covers earlier translation`)
    }
    for (const earlier of layouts.slice(0, i)) assert(!textPieces.some((p) => earlier.pieces.filter((q) => q.text).some((q) => overlap(p, q))), `${c.name}: translated blocks overlap`)
  }
  if (c.truncated !== undefined) assert(layouts[0].truncated === c.truncated, `${c.name}: unexpected truncation at scale ${scale}`)
  if (layouts[0].truncated) assert(layouts[0].pieces.some((p) => p.text.endsWith('…')), `${c.name}: missing ellipsis`)
  return layouts
}

function runCardAlignmentTests() {
  let count = 0
  // Defense Layer 2 (no pixel ink data): tight vertical neighbor must never push subtitle's first line to the middle of the card
  for (const keepTitle of [false, true]) {
    const tightLines = [
      line(1, 'Your plan: Google AI Ultra', 30, 20, 138, 19),
      line(2, "You're subscribed to Google AI's top plan.", 30, 40, 220, 18)
    ]
    const tightColors = { 1: style({ freeL: 16, freeR: 300 }), 2: style({ freeL: 16, freeR: 220 }) }
    const tightBlocks = [
      block('plan-title', [1], keepTitle ? 'Your plan: Google AI Ultra' : '您的方案：Google AI Ultra', 'ui', keepTitle),
      block('plan-sub', [2], '您已订阅 Google AI 的顶级方案。', 'caption')
    ]
    const res = layoutBlocks(tightBlocks, tightLines, tightColors, 1, 520, 100, 'zh-Hans')
    assert(res.length === (keepTitle ? 1 : 2), 'tight card title must not vanish above a wider subtitle')
    const sub = res.find((l) => l.key === 'plan-sub')!
    const subText = sub.pieces.filter((p) => p.text)
    assert(subText.length >= 1 && Math.abs(subText[0].x - 30) < 1, `subtitle shifted horizontally to x=${subText[0]?.x}`)
    count++
  }

  // Defense Layer 1 + 2 (real Chromium Canvas + sampleColors + DB-unclipped overlapping OCR boxes across 5 DPI scales)
  const buildCardFixture = (scale: number) => {
    const W = 520, H = 310
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(W * scale)
    canvas.height = Math.round(H * scale)
    const ctx = canvas.getContext('2d')!
    ctx.scale(scale, scale)
    ctx.fillStyle = '#f9f9f9'
    ctx.fillRect(0, 0, W, H)

    const drawCard = (y: number, h: number) => {
      ctx.fillStyle = '#f9f9f9'
      ctx.strokeStyle = '#e4e4e7'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.roundRect(20, y, 480, h, 8)
      ctx.fill()
      ctx.stroke()
    }
    drawCard(28, 54)
    drawCard(114, 78)
    drawCard(224, 52)

    // Toggle switch on right of Credits card
    ctx.fillStyle = '#0b79d0'
    ctx.beginPath()
    ctx.roundRect(446, 132, 34, 18, 9)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.arc(471, 141, 7, 0, Math.PI * 2)
    ctx.fill()

    // Bordered input box on right of API Key card
    ctx.fillStyle = '#ffffff'
    ctx.strokeStyle = '#dcdce0'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.roundRect(310, 236, 172, 28, 5)
    ctx.fill()
    ctx.stroke()

    type Spec = { id: number; text: string; x: number; y: number; font: string; color: string; dd?: number; dst: string; role: TranslatedBlock['role'] }
    const specs: Spec[] = [
      { id: 1, text: 'Plan', x: 20, y: 8, font: '500 13px sans-serif', color: '#20232b', dst: '方案', role: 'title' },
      { id: 2, text: 'Your plan: Google AI Ultra', x: 31, y: 38, font: '600 13px sans-serif', color: '#18181c', dst: '您的方案：Google AI Ultra', role: 'ui' },
      { id: 3, text: "You're subscribed to Google AI's top plan.", x: 31, y: 56, font: '400 12px sans-serif', color: '#71717a', dst: '您已订阅 Google AI 的顶级方案。', role: 'caption' },
      { id: 4, text: 'Model Credits', x: 20, y: 94, font: '500 13px sans-serif', color: '#20232b', dst: '模型额度', role: 'title' },
      { id: 5, text: 'Enable AI credit overages', x: 31, y: 124, font: '600 13px sans-serif', color: '#18181c', dst: '开启 AI 额度超额使用', role: 'ui' },
      { id: 6, text: 'When enabled, Antigravity will use your AI credits to fulfill', x: 31, y: 143, font: '400 12px sans-serif', color: '#71717a', dst: '开启后，当您的模型配额用尽时，Antigravity 将使用您的 AI 额度来满足模型请求。Antigravity 会始终先使用您的模型配额，再使用 AI 额度。', role: 'paragraph' },
      { id: 7, text: 'model requests. Antigravity always uses model quota first.', x: 31, y: 160, font: '400 12px sans-serif', color: '#71717a', dst: '', role: 'paragraph' },
      { id: 8, text: 'API Key', x: 20, y: 204, font: '500 13px sans-serif', color: '#20232b', dst: 'API 密钥', role: 'title' },
      { id: 9, text: 'Gemini API Key', x: 31, y: 243, font: '500 13px sans-serif', color: '#18181c', dst: 'Gemini API 密钥', role: 'ui' },
      { id: 10, text: 'Enter API key', x: 320, y: 243, font: '400 13px sans-serif', color: '#b0b0b6', dd: 11, dst: '输入 API 密钥', role: 'ui' }
    ]

    ctx.textBaseline = 'top'
    const ocrLines: OcrLine[] = specs.map((s) => {
      ctx.font = s.font
      ctx.fillStyle = s.color
      ctx.fillText(s.text, s.x, s.y)
      const tw = ctx.measureText(s.text).width
      const th = 14
      // Realistic DB unclip expansion: longer lines expand more than short words like "Plan"; input box clips its borders
      const dd = s.dd ?? Math.min(7.5, (tw * th * 1.4) / (2 * (tw + th)))
      const rx = Math.max(0, (s.x - dd) * scale)
      const ry = Math.max(0, (s.y - dd * 0.85) * scale)
      const rw = (tw + dd * 2) * scale
      const rh = (th + dd * 1.75) * scale
      const step = tw / Math.max(1, s.text.length)
      const cx = [...s.text].map((_, idx) => (dd + (idx + 0.5) * step) * scale)
      return { id: s.id, text: s.text, score: 0.98, box: { x: rx, y: ry, w: rw, h: rh }, cx }
    })

    const px = new Uint8Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data)
    const colors: Record<number, BlockColors> = Object.fromEntries(
      ocrLines.map((l) => [l.id, sampleColors(px, canvas.width, canvas.height, l.box, l.box.h)])
    )
    const blocks: TranslatedBlock[] = [
      { key: 'sec-plan', lineIds: [1], source: 'Plan', translation: '方案', role: 'title' },
      { key: 'plan-title', lineIds: [2], source: 'Your plan: Google AI Ultra', translation: '您的方案：Google AI Ultra', role: 'ui' },
      { key: 'plan-sub', lineIds: [3], source: "You're subscribed to Google AI's top plan.", translation: '您已订阅 Google AI 的顶级方案。', role: 'caption' },
      { key: 'sec-credits', lineIds: [4], source: 'Model Credits', translation: '模型额度', role: 'title' },
      { key: 'cred-title', lineIds: [5], source: 'Enable AI credit overages', translation: '开启 AI 额度超额使用', role: 'ui' },
      { key: 'cred-body', lineIds: [6, 7], source: specs[5].text + ' ' + specs[6].text, translation: specs[5].dst, role: 'paragraph' },
      { key: 'sec-api', lineIds: [8], source: 'API Key', translation: 'API 密钥', role: 'title' },
      { key: 'api-label', lineIds: [9], source: 'Gemini API Key', translation: 'Gemini API 密钥', role: 'ui' },
      { key: 'api-input', lineIds: [10], source: 'Enter API key', translation: '输入 API 密钥', role: 'ui' }
    ]
    return { canvas, W, H, ocrLines, colors, blocks }
  }

  for (const scale of [1, 1.25, 1.5, 2, 3]) {
    const { W, H, ocrLines, colors, blocks } = buildCardFixture(scale)
    // Confirm the fixture genuinely reproduces overlapping DB-unclipped OCR boxes between title and subtitle
    assert(ocrLines[1].box.y + ocrLines[1].box.h > ocrLines[2].box.y, 'fixture must exercise overlapping vertical OCR boxes')
    assert(ocrLines[4].box.y + ocrLines[4].box.h > ocrLines[5].box.y, 'credits fixture must exercise overlapping vertical OCR boxes')

    const layouts = layoutBlocks(blocks, ocrLines, colors, scale, W, H, 'zh-Hans')
    assert(layouts.length === blocks.length, `card block vanished at scale ${scale}: got ${layouts.length}/${blocks.length}`)
    const byKey = new Map(layouts.map((l) => [l.key, l]))

    const secXs = ['sec-plan', 'sec-credits', 'sec-api'].map((k) => byKey.get(k)!.pieces.find((p) => p.text)!.x)
    assert(Math.max(...secXs) - Math.min(...secXs) <= 2, `section headings jittered horizontally at scale ${scale}: ${JSON.stringify(secXs)}`)

    const planTitleX = byKey.get('plan-title')!.pieces.find((p) => p.text)!.x
    const planSubX = byKey.get('plan-sub')!.pieces.find((p) => p.text)!.x
    assert(Math.abs(planTitleX - planSubX) <= 2, `plan subtitle shifted away from left margin at scale ${scale}: title=${planTitleX}, sub=${planSubX}`)

    const credTitleX = byKey.get('cred-title')!.pieces.find((p) => p.text)!.x
    const credLines = byKey.get('cred-body')!.pieces.filter((p) => p.text)
    assert(credLines.length >= 2, 'credits body should wrap across at least 2 lines')
    for (const [idx, p] of credLines.entries()) {
      assert(Math.abs(p.x - credTitleX) <= 2, `credits body line ${idx} indented/centered weirdly at scale ${scale}: x=${p.x}, title=${credTitleX}`)
      assert(p.x + p.w <= 445, `credits body crossed into right toggle switch at scale ${scale}`)
    }

    const apiLabel = byKey.get('api-label')!
    const apiInput = byKey.get('api-input')!
    assert(Math.abs(apiInput.fontSize - apiLabel.fontSize) <= 2.5, `bordered placeholder font blew up at scale ${scale}: input=${apiInput.fontSize}, label=${apiLabel.fontSize}`)
    const inputPiece = apiInput.pieces.find((p) => p.text)!
    assert(inputPiece.x >= 314 && inputPiece.x <= 326, `input placeholder misaligned against input border at scale ${scale}: x=${inputPiece.x}`)
    count++
  }

  const demo = buildCardFixture(2)
  const host = document.createElement('section')
  host.style.cssText = 'margin-top:20px'
  document.body.append(host)
  flushSync(() => createRoot(host).render(<>
    <h3>卡片紧邻标题与正文左对齐 · 输入框低对比度占位符回归</h3>
    <div style={{ position: 'relative', width: demo.W, height: demo.H }}>
      <img src={demo.canvas.toDataURL()} width={demo.W} height={demo.H} />
      <TranslationLayer lines={demo.ocrLines} blocks={demo.blocks} colors={demo.colors} scale={2} width={demo.W} height={demo.H} targetLang="zh-Hans" peek={false} pending={null} />
    </div>
  </>))

  return { cases: count, passed: 'UI cards: overlapping DB-unclipped title/body boxes stay translated & left-aligned, section headings share exact left margin, and bordered placeholder keeps normal font size × 5 scales' }
}

Object.assign(window, { runLayoutTests() {
  const passed: string[] = []
  for (const c of cases) {
    for (const scale of [1, 1.25, 1.5, 2, 3]) check(c, scale)
    passed.push(c.name + ' × 5 scales')
  }
  const titleCase = check(cases[0], 1)
  assert(titleCase.find((l) => l.key === 'body')?.pieces.find((p) => p.text)?.x === 24, 'title padding shifted the next paragraph')
  const font = '400 16px sans-serif'
  assert(breakLines(['中'], font, () => 1, 1) === null, 'single glyph must not overflow')
  assert(breakLines(['translation'], font, () => 3, 3, () => 'hyphen') === null, 'hyphen prefix must fit')
  assert(breakLines(['abc'], font, () => 0, 4) === null, 'zero width must fail')
  assert(breakLines(['abc'], font, () => 1, Infinity, () => 'skip') === null, 'infinite skip must fail')
  const emoji = '👨‍👩‍👧‍👦'
  assert(breakLines([emoji + emoji], font, () => measure(font, emoji) + 0.01, 2)?.join('') === emoji + emoji, 'graphemes must stay whole')
  const units = tokenize('中文（括号）与 English words')
  assert(breakLines(units, font, () => 500, 1)?.join('') === '中文（括号）与 English words', 'ordinary wrapping preserves text')
  passed.push('narrow glyph / hyphen / zero width / finite skip / grapheme / normal text')

  // 已到达的块不因后续块流入而重新跳动；keep/待翻译原文同样作为障碍。
  const c = cases[2], data = scaled(c, 1)
  const initial = layoutBlocks(c.blocks.slice(0, 1), data.lines, data.colors, 1, 540, 170, 'zh-Hans')
  const complete = check(c, 1)
  assert(JSON.stringify(initial[0]) === JSON.stringify(complete[0]), 'streaming shifted an earlier block')
  check({ ...c, blocks: [...c.blocks].reverse() }, 1)
  passed.push('streaming stability and reversed arrival order')
  const vertical = check(cases[11], 1)[0]
  const columns = vertical.pieces.filter((p) => p.text)
  assert(columns.length === 2 && columns[0].x > columns[1].x, 'vertical paragraph must flow right-to-left')
  assert(columns.map((p) => p.text).join('') === cases[11].blocks[0].translation, 'vertical paragraph lost or reordered characters')
  assert(vertical.fontSize < 30, 'vertical font size must use column width, not height')
  const english = check(cases[14], 1)[0]
  assert(english.pieces.filter((p) => p.text).every((p) => p.sideways === 'sideways-rl'), 'English must stay rotated even without bubble geometry')
  const ordinary = check({ name: 'ordinary horizontal English', lines: [line(1, '原来横排的文字', 20, 20, 250, 24)], blocks: [block('horizontal-en', [1], 'Ordinary horizontal text')], lang: 'en' }, 1)
  assert(ordinary[0].pieces.every((p) => !p.sideways && !p.vertical), 'horizontal source text must remain horizontal')
  const trailingEmoji = check({
    name: 'left-column line with trailing emoji keeps left alignment',
    lines: [line(1, 'マダム・ヘルタ / The Herta', 97, 40, 275, 24), line(2, 'Honkai: Star Rail 崩壊：スターレイル', 97, 72, 374, 22)],
    blocks: [block('herta', [1], '黑塔夫人 / 大黑塔', 'paragraph'), block('hsr', [2], '崩坏：星穹铁道 崩坏：星穹铁道', 'paragraph')],
    colors: { 1: style({ right: true, freeL: 97, freeR: 3 }), 2: style({ freeL: 97, freeR: 160 }) }
  }, 1)
  assert(trailingEmoji.find((l) => l.key === 'herta')?.align === 'left', 'left-column line with trailing emoji must stay left-aligned')

  const container = document.createElement('div')
  document.body.style.cssText = 'margin:20px;background:#eef0f4;font:14px sans-serif;color:#252a35'
  document.body.append(container)
  flushSync(() => createRoot(container).render(<>
    <h2>截图翻译排版回归 · 真实 Chromium 字体与共享组件</h2>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 540px)', gap: 18 }}>
      {cases.map((c) => {
        const { lines, colors } = scaled(c, 1)
        return <section key={c.name}><div style={{ marginBottom: 8 }}>{c.name}</div>
          <div style={{ width: 540, height: 170, background: 'white', position: 'relative', border: '1px solid #d2d5dc' }}>
            {lines.map((l) => <div key={l.id} style={{ position: 'absolute', left: l.box.x, top: l.box.y, width: l.box.w, height: l.box.h, lineHeight: `${l.vertical ? l.box.w : l.box.h}px`, fontSize: Math.max(8, (l.vertical ? l.box.w : l.box.h) * 0.7), writingMode: l.vertical ? 'vertical-rl' : undefined, whiteSpace: 'nowrap', overflow: 'hidden' }}>{l.text}</div>)}
            <TranslationLayer lines={lines} blocks={c.blocks} colors={colors} scale={1} width={540} height={170} targetLang={c.lang ?? 'zh-Hans'} peek={false} pending={null} />
          </div>
        </section>
      })}
    </div>
  </>))
  const truncated = document.querySelector('[data-block="title"][title]')
  assert(truncated?.getAttribute('title') === cases[1].blocks[0].translation, 'truncated block exposes full translation on hover')
  const card = runCardAlignmentTests()
  passed.push(card.passed)
  const bubble = runBubbleLayoutTests()
  passed.push(bubble.passed)
  const multilingual = runMultilingualLayoutTests()
  passed.push(multilingual.passed)
  for (const element of document.querySelectorAll<HTMLElement>('.tl-line')) {
    const computed = getComputedStyle(element)
    if (computed.writingMode === 'horizontal-tb') {
      const range = document.createRange()
      range.selectNodeContents(element)
      const box = element.getBoundingClientRect()
      for (const r of range.getClientRects()) {
        // Range height includes fallback-font leading, not just painted ink.
        // The English bubble font is checked in both axes; other scripts keep
        // their existing ink-height-based layout and are checked for width.
        assert(r.left >= box.left - 1 && r.right <= box.right + 1 &&
          (!element.closest('#bubble-regression') || (r.top >= box.top - 1 && r.bottom <= box.bottom + 1)),
          `rendered horizontal text is clipped: ${element.textContent}; line=${JSON.stringify(box.toJSON())}; text=${JSON.stringify(r.toJSON())}; font=${computed.font}`)
      }
      continue
    }
    assert(element.scrollHeight <= element.clientHeight + 1, 'rendered vertical text is clipped along the column')
    assert(element.scrollWidth <= element.clientWidth + 1, 'rendered vertical text is clipped across the column')
    assert(Math.abs(parseFloat(computed.lineHeight) - parseFloat(computed.width)) < 0.05, 'vertical line height must use column width')
  }
  return { status: 'passed', layoutCases: cases.length * 5 + 2 + card.cases + bubble.cases + multilingual.cases, regionSamplingMs: bubble.timing, multilingual: multilingual.metrics, passed }
} })
