// 固定区域实时动态字幕翻译（Live Subtitle Translation）跨平台单测与集成回归测试
// 覆盖：三级漏斗稳定器（视频硬切 / 游戏打字机 / 滚动聊天整块记忆）、纯文本流式字幕引擎、
// Win32 GDI & macOS ScreenCaptureKit 局部抓屏防自拍边界、双窗锁定穿透会话生命周期及 12 语种文案完整性。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { buildSync, transformSync } from 'esbuild'
import { matchesTargetLanguage } from '../src/main/ocr-language.ts'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const noop = () => {}
const plain = (value) => JSON.parse(JSON.stringify(value))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.ok(predicate(), 'condition did not settle within timeout')
}

function bundleModule(entryRel, mocks = {}, globals = {}) {
  const entry = resolve(root, entryRel)
  const external = Object.keys(mocks)
  const { outputFiles } = buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    supported: { 'dynamic-import': false },
    external: ['electron', 'koffi', 'node-screenshots', 'onnxruntime-node', 'eld', 'opencc-js', ...external]
  })
  const code = outputFiles[0].text
  const module = { exports: {} }
  runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      __dirname: dirname(entry),
      Buffer,
      Uint8Array,
      Uint32Array,
      Int32Array,
      Float32Array,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      AbortController,
      ReadableStream,
      Request,
      Response,
      Headers,
      FormData,
      Blob,
      File,
      structuredClone,
      queueMicrotask,
      atob,
      btoa,
      console,
      performance,
      Date,
      Math,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      process: { platform: 'win32', pid: 4242, env: {}, on: noop },
      require: (id) => {
        if (Object.hasOwn(mocks, id)) return mocks[id]
        if (id.startsWith('node:')) return require(id)
        return require(id)
      },
      ...globals
    },
    { filename: entry }
  )
  return module.exports
}

function makeFrame(w, h, bg = [20, 24, 30], drawFn = null) {
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = bg[0]
    rgba[i * 4 + 1] = bg[1]
    rgba[i * 4 + 2] = bg[2]
    rgba[i * 4 + 3] = 255
  }
  if (drawFn) drawFn(rgba, w, h)
  return rgba
}

// 在指定矩形内绘制高对比描边文字条纹（模拟黑边白字视频字幕笔画）
function drawStrokedGlyphs(rgba, imgW, imgH, box) {
  const x0 = Math.max(0, box.x)
  const y0 = Math.max(0, box.y)
  const x1 = Math.min(imgW, box.x + box.w)
  const y1 = Math.min(imgH, box.y + box.h)
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const rel = x - x0
      const p = (y * imgW + x) * 4
      const mod = rel % 12
      if (mod >= 2 && mod <= 4) {
        rgba[p] = rgba[p + 1] = rgba[p + 2] = 8
      } else if (mod >= 5 && mod <= 8) {
        rgba[p] = rgba[p + 1] = rgba[p + 2] = 250
      } else if (mod >= 9 && mod <= 10) {
        rgba[p] = rgba[p + 1] = rgba[p + 2] = 8
      }
    }
  }
}

function makeLine(id, text, x = 20, y = 20, w = 260, h = 26, score = 0.96) {
  return { id, text, box: { x, y, w, h }, score }
}

test('Stage 1 & Stage 2 frame gate skips static frames and moving video backgrounds behind unchanged stroked subtitles', () => {
  const { LiveSubtitleStabilizer } = bundleModule('src/core/live-stabilizer.ts')
  const stab = new LiveSubtitleStabilizer({ edgeRecheckMs: 650 })
  const W = 320
  const H = 80
  const subBox = { x: 30, y: 24, w: 260, h: 28 }

  const f1 = makeFrame(W, H, [25, 30, 40], (px) => drawStrokedGlyphs(px, W, H, subBox))
  assert.equal(stab.evaluateFrame(f1, W, H, 1000).action, 'run-ocr')
  const d1 = stab.evaluateOcr([makeLine(1, 'The world is changing.', subBox.x, subBox.y, subBox.w, subBox.h)], 'zh-Hans', { rgba: f1, width: W, height: H }, 1005)
  assert.equal(d1.action, 'commit')

  // 完全静止画面（或仅角落 1~2 像素闪烁光标）-> Stage 1 直接拦截
  const f1Cursor = new Uint8Array(f1)
  f1Cursor[0] = 255
  f1Cursor[1] = 255
  f1Cursor[2] = 255
  assert.equal(stab.evaluateFrame(f1Cursor, W, H, 1170).action, 'skip-static')

  // 视频背景大幅变色运动，但前景高对比描边字幕笔画仍在原位 -> Stage 2 笔画边缘指纹拦截
  const f2BgMoved = makeFrame(W, H, [140, 95, 60], (px) => drawStrokedGlyphs(px, W, H, subBox))
  assert.equal(stab.evaluateFrame(f2BgMoved, W, H, 1330).action, 'skip-bg-motion')

  // 超过 edgeRecheckMs 保底周期后放行一次复核，防止等长同位置新字幕漏检
  const f3Recheck = makeFrame(W, H, [60, 120, 170], (px) => drawStrokedGlyphs(px, W, H, subBox))
  assert.equal(stab.evaluateFrame(f3Recheck, W, H, 1700).action, 'run-ocr')
})

test('Scenario A (video hard-cut subtitles): 0ms immediate commit, OCR jitter deduplication, noise filtering, and 400ms blank-frame hold', () => {
  const { LiveSubtitleStabilizer } = bundleModule('src/core/live-stabilizer.ts')
  const stab = new LiveSubtitleStabilizer({ blankHoldMs: 400 })

  const noisyLines = [
    makeLine(1, 'Wake up, Samurai.', 30, 30, 260, 28, 0.97),
    makeLine(2, 'TV', 4, 2, 12, 8, 0.51)
  ]
  const c1 = stab.evaluateOcr(noisyLines, 'zh-Hans', undefined, 1000)
  assert.equal(c1.action, 'commit')
  assert.equal(c1.combinedSource, 'Wake up, Samurai.')
  assert.equal(c1.lines.length, 1, 'tiny low-confidence background watermark noise must be filtered out')

  // 运动背景导致句末标点或单字微抖动 -> 判定为同一句 unchanged，绝不重复刷 API
  const jitter = stab.evaluateOcr([makeLine(1, 'Wake up, Samurai!', 30, 30, 261, 28, 0.94)], 'zh-Hans', undefined, 1165)
  assert.equal(jitter.action, 'unchanged')

  // 切句间隙出现 200ms 短暂无字空帧 -> hold-blank 防闪烁保持旧字幕
  const hold = stab.evaluateOcr([], 'zh-Hans', undefined, 1300)
  assert.equal(hold.action, 'hold-blank')
  assert.ok(hold.remainMs > 0)

  // 视频硬切到全新下一句 -> 0ms 等待直接 commit
  const c2 = stab.evaluateOcr([makeLine(1, 'We have a city to burn.', 30, 30, 290, 28, 0.98)], 'zh-Hans', undefined, 1450)
  assert.equal(c2.action, 'commit')
  assert.equal(c2.combinedSource, 'We have a city to burn.')

  // 字幕彻底结束超过 400ms -> clear 清空屏幕
  assert.equal(stab.evaluateOcr([], 'zh-Hans', undefined, 2000).action, 'hold-blank')
  assert.equal(stab.evaluateOcr([], 'zh-Hans', undefined, 2420).action, 'clear')
})

