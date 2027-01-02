import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { stripTypeScriptTypes } from 'node:module'
import { matchesTargetLanguage } from '../src/main/ocr-language.ts'
import { cornerColors, coverColor, darkPage, fillPixels, inkPaint, joinRows, readable, veiled, veilFor } from '../src/mobile/src/overlay/see-through.ts'

test('skip aligned OCR locally, preserving mixed languages and Chinese script conversion', async () => {
  for (const [target, texts, expected] of [
    ['zh-Hans', ['退出', '这是已经识别出来的中文。', '2026'], true],
    ['zh-Hant', ['你好', '這行文字已經是繁體中文。'], true],
    ['zh-Hans', ['這行文字已經是繁體中文。'], false],
    ['zh-Hant', ['这行文字是简体中文。'], false],
    ['zh-Hans', ['日本語の文章です。'], false],
    ['zh-Hans', ['设置', 'Open the settings'], false],
    ['zh-Hans', ['本地识别 OCR 文字，第 10 行。', '在 Windows 11 上按 Ctrl+C。', 'API'], true],
    ['zh-Hant', ['取得 API 金鑰，再按 Ctrl+C 複製。'], true],
    ['zh-Hans', ['设置', 'SAVE CHANGES'], false],
    ['zh-Hans', ['中文和 English text'], false],
    ['ja', ['日本語の文章です。'], true],
    ['en', ['This is an English sentence.', '42'], true],
    ['en', ['This is an English sentence.', 'Enregistrer les modifications'], false],
    ['fr', ['Enregistrer les modifications'], true]
  ]) {
    assert.equal(await matchesTargetLanguage(texts.map((text) => ({ text, score: 0.99 })), target), expected, target + ' / ' + texts.join(' / '))
  }
})

test('unreliable, empty and vertical OCR never bypasses image translation as already Chinese', async () => {
  for (const lines of [
    [], [{ text: '', score: 0 }], [{ text: '名：', score: 0.502 }],
    [{ text: '和', score: 0.99, vertical: true }],
    [{ text: '你好', score: 0.99 }, { text: '', score: 0 }]
  ]) assert.equal(await matchesTargetLanguage(lines, 'zh-Hans'), false)
})

const source = readFileSync(new URL('../src/main/capture-geometry.ts', import.meta.url), 'utf8')
const js = stripTypeScriptTypes(source)
const { windowOnCapture } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)

test('Windows physical coordinates stay unchanged at 150% desktop scaling', () => {
  assert.deepEqual(windowOnCapture(
    { x: 1950, y: 100, w: 900, h: 600 }, { x: 1920, y: 0, w: 2560, h: 1440 }, { width: 2560, height: 1440 }
  ), { x: 30, y: 100, w: 900, h: 600 })
})
test('Retina window points become physical image pixels', () => {
  assert.deepEqual(windowOnCapture(
    { x: 100, y: 80, w: 800, h: 500 }, { x: 0, y: 0, w: 1512, h: 982 }, { width: 3024, height: 1964 }
  ), { x: 200, y: 160, w: 1600, h: 1000 })
})
test('a window spanning a left-hand Retina monitor is clipped before scaling', () => {
  assert.deepEqual(windowOnCapture(
    { x: -200, y: 100, w: 500, h: 400 }, { x: -1440, y: 0, w: 1440, h: 900 }, { width: 2880, height: 1800 }
  ), { x: 2480, y: 200, w: 400, h: 800 })
})
test('each monitor uses its own capture scale in a mixed-DPI setup', () => {
  const window = { x: 1400, y: 200, w: 400, h: 300 }
  assert.deepEqual(windowOnCapture(window, { x: 0, y: 0, w: 1512, h: 982 }, { width: 3024, height: 1964 }),
    { x: 2800, y: 400, w: 224, h: 600 })
  assert.deepEqual(windowOnCapture(window, { x: 1512, y: 0, w: 1920, h: 1080 }, { width: 1920, height: 1080 }),
    { x: 0, y: 200, w: 288, h: 300 })
})
test('non-overlapping and invalid monitor rectangles are ignored', () => {
  const monitor = { x: 0, y: 0, w: 1440, h: 900 }
  const image = { width: 2880, height: 1800 }
  assert.equal(windowOnCapture({ x: 1500, y: 0, w: 600, h: 400 }, monitor, image), null)
  assert.equal(windowOnCapture({ x: 0, y: 0, w: 600, h: 400 }, { ...monitor, w: 0 }, image), null)
})

