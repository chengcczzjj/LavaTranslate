import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { stripTypeScriptTypes } from 'node:module'
import { matchesTargetLanguage } from '../src/main/ocr-language.ts'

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

const liveCacheJs = stripTypeScriptTypes(readFileSync(new URL('../src/core/live-cache.ts', import.meta.url), 'utf8'))
const { LiveCache } = await import(`data:text/javascript;base64,${Buffer.from(liveCacheJs).toString('base64')}`)

test('LiveCache preserves multi-scope LRU entries across target switches, guards low-confidence lines, and restores lang metadata', () => {
  const cache = new LiveCache()
  const lines1 = [
    { id: 1, text: 'Hello world', score: 0.98, box: { x: 0, y: 0, w: 100, h: 20 } },
    { id: 2, text: 'Continue reading below', score: 0.96, box: { x: 0, y: 24, w: 160, h: 20 } },
    { id: 3, text: 'blurry', score: 0.32, box: { x: 0, y: 48, w: 60, h: 20 } }
  ]
  cache.useTarget('openai|gpt-5-mini|zh-Hans|')
  cache.setLang({ code: 'en', name: '英语', chat: true })
  cache.add(lines1, { key: 'b1', lineIds: [1, 2], source: 'Hello world Continue reading below', translation: '你好世界，继续往下读', role: 'paragraph' })
  // Low-confidence (< 0.5) OCR lines rely on image context and must not poison text cache
  cache.add(lines1, { key: 'b2', lineIds: [3], source: 'Actual image text', translation: '图片真实文字', role: 'ui' })

  // Switching to Japanese and back to Chinese retains cached Chinese blocks without wiping
  cache.useTarget('openai|gpt-5-mini|ja|')
  assert.equal(cache.match(lines1.slice(0, 2), 2).blocks.length, 0)
  cache.add(lines1, { key: 'jb1', lineIds: [1, 2], source: 'Hello world Continue reading below', translation: 'こんにちは世界、続きを読む', role: 'paragraph' })

  cache.useTarget('openai|gpt-5-mini|zh-Hans|')
  const scrolled = [
    { id: 10, text: '  HELLO   world ', score: 0.95, box: { x: 0, y: 0, w: 100, h: 20 } },
    { id: 11, text: 'continue reading below', score: 0.95, box: { x: 0, y: 24, w: 160, h: 20 } },
    { id: 12, text: 'Brand new paragraph', score: 0.97, box: { x: 0, y: 60, w: 140, h: 20 } },
    { id: 13, text: 'blurry', score: 0.91, box: { x: 0, y: 84, w: 60, h: 20 } }
  ]
  const partial = cache.match(scrolled, 7)
  assert.equal(partial.blocks.length, 1)
  assert.deepEqual(partial.blocks[0].lineIds, [10, 11])
  assert.equal(partial.blocks[0].translation, '你好世界，继续往下读')
  assert.deepEqual(partial.lang, { code: 'en', name: '英语', chat: true })
  assert.deepEqual(partial.rest.map((l) => l.id), [12, 13])
})