test('Scenario B (game typewriter & live streaming captions): prefix growth debounces until settled, respects slowTyping & maxHold, and never delays short exclamations', () => {
  const { LiveSubtitleStabilizer } = bundleModule('src/core/live-stabilizer.ts')
  const stab = new LiveSubtitleStabilizer({ typingSettleMs: 220, slowTypingSettleMs: 450, maxTypingHoldMs: 900 })

  const excl = stab.evaluateOcr([makeLine(1, 'えっ！')], 'zh-Hans', undefined, 500)
  assert.equal(excl.action, 'commit')
  assert.equal(excl.combinedSource, 'えっ！')

  stab.resetFrameState(true)
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者')], 'zh-Hans', undefined, 1000).action, 'debounce-typing')
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者よ、目')], 'zh-Hans', undefined, 1120).action, 'debounce-typing')
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！')], 'zh-Hans', undefined, 1250).action, 'debounce-typing')
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！')], 'zh-Hans', undefined, 1370).action, 'debounce-typing')
  const done = stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！')], 'zh-Hans', undefined, 1480)
  assert.equal(done.action, 'commit')
  assert.equal(done.combinedSource, '勇者よ、目を覚ませ！')

  stab.slowTyping = true
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！そして旅立')], 'zh-Hans', undefined, 2000).action, 'debounce-typing')
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！そして旅立て。')], 'zh-Hans', undefined, 2320).action, 'debounce-typing')
  assert.equal(stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！そして旅立て。')], 'zh-Hans', undefined, 2620).action, 'debounce-typing')
  const slowDone = stab.evaluateOcr([makeLine(1, '勇者よ、目を覚ませ！そして旅立て。')], 'zh-Hans', undefined, 2790)
  assert.equal(slowDone.action, 'commit')

  stab.slowTyping = false
  stab.resetFrameState(true)
  let t = 4000
  const streamSteps = ['This', 'This live', 'This live keynote', 'This live keynote keeps', 'This live keynote keeps streaming', 'This live keynote keeps streaming nonstop', 'This live keynote keeps streaming nonstop without pausing']
  let phaseCommitted = false
  for (const text of streamSteps) {
    const res = stab.evaluateOcr([makeLine(1, text)], 'zh-Hans', undefined, t)
    if (res.action === 'commit') phaseCommitted = true
    t += 190
  }
  assert.equal(phaseCommitted, true, 'continuous streaming beyond maxTypingHoldMs must emit an intermediate commit')
})

test('Scenario C (scrolling chat): always groups complete OCR lines first and hits SessionBlockMemory in 0ms for shifted blocks', () => {
  const { LiveSubtitleStabilizer } = bundleModule('src/core/live-stabilizer.ts')
  const stab = new LiveSubtitleStabilizer()

  const frame1 = [
    makeLine(1, 'Alice: Server deployment starts in five minutes.', 20, 20, 340, 22),
    makeLine(2, 'Bob: Roger that, monitoring metrics now.', 20, 86, 320, 22)
  ]
  const c1 = stab.evaluateOcr(frame1, 'zh-Hans', undefined, 1000)
  assert.equal(c1.action, 'commit')
  assert.equal(c1.items.length, 2)
  assert.deepEqual(plain(c1.pendingIndices), [0, 1])
  assert.equal(c1.allCached, false)

  stab.recordBlockTranslation('zh-Hans', c1.items[0].group.source, 'Alice：服务器部署将在五分钟后开始。')
  stab.recordBlockTranslation('zh-Hans', c1.items[1].group.source, 'Bob：收到，正在监控指标。')

  const frame2 = [
    makeLine(10, 'Bob: Roger that, monitoring metrics now.', 20, 20, 320, 22),
    makeLine(11, 'Charlie: Database migration passed all checks!', 20, 86, 350, 22)
  ]
  const c2 = stab.evaluateOcr(frame2, 'zh-Hans', undefined, 1400)
  assert.equal(c2.action, 'commit')
  assert.equal(c2.lines.length, 2, 'complete OCR line set must remain intact')
  assert.equal(c2.items.length, 2)
  assert.equal(c2.items[0].cachedTranslation, 'Bob：收到，正在监控指标。', 'shifted block hits memory in 0ms')
  assert.equal(c2.items[1].cachedTranslation, undefined)
  assert.deepEqual(plain(c2.pendingIndices), [1], 'only the newly scrolled-in block requires LLM translation')

  stab.recordBlockTranslation('zh-Hans', c2.items[1].group.source, 'Charlie：数据库迁移已通过所有检查！')
  stab.resetFrameState(true)
  const c3 = stab.evaluateOcr(frame2, 'zh-Hans', undefined, 1900)
  assert.equal(c3.action, 'commit')
  assert.equal(c3.allCached, true)
  assert.deepEqual(plain(c3.pendingIndices), [])
})

test('LocalHyMtEngine.translateSubtitle and OpenAIEngine.translateSubtitle stream pure-text partials, segments, and multi-item fallback', async () => {
  const { LocalHyMtEngine } = bundleModule('src/core/local-hymt.ts')
  const { LANGUAGES } = bundleModule('src/shared/types.ts')
  const zhHans = LANGUAGES.find((l) => l.code === 'zh-Hans')
  const zhHant = LANGUAGES.find((l) => l.code === 'zh-Hant')

  const makeSseResponse = (chunks, usage = { prompt_tokens: 18, completion_tokens: 9 }) => {
    const enc = new TextEncoder()
    const stream = new ReadableStream({
      start(ctl) {
        for (const delta of chunks) {
          ctl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`))
        }
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\ndata: [DONE]\n\n`))
        ctl.close()
      }
    })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }

  const localBodies = []
  let callIdx = 0
  const localEngine = new LocalHyMtEngine(
    async () => ({ baseURL: 'http://127.0.0.1:18999', apiKey: 'local-k' }),
    {
      toTraditional: (s) => s.replace('这', '這').replace('剑', '劍'),
      rpcFetch: async (_url, init) => {
        localBodies.push(JSON.parse(init.body))
        callIdx++
        if (callIdx === 1) return makeSseResponse(['这把', '剑很重。'])
        if (callIdx === 2) return makeSseResponse(['⟦1⟧ 第一行译文\n'])
        return makeSseResponse(['补回的第二行译文'])
      }
    }
  )

  const singleEvents = []
  const singleRes = await localEngine.translateSubtitle(
    {
      items: [{ index: 0, source: 'This sword is heavy.' }],
      target: zhHant,
      history: [{ source: 'Take my weapon.', translation: '拿上我的武器。' }]
    },
    (ev) => singleEvents.push(ev)
  )
  assert.equal(localBodies[0].cache_prompt, true)
  assert.match(localBodies[0].messages[0].content, /Take my weapon\./, 'sliding context must be included')
  assert.ok(singleEvents.some((e) => e.type === 'partial' && e.text === '這把'))
  assert.deepEqual(plain(singleEvents.at(-1)), { type: 'segment', index: 0, translation: '這把劍很重。' })
  assert.deepEqual(plain(singleRes.usage), { input: 18, output: 9 })

  const batchEvents = []
  await localEngine.translateSubtitle(
    {
      items: [
        { index: 2, source: 'First line' },
        { index: 5, source: 'Second line' }
      ],
      target: zhHans
    },
    (ev) => batchEvents.push(ev)
  )
  assert.deepEqual(
    plain(batchEvents.filter((e) => e.type === 'segment')),
    [
      { type: 'segment', index: 2, translation: '第一行译文' },
      { type: 'segment', index: 5, translation: '补回的第二行译文' }
    ]
  )

  const oaRequests = []
  const { OpenAIEngine } = bundleModule(
    'src/core/translator.ts',
    {},
    {
      fetch: async (url, init) => {
        oaRequests.push({ url: String(url), body: JSON.parse(init.body) })
        return makeSseResponse(['纯文本', '极速字幕译文'])
      }
    }
  )
  const oa = new OpenAIEngine({ apiKey: 'sk-test', baseURL: 'https://api.example.com/v1' }, 'gpt-4o-mini', { api: 'chat' })
  const oaEvents = []
  await oa.translateSubtitle(
    {
      items: [{ index: 0, source: ' Pure text subtitle without base64 image ' }],
      target: zhHans,
      history: [{ source: 'Hello there.', translation: '你好。' }]
    },
    (ev) => oaEvents.push(ev),
    new AbortController().signal
  )
  assert.equal(oaRequests.length, 1)
  assert.equal(typeof oaRequests[0].body.messages[1].content, 'string', 'subtitle stream must send pure text without image_url array')
  assert.doesNotMatch(JSON.stringify(oaRequests[0].body), /image_url|input_image|data:image\//)
  assert.ok(oaEvents.some((e) => e.type === 'partial' && e.text === '纯文本'))
  assert.deepEqual(plain(oaEvents.at(-1)), { type: 'segment', index: 0, translation: '纯文本极速字幕译文' })
})

test('LiveRegionCapturer & configureLiveWindowNative enforce WDA_EXCLUDEFROMCAPTURE build guard, double-buffered BGRA->RGBA GDI capture, and macOS self_pid ROI capture', async () => {
  const affinityCalls = []
  const setLongCalls = []
  let osRelease = '10.0.19045'
  let gdiFrameNo = 0

  const winMod = bundleModule(
    'src/main/live-capture.ts',
    {
      'node:os': { release: () => osRelease },
      electron: {
        screen: {
          getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 }],
          getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 }),
          dipToScreenRect: (_w, r) => ({ x: r.x * 2, y: r.y * 2, width: r.width * 2, height: r.height * 2 })
        }
      },
      './capture': { captureAll: async () => [], cropRgba: (a) => a },
      './winapi': { hwndOf: () => 0x1234 },
      koffi: {
        load: (dll) => ({
          func: (sig) => {
            if (dll === 'user32.dll') {
              if (sig.includes('GetDC')) return () => 0x99
              if (sig.includes('ReleaseDC')) return () => 1
              if (sig.includes('GetWindowLongW')) return () => 0x10
              if (sig.includes('SetWindowLongW')) return (_h, idx, val) => { setLongCalls.push([idx, val]); return val }
              if (sig.includes('SetWindowDisplayAffinity')) return (_h, aff) => { affinityCalls.push(aff); return 1 }
            }
            if (sig.includes('CreateCompatibleDC')) return () => 0xaa
            if (sig.includes('DeleteDC')) return () => 1
            if (sig.includes('CreateCompatibleBitmap')) return () => 0xbb
            if (sig.includes('SelectObject')) return () => 0xcc
            if (sig.includes('DeleteObject')) return () => 1
            if (sig.includes('BitBlt')) return () => 1
            if (sig.includes('GetDIBits')) {
              return (_hdc, _hbmp, _start, lines, outBuf) => {
                gdiFrameNo++
                const b = gdiFrameNo === 1 ? 10 : 30
                const g = gdiFrameNo === 1 ? 20 : 120
                const r = gdiFrameNo === 1 ? 200 : 50
                for (let i = 0; i < outBuf.length; i += 4) {
                  outBuf[i] = b
                  outBuf[i + 1] = g
                  outBuf[i + 2] = r
                  outBuf[i + 3] = 0
                }
                return lines
              }
            }
            throw new Error(`Unexpected FFI: ${sig}`)
          }
        })
      }
    },
    { process: { platform: 'win32', pid: 100, env: {}, on: noop } }
  )

  let winContentProtected = false
  const fakeWin = {
    isDestroyed: () => false,
    setContentProtection: (on) => { if (on) winContentProtected = true },
    getNativeWindowHandle: () => Buffer.alloc(8, 1)
  }
  winMod.configureLiveWindowNative(fakeWin, { excludeCapture: true, noActivate: true })
  assert.equal(winContentProtected, false, 'win32 must never call Electron setContentProtection(true) which sets WDA_MONITOR black box')
  assert.equal(affinityCalls.at(-1), 0x11, 'Win10 2004+ must enable WDA_EXCLUDEFROMCAPTURE (0x11)')
  assert.equal((setLongCalls.at(-1)[1] & 0x08000080) === 0x08000080, true, 'must inject WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW')

  osRelease = '10.0.18363'
  winMod.configureLiveWindowNative(fakeWin, { excludeCapture: true })
  assert.equal(affinityCalls.at(-1), 0x0, 'legacy Win10 < 19041 must not enable capture affinity that turns window opaque black')

  const cap = new winMod.LiveRegionCapturer()
  const r1 = await cap.capture({ x: 10, y: 20, w: 20, h: 10 })
  const r2 = await cap.capture({ x: 10, y: 20, w: 20, h: 10 })
  assert.ok(r1 && r2)
  assert.equal(r1.width, 40)
  assert.equal(r1.height, 20)
  assert.deepEqual([...r1.rgba.slice(0, 4)], [200, 20, 10, 255], 'first slot must preserve its own BGRA->RGBA pixels after second capture')
  assert.deepEqual([...r2.rgba.slice(0, 4)], [50, 120, 30, 255], 'second slot holds new BGRA->RGBA pixels without clobbering slot 0')
  cap.dispose()

  const macCalls = []
  let macMode = 'resize-then-ok'
  const macMod = bundleModule(
    'src/main/live-capture.ts',
    {
      'node:fs': { existsSync: (p) => String(p).endsWith('liblavacapture.dylib') },
      electron: {
        screen: {
          getAllDisplays: () => [{ id: 77, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }],
          getDisplayMatching: () => ({ id: 77, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 })
        }
      },
      './capture': { captureAll: async () => [], cropRgba: (a) => a },
      './winapi': { hwndOf: () => 0 },
      koffi: {
        load: () => ({
          func: (sig) => {
            if (sig.includes('lava_mac_end_session')) return noop
            if (sig.includes('lava_mac_capture_region')) {
              return {
                async: (displayId, sessionId, selfPid, rx, ry, rw, rh, tw, th, outBuf, _cap, outWh, cb) => {
                  macCalls.push({ displayId, sessionId, selfPid, rx, ry, rw, rh, tw, th })
                  if (macMode === 'tcc') {
                    cb(null, -4)
                    return
                  }
                  if (macMode === 'resize-then-ok') {
                    macMode = 'ok'
                    outWh[0] = tw + 4
                    outWh[1] = th + 2
                    cb(null, -2)
                    return
                  }
                  outWh[0] = tw
                  outWh[1] = th
                  outBuf.fill(128, 0, tw * th * 4)
                  cb(null, 0)
                }
              }
            }
            throw new Error(sig)
          }
        })
      }
    },
    { process: { platform: 'darwin', pid: 7890, env: {}, on: noop } }
  )

  const macCap = new macMod.LiveRegionCapturer()
  const mr = await macCap.capture({ x: 50, y: 60, w: 100, h: 40 })
  assert.ok(mr)
  assert.equal(macCalls.length, 2, 'rc=-2 buffer resize must automatically retry with exact dimensions')
  assert.equal(macCalls[0].selfPid, 7890, 'self_pid must be passed to ScreenCaptureKit app exclusion filter')
  assert.equal(mr.width, 204)
  assert.equal(mr.height, 82)

  macMode = 'tcc'
  await assert.rejects(() => macCap.capture({ x: 50, y: 60, w: 100, h: 40 }), (err) => err.code === 'MAC_TCC_DENIED')
  macCap.dispose()
})