test('desktop and mobile translation pipelines pass complete OCR line sets without partial LiveCache splicing', () => {
  const mainSrc = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  const mobileSrc = readFileSync(new URL('../src/mobile/src/overlay/MobileOverlay.tsx', import.meta.url), 'utf8')
  assert.equal(/LiveCache|live-cache|liveCache/.test(mainSrc), false, 'desktop main pipeline must not splice partial cached blocks')
  assert.equal(/LiveCache|live-cache|liveCache/.test(mobileSrc), false, 'mobile overlay pipeline must not splice partial cached blocks')
})

// 安卓译文窗口只有 80% 不透明（再高系统就不让触摸穿过），原文会透出两成；see-through.ts 负责抵消
test('Android see-through patches hide the original text at the window opacity limit', () => {
  const W = 60
  const H = 20
  const ALPHA = 0.8
  const page = (bg, ink) => {
    const px = new Uint8Array(W * H * 4)
    for (let i = 0; i < W * H; i++) px.set([...(i % 5 < 2 ? ink : bg), 255], i * 4)
    return px
  }
  const rect = { x: 0, y: 0, w: W, h: H }
  // 最后一列：译文底色和旁边的页面最多差多少。页面底色要正好一样；纯蓝按钮上的白字，红色最低只能到 51
  for (const [name, bg, ink, off] of [
    ['black on white', [255, 255, 255], [0, 0, 0], 1],
    ['white on black', [0, 0, 0], [255, 255, 255], 1],
    ['white on blue', [0, 122, 255], [255, 255, 255], 51],
    ['grey on dark', [28, 28, 30], [142, 142, 147], 1]
  ]) {
    const px = page(bg, ink)
    const veil = veilFor(ALPHA, darkPage(px, W, H))
    const around = veiled(bg, veil)
    const shown = coverColor(px, W, H, [rect], around, ALPHA)
    const drawn = fillPixels(px, W, H, rect, shown, ALPHA, [0, 0, 0, 0])
    const seen = (i, c) => ALPHA * drawn[i * 4 + c] + (1 - ALPHA) * px[i * 4 + c]
    for (let c = 0; c < 3; c++) {
      let lo = 255
      let hi = 0
      for (let i = 0; i < W * H; i++) {
        lo = Math.min(lo, seen(i, c))
        hi = Math.max(hi, seen(i, c))
      }
      assert.ok(hi - lo <= 2, `${name}: original text shows through by ${hi - lo} levels`)
      // 整页蒙上一层以后，译文的底色和旁边的页面一样，不会是一块块补丁
      assert.ok(Math.abs(shown[c] - around[c]) <= off, `${name}: patch differs from the page around it (${shown} vs ${around})`)
    }
    // 文字叠在底色那层上面：压在原文笔画上的地方和旁边一样深浅
    const want = coverColor(px, W, H, [rect], veiled(readable(ink, bg), veil), ALPHA)
    const { color, blend } = inkPaint(want, shown, bg, ALPHA)
    assert.notEqual(blend, 'normal', name)
    const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    for (let i = 0; i < W * H; i++) {
      const text = [0, 1, 2].map((c) => {
        const under = drawn[i * 4 + c]
        const top = blend === 'difference' ? Math.abs(under - color[c]) : Math.min(255, under + color[c])
        return ALPHA * top + (1 - ALPHA) * px[i * 4 + c]
      })
      assert.ok([0, 1, 2].every((c) => Math.abs(text[c] - want[c]) <= 3), `${name}: original strokes show inside the translated text (${text} vs ${want})`)
      assert.ok(Math.abs(lum(text) - lum(shown)) >= 80, `${name}: translated text loses its contrast`)
    }
  }
  assert.equal(darkPage(page([255, 255, 255], [0, 0, 0]), W, H), false)
  assert.equal(darkPage(page([18, 18, 20], [240, 240, 240]), W, H), true)
  // 取色取到了和底色差不多的颜色：推开到看得清
  assert.ok(readable([240, 240, 240], [255, 255, 255])[0] < 160)
  // 渐变上的文字：四角各取一个颜色；纯色的地方用统一的底色
  const gradient = new Uint8Array(W * H * 4)
  for (let i = 0; i < W * H; i++) gradient.set([60 + (i % W) * 2, 80, 120, 255], i * 4)
  const inner = { x: 10, y: 6, w: 40, h: 8 }
  const corners = cornerColors(gradient, W, H, inner, [120, 80, 120])
  assert.ok(corners && corners[0][0] < corners[1][0] - 20 && corners[2][0] < corners[3][0] - 20)
  assert.equal(cornerColors(page([255, 255, 255], [255, 255, 255]), W, H, inner, [255, 255, 255]), null)
  // 窗口完全不透明时（菜单、回复框打开）不用补偿
  assert.deepEqual(coverColor(page([255, 255, 255], [0, 0, 0]), W, H, [rect], [255, 255, 255], 1), [255, 255, 255])
  // 同一段相邻的几行合成一整块，旁边一栏的文字不并进来
  const lines = [{ x: 0, y: 0, w: 50, h: 10 }, { x: 0, y: 14, w: 40, h: 10 }, { x: 70, y: 0, w: 50, h: 10 }]
  assert.deepEqual(joinRows(lines, 3, () => true), [
    { x: 0, y: 0, w: 50, h: 24, round: [3, 3, 3, 3] },
    { x: 70, y: 0, w: 50, h: 10, round: [3, 3, 3, 3] }
  ])
  // 译文比原文宽时，同一行会有两块起点相同的底色，也要并进来
  assert.deepEqual(joinRows([lines[0], { x: 0, y: 0, w: 60, h: 11 }], 3, () => true), [{ x: 0, y: 0, w: 60, h: 11, round: [3, 3, 3, 3] }])
  // 原文、译文的位置高低略有出入：合成一块，边上没有台阶
  assert.equal(joinRows([{ x: 0, y: 2, w: 50, h: 10 }, { x: 0, y: 0, w: 30, h: 13 }], 3, () => false).length, 1)
  // 短的那行后面有图标：不盖住它，只填两行之间的缝
  assert.deepEqual(joinRows(lines.slice(0, 2), 3, () => false), [
    { x: 0, y: 0, w: 50, h: 10, round: [3, 3, 0, 0] },
    { x: 0, y: 10, w: 40, h: 4, round: [0, 0, 0, 0] },
    { x: 0, y: 14, w: 40, h: 10, round: [0, 0, 3, 3] }
  ])
})