test('LiveTranslationController lifecycle: initial frame 0ms hand-off, OS mouse passthrough lock/unlock, mode switch, native-language clear, and unpin on stop', async () => {
  const createdWindows = []
  const cursorPoint = { x: 200, y: 200 }
  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1
  }

  let nextFrameId = 1
  let mockOcrLines = []
  const pinnedState = { ocr: false, local: false, overlaysHidden: 0, activeChanges: 0 }

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      this.visible = false
      this.destroyed = false
      this.ignoreMouse = null
      this.sent = []
      const id = createdWindows.length + 1
      this.webContents = Object.assign(new EventEmitter(), {
        id,
        isCrashed: () => false,
        send: (channel, payload) => this.sent.push({ channel, payload })
      })
      createdWindows.push(this)
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
    isVisible() { return this.visible }
    showInactive() { this.visible = true }
    hide() { this.visible = false }
    setMenu() {}
    setOpacity() {}
    setAlwaysOnTop() {}
    setIgnoreMouseEvents(ignore) { this.ignoreMouse = ignore }
    getBounds() { return { ...this.bounds } }
    setBounds(b) { this.bounds = { ...b } }
    getNativeWindowHandle() { return Buffer.alloc(8, 1) }
  }

  const { LiveTranslationController } = bundleModule('src/main/live.ts', {
    electron: {
      BrowserWindow: FakeBrowserWindow,
      screen: {
        getAllDisplays: () => [display],
        getPrimaryDisplay: () => display,
        getDisplayMatching: () => display,
        getDisplayNearestPoint: () => display,
        getCursorScreenPoint: () => ({ ...cursorPoint })
      }
    },
    './live-capture': {
      configureLiveWindowNative: noop,
      LiveRegionCapturer: class {
        refreshSession() {}
        dispose() {}
        async capture(rect) {
          const v = (nextFrameId++ * 37) % 240
          return { display, width: rect.w, height: rect.h, scale: 1, rgba: makeFrame(rect.w, rect.h, [v, 20, 40]) }
        }
      }
    },
    './ocr-language': { matchesTargetLanguage },
    './winapi': { ensureTopmost: noop, hideWindowNative: noop, hwndOf: () => 1 },
    './macos': { configureMacOverlay: noop, isMac: false, reportScreenCaptureDenied: noop }
  })

  let ctl
  const engineCalls = []
  const fakeEngine = {
    name: 'test-live-engine',
    warm: noop,
    dispose: noop,
    translate: async () => ({ firstTokenMs: 1 }),
    translateSubtitle: async (req, onEvent) => {
      engineCalls.push(req)
      for (const it of req.items) {
        onEvent({ type: 'partial', index: it.index, text: '流式…' })
        onEvent({ type: 'segment', index: it.index, translation: `译:${it.source}` })
      }
      return { firstTokenMs: 5 }
    }
  }

  const loggedErrors = []
  ctl = new LiveTranslationController({
    preload: '/preload.js',
    appIcon: '/icon.png',
    isAutotest: false,
    loadPage: (win, _page, query) => {
      win.role = query?.role
      setImmediate(() => ctl.markRendererReady(win.webContents.id))
    },
    getSettings: () => ({ targetLang: 'zh-Hans', styleHint: '', keepProperNouns: false }),
    getEngine: () => fakeEngine,
    engineDetail: () => 'test',
    ensureFreshToken: async () => null,
    chatgptAuthProblem: async () => null,
    errorText: (e) => String(e),
    t: (id) => id,
    ocr: {
      setPinned: (on) => { pinnedState.ocr = on },
      recognize: async () => mockOcrLines
    },
    setLocalPinned: (on) => { pinnedState.local = on },
    isOverlayActive: () => false,
    hideOverlays: async () => { pinnedState.overlaysHidden++ },
    onActiveChanged: () => { pinnedState.activeChanges++ },
    scheduleSaveModelCaps: noop,
    logError: (ctx, err) => loggedErrors.push(`${ctx}: ${err?.message ?? err}`)
  })

  const initLines = [makeLine(1, 'Initial frame subtitle', 10, 10, 220, 24)]
  const initBlocks = [{ key: 'init0', lineIds: [1], source: 'Initial frame subtitle', translation: '首帧继承译文' }]
  await ctl.start({
    displayId: 1,
    rect: { x: 100, y: 500, w: 400, h: 90 },
    targetLang: 'zh-Hans',
    initialLines: initLines,
    initialBlocks: initBlocks,
    initialScale: 1
  })

  assert.equal(ctl.isActive(), true)
  assert.equal(ctl.isLocked(), true)
  assert.equal(pinnedState.overlaysHidden, 1, 'starting live mode must immediately dismiss dark fullscreen capture overlay')
  assert.equal(pinnedState.ocr, true)
  assert.equal(pinnedState.local, true)

  const viewWin = createdWindows.find((w) => w.role === 'view')
  const pillWin = createdWindows.find((w) => w.role === 'pill')
  assert.ok(viewWin && pillWin)
  assert.equal(viewWin.ignoreMouse, true, 'locked LiveViewWin must enable 100% OS mouse click-through')
  assert.equal(pillWin.ignoreMouse, false, 'LivePillWin must remain clickable to unlock or close')

  const firstRender = viewWin.sent.find((m) => m.channel === 'live:render')?.payload
  assert.equal(firstRender.translatedText, '首帧继承译文', 'initial screenshot selection result must appear in 0ms without re-translating')
  assert.equal(engineCalls.length, 0)

  ctl.toggleLock(false)
  assert.equal(ctl.isLocked(), false)
  assert.equal(viewWin.ignoreMouse, false, 'unlocked LiveViewWin must accept mouse drag and resize')

  const prevRenders = viewWin.sent.filter((m) => m.channel === 'live:render').length
  ctl.applyPatch({ mode: 'overlay' })
  const afterModeRenders = viewWin.sent.filter((m) => m.channel === 'live:render').length
  assert.ok(afterModeRenders > prevRenders, 'switching detached <-> overlay must immediately re-render existing snapshot')

  mockOcrLines = [makeLine(2, 'New dynamic dialogue line!', 12, 12, 260, 24)]
  ctl.applyPatch({ mode: 'detached', locked: true })
  assert.equal(viewWin.ignoreMouse, true, 're-locking restores OS click-through')
  await waitFor(() => viewWin.sent.filter((m) => m.channel === 'live:render').at(-1)?.payload.translatedText === '译:New dynamic dialogue line!')
  assert.equal(engineCalls.length, 1)

  // 视频画面切到已经是目标语言的原生中文字幕 -> 自动跳过翻译并清空上一句残留外语译文
  mockOcrLines = [makeLine(3, '第二章：已经是原生中文字幕，无需再翻译。', 12, 12, 320, 24, 0.99)]
  await waitFor(() => loggedErrors.length > 0 || viewWin.sent.filter((m) => m.channel === 'live:render').at(-1)?.payload.translatedText === '')
  assert.deepEqual(loggedErrors, [])
  assert.equal(engineCalls.length, 1, 'already-target-language text must not call translation API')

  ctl.stop()
  assert.equal(ctl.isActive(), false)
  assert.equal(pinnedState.ocr, false)
  assert.equal(pinnedState.local, false)
  assert.equal(viewWin.visible, false)
  assert.equal(pillWin.visible, false)
})

test('LiveTranslationController v2.1.2: pre-configured defaults, pill hover dashed preview + cursor watchdog, unified pill-region drag while locked, and OS mouse-release auto-end', async () => {
  const createdWindows = []
  const cursorPoint = { x: 450, y: 480 }
  let physicalMouseDown = true
  let pillTopmostCalls = 0
  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      this.visible = false
      this.destroyed = false
      this.ignoreMouse = null
      this.sent = []
      const id = createdWindows.length + 1
      this.webContents = Object.assign(new EventEmitter(), {
        id,
        isCrashed: () => false,
        send: (channel, payload) => this.sent.push({ channel, payload })
      })
      createdWindows.push(this)
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
    isVisible() { return this.visible }
    showInactive() { this.visible = true }
    hide() { this.visible = false }
    setMenu() {}
    setOpacity() {}
    setAlwaysOnTop() {}
    moveTop() {}
    setIgnoreMouseEvents(ignore) { this.ignoreMouse = ignore }
    getBounds() { return { ...this.bounds } }
    setBounds(b) { this.bounds = { ...b } }
    getNativeWindowHandle() { return Buffer.alloc(8, this.role === 'pill' ? 2 : 1) }
  }

  const { LiveTranslationController } = bundleModule('src/main/live.ts', {
    electron: {
      BrowserWindow: FakeBrowserWindow,
      screen: {
        getAllDisplays: () => [display],
        getPrimaryDisplay: () => display,
        getDisplayMatching: () => display,
        getDisplayNearestPoint: () => display,
        getCursorScreenPoint: () => ({ ...cursorPoint })
      }
    },
    './live-capture': {
      configureLiveWindowNative: noop,
      LiveRegionCapturer: class {
        refreshSession() {}
        dispose() {}
        async capture(rect) {
          return { display, width: rect.w, height: rect.h, scale: 1, rgba: makeFrame(rect.w, rect.h, [25, 30, 35]) }
        }
      }
    },
    './ocr-language': { matchesTargetLanguage },
    './winapi': {
      ensureTopmost: (hwnd) => { if (hwnd === 2) pillTopmostCalls++ },
      hideWindowNative: noop,
      hwndOf: (buf) => buf[0],
      mouseButtonDown: () => physicalMouseDown
    },
    './macos': { configureMacOverlay: noop, isMac: false, macMouseButtonDown: () => null, reportScreenCaptureDenied: noop }
  })

  let ctl
  ctl = new LiveTranslationController({
    preload: '/preload.js',
    appIcon: '/icon.png',
    isAutotest: false,
    loadPage: (win, _page, query) => {
      win.role = query?.role
      setImmediate(() => ctl.markRendererReady(win.webContents.id))
    },
    getSettings: () => ({
      targetLang: 'zh-Hans',
      styleHint: '',
      keepProperNouns: false,
      liveMode: 'overlay',
      liveBilingual: true,
      liveFontSize: 26,
      liveSlowTyping: true
    }),
    getEngine: () => null,
    engineDetail: () => 'test',
    ensureFreshToken: async () => null,
    chatgptAuthProblem: async () => null,
    errorText: (e) => String(e),
    t: (id) => id,
    ocr: { setPinned: noop, recognize: async () => [] },
    setLocalPinned: noop,
    isOverlayActive: () => false,
    hideOverlays: async () => {},
    onActiveChanged: noop,
    scheduleSaveModelCaps: noop,
    logError: noop
  })

  await ctl.start({
    displayId: 1,
    rect: { x: 200, y: 500, w: 360, h: 80 },
    targetLang: 'zh-Hans'
  })

  const viewWin = createdWindows.find((w) => w.role === 'view')
  const pillWin = createdWindows.find((w) => w.role === 'pill')
  const latestState = () => viewWin.sent.filter((m) => m.channel === 'live:state').at(-1)?.payload

  // 1. 预配置默认项生效
  assert.equal(latestState().mode, 'overlay')
  assert.equal(latestState().bilingual, true)
  assert.equal(latestState().fontSize, 26)
  assert.equal(latestState().slowTyping, true)
  assert.equal(latestState().pillHovered, false)
  assert.equal(latestState().dragging, false)

  // 切回悬浮字幕模式以便同时校验字幕条联动与防遮挡停靠
  ctl.applyPatch({ mode: 'detached' })

  // 2. 鼠标移入小锁胶囊 -> pillHovered = true；光标快速划出胶囊范围（即使未收到 mouseleave）180ms 守护自动复位
  const pb0 = pillWin.getBounds()
  cursorPoint.x = pb0.x + 12
  cursorPoint.y = pb0.y + 10
  ctl.onPillHover(true)
  assert.equal(latestState().pillHovered, true, 'hovering lock pill must broadcast pillHovered=true for dashed region outline')

  cursorPoint.x = pb0.x + 500
  cursorPoint.y = pb0.y + 300
  await waitFor(() => latestState().pillHovered === false, 1000)

  // 3. 锁定态按住小锁胶囊直接拖拽 -> 翻译选区、悬浮字幕条与小锁胶囊一体同步移动，绝不脱离或被挡住
  const beforeDrag = latestState()
  const startReg = { ...beforeDrag.region }
  const startSub = { ...beforeDrag.subtitle }
  const startPill = pillWin.getBounds()
  cursorPoint.x = startPill.x + 16
  cursorPoint.y = startPill.y + 12
  physicalMouseDown = true
  const topmostBefore = pillTopmostCalls

  ctl.beginPointer({ kind: 'move', target: 'pill' })
  assert.equal(latestState().dragging, true)

  cursorPoint.x += 120
  cursorPoint.y += 65
  await waitFor(() => latestState().region.x === startReg.x + 120 && latestState().region.y === startReg.y + 65)

  const moved = latestState()
  assert.equal(moved.subtitle.x, startSub.x + 120, 'auto-docked subtitle bar must move together with region when dragging pill')
  assert.equal(moved.subtitle.y, startSub.y + 65)
  const movedPill = pillWin.getBounds()
  assert.equal(movedPill.x - startPill.x, 120, 'lock pill must stay docked to region without independent drift')
  assert.equal(movedPill.y - startPill.y, 65)
  const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
  const pillRect = { x: movedPill.x, y: movedPill.y, w: movedPill.width, h: movedPill.height }
  assert.equal(overlaps(pillRect, moved.region), false, 'docked pill must not occlude translation region')
  assert.equal(overlaps(pillRect, moved.subtitle), false, 'docked pill must not collide with subtitle bar')
  assert.ok(pillTopmostCalls > topmostBefore, 'pill window Z-order must be re-asserted above LiveViewWin during drag')

  // 4. 模拟在免激活小窗外物理松开鼠标按键（无 endPointer IPC）-> 16ms 内自动终止拖拽，绝不卡死解锁按钮
  physicalMouseDown = false
  await waitFor(() => latestState().dragging === false, 500)
  assert.equal(pillWin.ignoreMouse, false, 'pill window must remain clickable after drag release')

  // 松手后再移动鼠标，区域与胶囊不再误跟随滑动，且点击解锁立刻生效
  const settledReg = { ...latestState().region }
  cursorPoint.x += 90
  cursorPoint.y += 40
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(plain(latestState().region), settledReg, 'cursor motion after physical mouse-up must never keep dragging')
  ctl.toggleLock(false)
  assert.equal(ctl.isLocked(), false, 'unlocking after drag must immediately succeed')

  ctl.destroy()
})