test('Android has a single way to start: screen-recording consent, no accessibility service', () => {
  const manifest = readFileSync(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
  assert.equal(/BIND_ACCESSIBILITY_SERVICE|AccessibilityService/.test(manifest), false)
  assert.match(manifest, /android:foregroundServiceType="mediaProjection\|specialUse"/)
})

test('Android translates only when asked by default, and each guide bubble shows once', () => {
  const src = (f) => readFileSync(new URL(`../android/app/src/main/java/com/lavatranslate/app/${f}`, import.meta.url), 'utf8')
  const store = src('SettingsStore.kt')
  assert.match(store, /\.put\("autoTranslate", false\)/)
  assert.match(store, /\.put\("guide", true\)/)
  assert.match(store, /\.put\("bubbleSize", "small"\)/)
  const host = src('LiveHost.kt')
  const body = (sig) => host.slice(host.indexOf(sig)).match(/\{([\s\S]*?)\n    \}/)?.[1] ?? ''
  assert.match(body('fun start(now: Boolean)'), /if \(now\) return refresh\(\)\s*rest\(\)/, 'opening the orb must not start translating')
  assert.match(body('private fun rest()'), /if \(auto\) State\.WAITING else State\.IDLE/)
  assert.match(body('private fun touched()'), /if \(!auto\) return rest\(\)/, 'a touch only dismisses the translation unless auto-translate is on')
  const guide = body('private fun guide(id: String, text: String)')
  assert.match(guide, /!app\.settings\.bool\("guide"\)/)
  assert.match(guide, /if \(id in seen\) return false[\s\S]*guideSeen[\s\S]*say\(/)
  // 进度只在悬浮球外圈上，不弹气泡
  const progress = body('private fun progress(a: JSONObject)')
  assert.equal(/"ocr" ->/.test(progress), false)
  assert.equal(/"translating" ->[^\n]*say\(/.test(progress), false)
  // 重新打开引导时从头再说一遍
  assert.match(readFileSync(new URL('../src/mobile/src/settings/MorePage.tsx', import.meta.url), 'utf8'), /guide: true, guideSeen: ''/)
})

test('Android LiveHost resets shift state cleanly and handles canceled OCR and early projection stop', () => {
  const liveHost = readFileSync(new URL('../android/app/src/main/java/com/lavatranslate/app/LiveHost.kt', import.meta.url), 'utf8')
  const resetBody = liveHost.match(/private fun reset\(to: State\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? ''
  assert.match(resetBody, /\bshifted\s*=\s*false\b/, 'LiveHost.reset() must clear shifted so subsequent page changes still trigger redo')
  assert.match(liveHost, /CancellationException[\s\S]*reply\.err\("stale"\)/, 'canceled OCR future must return stale instead of an error message')

  const capturer = readFileSync(new URL('../android/app/src/main/java/com/lavatranslate/app/capture/ProjectionCapturer.kt', import.meta.url), 'utf8')
  assert.match(capturer, /if\s*\(projection !== mp\)\s*\{\s*vd\?\.release\(\)\s*r\.close\(\)\s*return@post\s*\}/)

  const servicePage = readFileSync(new URL('../src/mobile/src/settings/ServicePage.tsx', import.meta.url), 'utf8')
  const saveBody = servicePage.match(/const save = async \(\) => \{([\s\S]*?)\n  \}/)?.[1] ?? ''
  const pendingPos = saveBody.indexOf('pendingCheck = { id, note }')
  const updatePos = saveBody.indexOf('await update(')
  assert.ok(pendingPos >= 0 && updatePos > pendingPos, 'pendingCheck must be set before await update() when switching providers')

  const mobileSettings = readFileSync(new URL('../src/mobile/src/settings/MobileSettings.tsx', import.meta.url), 'utf8')
  assert.match(mobileSettings, /<ServicePage[^>]*insets=\{insets\}/, 'ServicePage must receive full insets including IME height')
})

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const localBundle = await esbuild({
  absWorkingDir: repoRoot,
  stdin: {
    contents: `
      export { setPlatform } from './src/core/platform.ts'
      export { DEFAULT_SETTINGS } from './src/shared/types.ts'
      export { systemPrompt, userText } from './src/core/translator.ts'
      export {
        LocalHyMtEngine,
        buildBatchPrompt,
        buildSinglePrompt,
        cleanHyMtOutput,
        extractTaggedSegments,
        groupOcrLines,
        shouldKeepText
      } from './src/core/local-hymt.ts'
      export { LocalModelManager, isValidGgufFile, nodeHttpLoopbackFetch } from './src/main/local-model.ts'
    `,
    resolveDir: repoRoot,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['koffi', 'eld/*', 'opencc-js'],
  write: false
})
const {
  setPlatform,
  DEFAULT_SETTINGS,
  systemPrompt,
  userText,
  LocalHyMtEngine,
  buildBatchPrompt,
  buildSinglePrompt,
  cleanHyMtOutput,
  extractTaggedSegments,
  groupOcrLines,
  shouldKeepText,
  LocalModelManager,
  isValidGgufFile,
  nodeHttpLoopbackFetch
} = await import(`data:text/javascript;base64,${Buffer.from(localBundle.outputFiles[0].text).toString('base64')}`)

test('LocalHyMtEngine groups paragraph OCR lines, streams completed blocks in reading order for unified blur-reveal animation, falls back per-block on untagged output, and runs 2-pass reply', async () => {
  assert.equal(shouldKeepText('2026-12-11 10:30'), true)
  assert.equal(shouldKeepText('https://example.com/docs'), true)
  assert.equal(shouldKeepText('Translate now'), false)
  assert.equal(cleanHyMtOutput('<think>draft</think>译文：“你好，世界”', 'Hello, world'), '你好，世界')

  // TranslationLayer must maintain a single unified animation pipeline (no separate streamed branch)
  const layerSource = readFileSync(join(repoRoot, 'src/renderer/src/components/TranslationLayer.tsx'), 'utf8')
  assert.equal(/streamed/.test(layerSource), false, 'TranslationLayer must not branch on streamed blocks')
  assert.match(layerSource, /blur\(6px\)/, 'TranslationLayer must preserve unified blur-to-sharp entrance')

  const lines = [
    { id: 1, text: 'First line of paragraph', score: 0.99, box: { x: 20, y: 10, w: 220, h: 20 } },
    { id: 2, text: 'continues seamlessly here.', score: 0.98, box: { x: 20, y: 34, w: 210, h: 20 } },
    { id: 3, text: '12:45', score: 0.99, box: { x: 20, y: 80, w: 50, h: 18 } },
    { id: 4, text: 'Separate button', score: 0.97, box: { x: 20, y: 120, w: 120, h: 20 } }
  ]
  const grouped = groupOcrLines(lines)
  assert.equal(grouped.length, 3)
  assert.deepEqual(grouped[0].lineIds, [1, 2])
  assert.equal(grouped[0].source, 'First line of paragraph continues seamlessly here.')
  assert.equal(grouped[1].keep, true)
  assert.deepEqual(grouped[2].lineIds, [4])

  const cardGrouped = groupOcrLines([
    { id: 1, text: 'Enable AI credit overages', score: 0.99, box: { x: 30, y: 20, w: 135, h: 20 } },
    { id: 2, text: 'When enabled, Antigravity will use your AI credits to fulfill model requests.', score: 0.99, box: { x: 30, y: 42, w: 390, h: 19 } }
  ])
  assert.equal(cardGrouped.length, 2, 'short English card heading must not merge into a much wider description below')

  const partialTags = extractTaggedSegments('⟦1⟧ 第一段译文\n⟦2⟧ 第二段尚未结束', true)
  assert.equal(partialTags.get(1), '第一段译文')
  assert.equal(partialTags.has(2), false)
  const finalTags = extractTaggedSegments('⟦1⟧ 第一段译文\n⟦2⟧ 第二段完整译文', false)
  assert.equal(finalTags.get(2), '第二段完整译文')

  const calls = []
  let gateSecondFinish = null
  const sseResponse = (chunks, beforeLastChunk = null) => {
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      async start(ctl) {
        for (let i = 0; i < chunks.length; i++) {
          if (beforeLastChunk && i === chunks.length - 1) await beforeLastChunk()
          ctl.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i] } }] })}\n\n`))
        }
        ctl.enqueue(encoder.encode('data: [DONE]\n\n'))
        ctl.close()
      }
    })
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }

  let mode = 'tagged'
  setPlatform({
    fetch: async (_url, init) => {
      const payload = JSON.parse(String(init.body))
      assert.equal(payload.messages.length, 1, 'Hy-MT3 must use single-turn user message without system role')
      assert.equal(payload.messages[0].role, 'user')
      assert.equal(payload.cache_prompt, true, 'must enable llama-server slot prefix KV cache reuse')
      const prompt = payload.messages[0].content
      calls.push(prompt)
      if (mode === 'single') {
        return sseResponse(['单段首字', '继续逐字出现'])
      }
      if (mode === 'tagged') {
        return sseResponse(['⟦1⟧ 第一段', '完整中文\n⟦2⟧ 独立', '按钮'], gateSecondFinish)
      }
      if (mode === 'untagged') {
        if (prompt.includes('⟦1⟧')) return sseResponse(['没有标签的合并输出'])
        return sseResponse([prompt.includes('Separate button') ? '兜底按钮译文' : '兜底段落译文'])
      }
      // reply mode: forward EN + back-translate ZH
      if (prompt.includes('English')) return sseResponse(['Sounds good, ', 'see you tomorrow!'])
      return sseResponse(['听起来不错，明天见！'])
    }
  })

  const engine = new LocalHyMtEngine(
    async () => ({ baseURL: 'http://127.0.0.1:18999', apiKey: 'test-token' }),
    { detectLang: () => ({ code: 'en', name: '英语' }) }
  )

  // Single-paragraph selection emits one finalized block once complete (matching cloud BlockParser)
  mode = 'single'
  const singleEvents = []
  await engine.translate(
    { lines: lines.slice(0, 2), target: { code: 'zh-Hans', name: '简体中文', native: '简体中文' }, styleHint: '' },
    (e) => singleEvents.push(e),
    new AbortController().signal
  )
  const singleBlocks = singleEvents.filter((e) => e.type === 'block').map((e) => e.block)
  assert.equal(singleBlocks.length, 1)
  assert.equal('streaming' in singleBlocks[0], false)
  assert.equal(singleBlocks[0].translation, '单段首字继续逐字出现')

  // Multi-block batch emits completed ⟦1⟧ mid-stream as soon as ⟦2⟧ starts, with keep blocks ordered in reading sequence
  mode = 'tagged'
  const events1 = []
  let releaseLast = null
  const waitGate = new Promise((r) => { releaseLast = r })
  let sawMidStream = false
  gateSecondFinish = async () => {
    await new Promise((r) => setTimeout(r, 10))
    const midBlocks = events1.filter((e) => e.type === 'block').map((e) => e.block)
    // ⟦1⟧ and the following keep block ('12:45') must already be emitted in reading order while ⟦2⟧ is still generating
    assert.deepEqual(midBlocks.map((b) => b.translation), ['第一段完整中文', '12:45'])
    sawMidStream = true
    releaseLast()
    await waitGate
  }
  await engine.translate(
    { lines, target: { code: 'zh-Hans', name: '简体中文', native: '简体中文' }, styleHint: '' },
    (e) => events1.push(e),
    new AbortController().signal
  )
  gateSecondFinish = null
  assert.equal(sawMidStream, true)
  const blocks1 = events1.filter((e) => e.type === 'block').map((e) => e.block)
  assert.equal(blocks1.length, 3)
  assert.ok(blocks1.every((b) => !('streaming' in b)), 'blocks must never carry partial streaming state')
  assert.deepEqual(blocks1.map((b) => b.translation), ['第一段完整中文', '12:45', '独立按钮'])
  assert.equal(blocks1[1].keep, true)

  // Untagged batch output triggers per-block fallback so no OCR block is ever dropped
  mode = 'untagged'
  const events2 = []
  await engine.translate(
    { lines, target: { code: 'zh-Hans', name: '简体中文', native: '简体中文' }, styleHint: '' },
    (e) => events2.push(e),
    new AbortController().signal
  )
  const tr2 = events2.filter((e) => e.type === 'block' && !e.block.keep).map((e) => e.block)
  assert.equal(tr2.length, 2)
  assert.equal(tr2[0].translation, '兜底段落译文')
  assert.equal(tr2[1].translation, '兜底按钮译文')

  // 2-pass reply streams forward translation + '\n⟲\n' + back-translation
  mode = 'reply'
  let replyOut = ''
  await engine.reply(
    {
      text: '好的，明天见！',
      to: { code: 'en', name: '英语', native: 'English' },
      from: { code: 'zh-Hans', name: '简体中文', native: '简体中文' },
      tone: 'casual',
      context: 'Are we still meeting tomorrow?'
    },
    (d) => { replyOut += d },
    new AbortController().signal
  )
  assert.equal(replyOut, 'Sounds good, see you tomorrow!\n⟲\n听起来不错，明天见！')
})

test('LocalModelManager supports HTTP Range resume + SHA-256 check, GPU-to-CPU (-ngl 0) fallback, and idle auto-unload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lava-local-test-'))
  try {
    const resDir = join(dir, 'resources')
    const llamaDir = join(resDir, 'llama')
    const userDir = join(dir, 'user')
    const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
    writeFileSync(join(dir, 'bad.gguf'), Buffer.from('NOT_GGUF'))
    assert.equal(isValidGgufFile(join(dir, 'bad.gguf')), false)

    // Create a valid synthetic GGUF v3 payload (>= 1024 bytes with exact expectedBytes override)
    const ggufPayload = Buffer.alloc(4096, 0x2a)
    ggufPayload.write('GGUF', 0, 'ascii')
    ggufPayload.writeUInt32LE(3, 4)
    const sha = createHash('sha256').update(ggufPayload).digest('hex')

    const { mkdirSync } = await import('node:fs')
    mkdirSync(llamaDir, { recursive: true })
    mkdirSync(join(userDir, 'models'), { recursive: true })
    writeFileSync(join(llamaDir, binName), '#!/bin/sh\n')

    // Pre-seed first 1024 bytes in .part to verify Range: bytes=1024- resume
    const partPath = join(userDir, 'models', 'Hy-MT3-1.8B-Q4_K_M.gguf.part')
    writeFileSync(partPath, ggufPayload.subarray(0, 1024))

    let sawRangeHeader = ''
    let healthOk = false
    const spawnedArgs = []

    const mgr = new LocalModelManager({
      userDataDir: () => userDir,
      resourcesDir: () => resDir,
      customModelPath: () => '',
      urls: ['https://primary.invalid/model.gguf', 'https://mirror.example/model.gguf'],
      expectedBytes: ggufPayload.length,
      expectedSha256: sha,
      idleUnloadMs: 40,
      fetchFn: async (url, init) => {
        const u = String(url)
        if (u.includes('primary.invalid')) {
          return new Response('upstream error', { status: 502 })
        }
        if (u.includes('mirror.example')) {
          const headers = new Headers(init?.headers)
          sawRangeHeader = headers.get('Range') ?? ''
          assert.equal(sawRangeHeader, 'bytes=1024-')
          return new Response(ggufPayload.subarray(1024), {
            status: 206,
            headers: {
              'Content-Length': String(ggufPayload.length - 1024),
              'Content-Range': `bytes 1024-${ggufPayload.length - 1}/${ggufPayload.length}`
            }
          })
        }
        if (u.endsWith('/health')) {
          return new Response(JSON.stringify({ status: healthOk ? 'ok' : 'loading' }), { status: healthOk ? 200 : 503 })
        }
        throw new Error(`Unexpected URL: ${u}`)
      },
      spawnFn: (_cmd, args) => {
        spawnedArgs.push(args)
        const child = new EventEmitter()
        child.pid = 42424
        child.stderr = new EventEmitter()
        child.stdout = new EventEmitter()
        child.killed = false
        child.kill = () => {
          child.killed = true
          setImmediate(() => child.emit('exit', 0, 'SIGTERM'))
          return true
        }
        if (!args.includes('-ngl')) {
          // Simulate first GPU launch failing (e.g. broken Vulkan driver) -> must auto-fallback to -ngl 0 CPU!
          setImmediate(() => {
            child.stderr.emit('data', Buffer.from('ggml_vulkan: device initialization failed'))
            child.emit('exit', 1, null)
          })
        } else {
          healthOk = true
        }
        return child
      }
    })

    assert.equal(mgr.state().engineReady, true)
    assert.equal(mgr.state().ready, false)

    const dl = await mgr.download()
    assert.equal(dl.ok, true)
    assert.equal(sawRangeHeader, 'bytes=1024-')
    assert.equal(mgr.state().ready, true)

    const ep = await mgr.ensureServer(new AbortController().signal)
    assert.match(ep.baseURL, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(spawnedArgs.length, 2, 'must retry with CPU fallback after GPU failure')
    assert.ok(spawnedArgs[0].includes('--no-warmup'), 'must disable dummy warmup pass for faster cold start')
    assert.ok(spawnedArgs[0].includes('--cache-reuse') && spawnedArgs[0].includes('64'), 'must enable KV prefix cache reuse')
    assert.ok(!spawnedArgs[0].includes('--spec-type'), 'must not enable 0%-hit cross-lingual ngram speculative decoding')
    assert.ok(spawnedArgs[1].includes('-ngl') && spawnedArgs[1].includes('0'))
    assert.equal(mgr.state().loaded, true)

    // Wait past 40ms idleUnloadMs -> server automatically unloads and frees memory
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(mgr.state().loaded, false)

    mgr.deleteModel()
    assert.equal(mgr.state().ready, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nodeHttpLoopbackFetch streams SSE chunks without coalescing and destroys socket immediately on AbortSignal', async () => {
  const { createServer } = await import('node:http')
  let peerClosedResolve
  const peerClosed = new Promise((r) => {
    peerClosedResolve = r
  })

  const srv = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.socket?.setNoDelay(true)
    res.write('data: token-1\n\n')
    req.on('close', () => peerClosedResolve())
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  try {
    const ctl = new AbortController()
    const res = await nodeHttpLoopbackFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream: true }),
      signal: ctl.signal
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    assert.equal(new TextDecoder().decode(first.value), 'data: token-1\n\n')

    // Aborting while waiting on next token must reject reader.read() and notify server socket immediately
    const pendingRead = reader.read()
    ctl.abort()
    await assert.rejects(pendingRead)
    await peerClosed
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(r))
  }
})

test('isValidGgufFile caches valid header checks and invalidates on file mutation, and built main bundle has no heavy top-level external requires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lava-gguf-cache-'))
  try {
    const file = join(dir, 'sample.gguf')
    const valid = Buffer.alloc(1024)
    valid.write('GGUF', 0, 'ascii')
    valid.writeUInt32LE(3, 4)
    writeFileSync(file, valid)
    assert.equal(isValidGgufFile(file, 1024), true)
    assert.equal(isValidGgufFile(file, 1024), true, 'cached repeat check must stay true')

    // Mutate file length / content -> cache must invalidate immediately
    writeFileSync(file, Buffer.alloc(512))
    assert.equal(isValidGgufFile(file, 512), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const memBundle = await esbuild({
    absWorkingDir: repoRoot,
    entryPoints: [join(repoRoot, 'src/main/index.ts')],
    bundle: true,
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    write: false
  })
  const heads = [memBundle.outputFiles[0].text.slice(0, 1400)]
  const appBundlePath = join(repoRoot, 'out/main/app.js')
  if (existsSync(appBundlePath)) heads.push(readFileSync(appBundlePath, 'utf8').slice(0, 1400))
  for (const head of heads) {
    for (const heavy of ['openai', 'electron-updater', 'koffi', 'onnxruntime-node', 'node-screenshots', 'eld']) {
      assert.equal(head.includes(`require("${heavy}")`), false, `main bundle top-level header must not eagerly require("${heavy}")`)
    }
  }
})

test('default prompt translates multilingual lines, names, hashtags, and object names while optional keepProperNouns preserves proper names only', () => {
  assert.equal(DEFAULT_SETTINGS.keepProperNouns, false)

  const defaultPrompt = systemPrompt()
  assert.equal(defaultPrompt, systemPrompt(false))
  assert.match(defaultPrompt, /Line 1's "lang" is only a display label for the dominant language; NEVER stop at translating only that language/)
  assert.match(defaultPrompt, /Translate ALL non-target-language text into the target language/)
  assert.match(defaultPrompt, /character and author display names next to @handles/)
  assert.match(defaultPrompt, /#hashtags/)
  assert.match(defaultPrompt, /translate BOTH halves/)
  assert.match(defaultPrompt, /NEVER set "keep":true on a block that contains any non-target-language words/)
  assert.match(defaultPrompt, /If the user provided a style preference, follow it over these default rules/)
  assert.equal(/Apple Pass Designer/.test(defaultPrompt), false)
  assert.equal(/account IDs/.test(defaultPrompt), false)
  assert.equal(/logo or stylized artwork/.test(defaultPrompt), false)

  const keepPrompt = systemPrompt(true)
  assert.match(keepPrompt, /Line 1's "lang" is only a display label for the dominant language/)
  assert.match(keepPrompt, /proper names of people, brands, companies, apps, websites, projects, and games/)
  assert.match(keepPrompt, /Ordinary object, item, food, animal, plant, and material names/)
  assert.match(keepPrompt, /If the user provided a style preference, follow it over these default rules/)
  assert.equal(/Apple Pass Designer/.test(keepPrompt), false)

  const zh = { code: 'zh-Hans', name: '简体中文', native: '简体中文' }
  const en = { code: 'en', name: '英语', native: 'English' }
  const sampleReq = {
    image: { base64: '', mediaType: 'image/png', width: 670, height: 266 },
    lines: [{ id: 1, text: 'マダム・ヘルタ / The Herta', score: 0.99, box: { x: 97, y: 105, w: 275, h: 24 } }],
    target: zh,
    styleHint: ''
  }
  const defaultUser = userText(sampleReq)
  assert.match(defaultUser, /both sides of bilingual lines, and #hashtags/)
  assert.match(defaultUser, /do not leave English names untranslated alongside Japanese/)
  const keepUser = userText({ ...sampleReq, keepProperNouns: true })
  assert.match(keepUser, /keep proper names of people, brands/)
  assert.equal(/#hashtags/.test(keepUser), false)

  // LocalHyMt shouldKeepText must not treat ordinary slash-separated words or names as code
  for (const translatable of ['Sword/Shield', 'Apple/Orange', 'Yes/No', 'Emma Clarke', 'Desk Lamp', 'Iron Sword', '#TheHerta #BlackLace']) {
    assert.equal(shouldKeepText(translatable), false, `must translate: ${translatable}`)
  }
  for (const keepable of ['2026-12-11 10:30', 'https://example.com/docs', '@octocat', '@SorelaArt', 'v1.5.5', '0x1a2b', 'HTTP/2', 'X86_64/ARM64']) {
    assert.equal(shouldKeepText(keepable), true, `must keep verbatim: ${keepable}`)
  }

  assert.equal(buildSinglePrompt('Iron Sword', zh).includes('专有名词保留原文'), false)
  assert.equal(buildSinglePrompt('マダム・ヘルタ / The Herta', zh, { keepProperNouns: false }).includes('不要略过英文部分'), true)
  assert.equal(buildSinglePrompt('Iron Sword', zh, { keepProperNouns: true }).includes('专有名词保留原文'), true)
  assert.equal(buildSinglePrompt('アイアンソード', en, { srcCode: 'ja', keepProperNouns: true }).includes('keep proper names'), true)
  assert.equal(buildBatchPrompt([{ index: 1, source: 'Emma Clarke' }], zh, { keepProperNouns: false }).includes('不要略过英文部分'), true)
  assert.equal(buildBatchPrompt([{ index: 1, source: 'Emma Clarke' }], zh, { keepProperNouns: true }).includes('专有名词保留原文'), true)

  // Verify desktop and Android settings/pipelines wire keepProperNouns consistently
  const androidStore = readFileSync(join(repoRoot, 'android/app/src/main/java/com/lavatranslate/app/SettingsStore.kt'), 'utf8')
  assert.match(androidStore, /\.put\("keepProperNouns", false\)/)
})

test('source files never use unbundled relative require() and compiled out/ bundle resolves every relative require()', async () => {
  const { existsSync, readdirSync } = await import('node:fs')
  const { dirname, join, relative, resolve } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))

  const walkFiles = (dir, exts) => {
    if (!existsSync(dir)) return []
    const found = []
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) found.push(...walkFiles(full, exts))
      else if (exts.some((ext) => ent.name.endsWith(ext))) found.push(full)
    }
    return found
  }

  const reqRe = /\brequire\(\s*(['"])(\.\.?\/[^'"]+)\1\s*\)/g
  for (const file of walkFiles(join(repoRoot, 'src'), ['.ts', '.tsx'])) {
    const rel = relative(repoRoot, file).replace(/\\/g, '/')
    const code = readFileSync(file, 'utf8')
    for (const match of code.matchAll(reqRe)) {
      const spec = match[2]
      // Only bootstrap.ts is allowed to require('./app.js') because 'app' is an explicit rollupOptions.input entry.
      assert.equal(
        rel === 'src/main/bootstrap.ts' && spec === './app.js',
        true,
        `${rel} uses relative require(${JSON.stringify(spec)}) which electron-vite Rollup does not bundle; use ES import or import() instead`
      )
    }
  }

  for (const file of walkFiles(join(repoRoot, 'out'), ['.js', '.cjs', '.mjs'])) {
    const rel = relative(repoRoot, file).replace(/\\/g, '/')
    const code = readFileSync(file, 'utf8')
    for (const match of code.matchAll(reqRe)) {
      const spec = match[2]
      const target = resolve(dirname(file), spec)
      const ok = existsSync(target) || existsSync(`${target}.js`) || existsSync(`${target}.cjs`)
      assert.equal(ok, true, `compiled ${rel} contains broken relative require(${JSON.stringify(spec)})`)
    }
  }
})