test('v2.1.3 live overlay mode: detects covered-region source font size (1x/2x HiDPI + noise resistance) and dynamically expands overlayRect & viewBounds without truncation', async () => {
  const { estimateLiveOverlayStyle } = bundleModule('src/renderer/src/live/overlay-style.ts', {}, { Intl })

  // 1. 像素级笔画高度精确识别字号，并用字符数加权中位数过滤 2 字符杂点干扰
  const mkStrokeColors = (w, inkT, inkB, bg = '#151822', fg = '#f2f4f8', center = true) => ({
    bg,
    fg,
    bold: false,
    center,
    right: false,
    freeL: 80,
    freeR: 80,
    inkTop: new Array(w).fill(inkT),
    inkBot: new Array(w).fill(inkB - 1)
  })

  // 24px 英文主字幕（同时含大写上伸与 g/y 下伸，inkFactor = 0.95 -> 笔画高度 ≈ 22.8px -> 3..26 = 23px）+ 1 个 11px 角标杂点
  const mainLine = makeLine(1, 'The storm is approaching fast, stay close to the campfire!', 70, 12, 460, 29, 0.98)
  const noiseLine = makeLine(2, 'HD', 8, 4, 24, 13, 0.85)
  const style1x = estimateLiveOverlayStyle({
    lines: [noiseLine, mainLine],
    colors: {
      1: mkStrokeColors(460, 3, 26, '#141824', '#f5f6fa', true),
      2: mkStrokeColors(24, 2, 11, '#141824', '#99a0b0', false)
    },
    scale: 1,
    targetLang: 'zh-Hans',
    regionWidthCss: 600,
    paragraphCount: 1
  })
  // 23 / 0.95 = 24.21px，英文 -> 中文视觉补偿 ×0.92 ≈ 22.25px（绝不会被 11px 角标拉小）
  assert.ok(style1x.fontSize >= 21.5 && style1x.fontSize <= 23.5, `expected ~22.25px, got ${style1x.fontSize}`)
  assert.equal(style1x.align, 'center', 'centered movie subtitle should stay center-aligned')

  // 2x Retina 缩放下日文对话（48px 物理笔画 / 0.87 ≈ 55.17px 物理字号 -> 除以 scale=2 ≈ 27.5px CSS 字号）
  const jpLine = makeLine(10, '夜明け前に北の砦へ向かわなければならない', 20, 18, 760, 58, 0.99)
  const style2x = estimateLiveOverlayStyle({
    lines: [jpLine],
    colors: {
      10: mkStrokeColors(760, 5, 53, '#f4efe2', '#888278', false) // 故意给低对比灰字，验证自动提亮深色字
    },
    scale: 2,
    targetLang: 'zh-Hans',
    regionWidthCss: 480,
    paragraphCount: 2
  })
  assert.ok(style2x.fontSize >= 26.5 && style2x.fontSize <= 28.5, `expected ~27.5px on 2x scale, got ${style2x.fontSize}`)
  assert.equal(style2x.isDarkBg, false, 'light parchment dialogue box must use light theme')
  assert.equal(style2x.align, 'start', 'left-aligned dialogue box must align to reading start')
  assert.notEqual(style2x.fg.toLowerCase(), '#888278', 'low-contrast foreground must be boosted for readability')

  // 2. LiveTranslationController overlay 模式：流式 partial 实时推送 + 多行同字号长译文超框自动扩高（含贴底上移防裁切）
  const createdWindows = []
  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1
  }
  let frameSeq = 1
  let ocrLines = [makeLine(1, 'A very long dramatic line near bottom of screen', 30, 8, 440, 28, 0.98)]

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super()
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      this.visible = false
      this.destroyed = false
      this.ignoreMouse = null
      this.sent = []
      const id = createdWindows.length + 1
      this.webContents = Object.assign(new EventEmitter(), {
        id,
        isCrashed: () => false,
        send: (channel, payload) => this.sent.push({ channel, payload })
      })
      createdWindows.push(this)
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
    isVisible() { return this.visible }
    showInactive() { this.visible = true }
    hide() { this.visible = false }
    setMenu() {}
    setOpacity() {}
    setAlwaysOnTop() {}
    moveTop() {}
    setIgnoreMouseEvents(ignore) { this.ignoreMouse = ignore }
    getBounds() { return { ...this.bounds } }
    setBounds(b) { this.bounds = { ...b } }
    getNativeWindowHandle() { return Buffer.alloc(8, this.role === 'pill' ? 2 : 1) }
  }

  const { LiveTranslationController } = bundleModule('src/main/live.ts', {
    electron: {
      BrowserWindow: FakeBrowserWindow,
      screen: {
        getAllDisplays: () => [display],
        getPrimaryDisplay: () => display,
        getDisplayMatching: () => display,
        getDisplayNearestPoint: () => display,
        getCursorScreenPoint: () => ({ x: 400, y: 400 })
      }
    },
    './live-capture': {
      configureLiveWindowNative: noop,
      LiveRegionCapturer: class {
        refreshSession() {}
        dispose() {}
        async capture(rect) {
          const v = (frameSeq++ * 43) % 230
          return { display, width: rect.w, height: rect.h, scale: 1, rgba: makeFrame(rect.w, rect.h, [v, 28, 36]) }
        }
      }
    },
    './ocr-language': { matchesTargetLanguage },
    './winapi': { ensureTopmost: noop, hideWindowNative: noop, hwndOf: (b) => b[0], mouseButtonDown: () => false },
    './macos': { configureMacOverlay: noop, isMac: false, macMouseButtonDown: () => null, reportScreenCaptureDenied: noop }
  })

  let ctl
  const fakeEngine = {
    name: 'overlay-stream-engine',
    warm: noop,
    dispose: noop,
    translate: async () => ({ firstTokenMs: 1 }),
    translateSubtitle: async (req, onEvent) => {
      for (const it of req.items) {
        onEvent({ type: 'partial', index: it.index, text: '这是一段保持原字号、' })
        await new Promise((r) => setTimeout(r, 40))
        onEvent({ type: 'segment', index: it.index, translation: '这是一段保持原字号、绝不缩小也不截断的三行完整长句译文！' })
      }
      return { firstTokenMs: 4 }
    }
  }

  ctl = new LiveTranslationController({
    preload: '/preload.js',
    appIcon: '/icon.png',
    isAutotest: false,
    loadPage: (win, _page, query) => {
      win.role = query?.role
      setImmediate(() => ctl.markRendererReady(win.webContents.id))
    },
    getSettings: () => ({
      targetLang: 'zh-Hans',
      styleHint: '',
      keepProperNouns: false,
      liveMode: 'overlay',
      liveBilingual: false,
      liveFontSize: 20,
      liveSlowTyping: false
    }),
    getEngine: () => fakeEngine,
    engineDetail: () => 'test',
    ensureFreshToken: async () => null,
    chatgptAuthProblem: async () => null,
    errorText: (e) => String(e),
    t: (id) => id,
    ocr: { setPinned: noop, recognize: async () => ocrLines },
    setLocalPinned: noop,
    isOverlayActive: () => false,
    hideOverlays: async () => {},
    onActiveChanged: noop,
    scheduleSaveModelCaps: noop,
    logError: noop
  })

  // 选区紧贴 1080p 屏幕底部：y=990, h=46（底部仅剩 44px）
  await ctl.start({
    displayId: 1,
    rect: { x: 300, y: 990, w: 500, h: 46 },
    targetLang: 'zh-Hans'
  })

  const viewWin = createdWindows.find((w) => w.role === 'view')
  const pillWin = createdWindows.find((w) => w.role === 'pill')
  const latestState = () => viewWin.sent.filter((m) => m.channel === 'live:state').at(-1)?.payload

  await waitFor(() =>
    viewWin.sent.some((m) => m.channel === 'live:render' && m.payload.streaming === true && m.payload.translatedText.includes('保持原字号'))
  )
  await waitFor(() =>
    viewWin.sent.filter((m) => m.channel === 'live:render').at(-1)?.payload.translatedText ===
    '这是一段保持原字号、绝不缩小也不截断的三行完整长句译文！'
  )

  // 模拟渲染层测量出同字号 3 行完整译文高度为 138px（远大于选区高度 46px）
  ctl.onSubtitleHeight(138)
  const expanded = latestState()
  assert.equal(expanded.overlayRect.h, 138, 'overlayRect must expand to fit full equal-fontsize multiline translation')
  assert.equal(expanded.overlayRect.y, 1080 - 6 - 138, 'near bottom edge, expanded overlayRect must shift upward so bottom line is never clipped off-screen')
  assert.ok(expanded.overlayRect.y <= expanded.region.y && expanded.overlayRect.y + expanded.overlayRect.h >= expanded.region.y + expanded.region.h, 'shifted overlayRect must still completely cover original subtitle region')
  assert.ok(viewWin.getBounds().height >= 138 + 40, 'LiveViewWin BrowserWindow height must expand so OS window never clips multiline overlay')

  const pb = pillWin.getBounds()
  assert.ok(pb.y + pb.height <= expanded.overlayRect.y - 4, 'lock pill must automatically dock above upwardly-expanded overlayRect without overlap')

  // 画面切回原生中文字幕 -> 清空译文并将 overlayRect 收回原选区高度 46px
  ocrLines = [makeLine(2, '原生中文画面，无需遮挡。', 30, 8, 320, 28, 0.99)]
  await waitFor(() => viewWin.sent.filter((m) => m.channel === 'live:render').at(-1)?.payload.translatedText === '')
  assert.equal(latestState().overlayRect.h, 46, 'clearing overlay text must shrink overlayRect back to region height')

  ctl.destroy()
})

test('OcrClient.setPinned and PaddleOcr worker keep-alive prevent idle model unload and survive worker crash recovery', async () => {
  const workers = []
  class Worker extends EventEmitter {
    constructor(file, options) { super(); Object.assign(this, { file, options, sent: [] }); workers.push(this) }
    unref() {}
    postMessage(msg) { this.sent.push(msg) }
  }
  const { code } = transformSync(readFileSync(resolve(root, 'src/main/ocr-client.ts'), 'utf8'), { loader: 'ts', format: 'cjs' })
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    process: { platform: 'win32' },
    __dirname: '/app/out/main',
    Atomics,
    Int32Array,
    SharedArrayBuffer,
    Error,
    require: (id) => (id === 'node:worker_threads' ? { Worker } : id === './ocr-protocol' ? { OCR_STATE: { stop: 0, busy: 1 } } : require(id))
  })
  const client = new mod.exports.OcrClient('models')
  client.setPinned(true)
  assert.equal(workers.length, 0, 'pinning before worker creation must not eagerly spawn ONNX thread')

  const firstInit = client.init()
  assert.equal(workers.length, 1)
  assert.equal(workers[0].sent[0].pin, true, 'newly spawned worker must inherit active pin state')

  // 模拟工作线程崩溃退出后重拉起，仍然自动继承保活锁
  workers[0].emit('exit', 1)
  await assert.rejects(firstInit, /exited/)
  void client.init().catch(noop)
  assert.equal(workers.length, 2)
  assert.equal(workers[1].sent[0].pin, true, 'respawned worker after crash must also inherit active pin state')

  client.setPinned(false)
  assert.equal(workers[1].sent.at(-1).pin, false)
})

test('all 12 UI locale bundles define complete live-translation strings and preserve no-LiveCache invariant', () => {
  const locales = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'de', 'es', 'fr', 'it', 'pt', 'ru', 'vi']
  const requiredKeys = [
    'home.live',
    'sc.live',
    'tray.liveUnlock',
    'tray.liveLock',
    'tray.liveStop',
    'tb.live',
    'live.toolbarLabel',
    'live.lockAndRun',
    'live.lockTip',
    'live.unlockTip',
    'live.dragRegionTip',
    'live.modeDetached',
    'live.modeOverlay',
    'live.modeSwitchTip',
    'live.bilingual',
    'live.bilingualTip',
    'live.fontDec',
    'live.fontInc',
    'live.slowTyping',
    'live.slowTypingTip',
    'live.pause',
    'live.resume',
    'live.closeTip',
    'live.waiting',
    'live.pausedBadge',
    'live.regionHint',
    'live.subtitleHint',
    'tr.liveTitle',
    'tr.liveIntro',
    'tr.liveMode',
    'tr.liveModeDesc',
    'tr.liveDetachedDesc',
    'tr.liveOverlayDesc',
    'tr.liveBilingual',
    'tr.liveBilingualDesc',
    'tr.liveFontSize',
    'tr.liveFontSizeDesc',
    'tr.liveSlowTyping',
    'tr.liveSlowTypingDesc'
  ]
  for (const loc of locales) {
    const mod = bundleModule(`src/shared/i18n/${loc}.ts`)
    const dict = Object.values(mod)[0]
    for (const k of requiredKeys) {
      assert.equal(typeof dict[k], 'string', `${loc} missing key ${k}`)
      assert.ok(dict[k].trim().length > 0, `${loc} has empty translation for ${k}`)
    }
  }

  for (const rel of ['src/core/live-stabilizer.ts', 'src/main/live.ts', 'src/main/live-capture.ts', 'src/main/index.ts']) {
    const src = readFileSync(resolve(root, rel), 'utf8')
    assert.equal(/LiveCache|live-cache|liveCache/.test(src), false, `${rel} must never reintroduce pre-grouping partial LiveCache splicing`)
  }
})
