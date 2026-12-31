// PP-OCRv6 (small) 文字检测 + 识别，基于 onnxruntime-node（优先 DirectML GPU）
// 只做屏幕截图场景需要的部分：水平/竖排文字行，不做透视矫正
// 加载与推理会同步占住所在线程，应用里只在 ocr-worker 线程使用；主进程走 ocr-client
import type * as ortTypes from 'onnxruntime-node'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OcrLine, Rect } from '../shared/types'
import { unfoldVertical } from './ocr-vertical'

export interface RgbaImage {
  data: Uint8Array
  width: number
  height: number
}

const DET_THRESH = 0.2
const DET_BOX_THRESH = 0.45
const DET_UNCLIP = 1.4
const DET_MAX_SIDE = 3200
const CPU_MAX_SIDE = 1600
const CPU_MAX_PIXELS = 1_500_000
const DET_PAD = 16 // 检测图四周留白（检测空间像素），防止贴边文字漏检
const REC_H = 48
const REC_MIN_W = 320
/** 空闲 5 分钟无截图后自动释放 ORT 会话与内存池（数百 MB），下次按快捷键框选时后台重新预热 */
const IDLE_RELEASE_MS = 5 * 60_000

let ortLib: typeof ortTypes | null = null
function getOrt(): typeof ortTypes {
  // 懒加载原生绑定，避免开机自启或未截图时提前把 onnxruntime / DirectML 载入常驻内存
  return (ortLib ??= require('onnxruntime-node') as typeof ortTypes)
}

// 归一化查表：Paddle 按 BGR 通道顺序做 (x/255 - mean) / std
const DET_LUT = [0, 1, 2].map((c) => {
  const mean = [0.485, 0.456, 0.406][c]
  const std = [0.229, 0.224, 0.225][c]
  const t = new Float32Array(256)
  for (let v = 0; v < 256; v++) t[v] = (v / 255 - mean) / std
  return t
})
const REC_LUT = (() => {
  const t = new Float32Array(256)
  for (let v = 0; v < 256; v++) t[v] = v / 127.5 - 1
  return t
})()

interface Box {
  rect: Rect
  vertical: boolean
}

export class PaddleOcr {
  private det!: ortTypes.InferenceSession
  private rec!: ortTypes.InferenceSession
  private dict: string[] = []
  private ready: Promise<void> | null = null
  private releasing: Promise<void> | null = null
  private initialized = false
  private activeCount = 0
  private pinned = false
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  /** 复用的前后处理缓冲区，消除每次截图高达上百 MB 的 TypedArray 分配与缺页中断；空闲时随会话一并释放 */
  private detBuf: ArrayBuffer | null = null
  private seenBuf: ArrayBuffer | null = null
  private stackBuf: ArrayBuffer | null = null
  private recBuf: ArrayBuffer | null = null
  /** 识别模型是否已在图里做了 ArgMax（scripts/patch-rec.py） */
  private recArgmax = false
  /** 排在最后的一次识别；上面的缓冲区是共用的，必须逐个执行 */
  private tail: Promise<unknown> = Promise.resolve()
  /** 实际使用的推理后端 */
  provider: 'dml' | 'cpu' = process.platform === 'win32' ? 'dml' : 'cpu'
  /** 最近一次识别各阶段耗时（ms） */
  timing: Record<string, number> = {}

  /** native：包住每一次 ONNX Runtime 原生调用，供工作线程在退出时安全停下 */
  constructor(
    private modelDir: string,
    private native: <T>(op: () => Promise<T>) => Promise<T> = (op) => op()
  ) {}

  /** 不触发模型加载与 GPU 预热的后端查询，供设置页展示 */
  expectedProvider(): 'dml' | 'cpu' {
    return this.provider
  }

  /** 实时翻译会话期间保持 ORT 会话常驻，关闭实时会话后恢复 5 分钟空闲释放 */
  setPinned(on: boolean) {
    this.pinned = on
    if (on) this.clearIdleTimer()
    else if (this.initialized && this.activeCount === 0) this.scheduleIdleRelease()
  }

  private clearIdleTimer() {
    if (!this.idleTimer) return
    if (typeof clearTimeout === 'function') clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private scheduleIdleRelease() {
    this.clearIdleTimer()
    if (this.pinned || typeof setTimeout !== 'function') return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.activeCount === 0 && !this.pinned) void this.release()
    }, IDLE_RELEASE_MS)
    this.idleTimer.unref?.()
  }

  async release(): Promise<void> {
    this.clearIdleTimer()
    if (this.activeCount > 0) return
    if (this.releasing) return this.releasing
    this.detBuf = null
    this.seenBuf = null
    this.stackBuf = null
    this.recBuf = null
    if (!this.initialized) return
    this.initialized = false
    this.ready = null
    const det = this.det as Partial<ortTypes.InferenceSession> | undefined
    const rec = this.rec as Partial<ortTypes.InferenceSession> | undefined
    const job = this.native(() => Promise.allSettled([det?.release?.(), rec?.release?.()]))
      .then(() => {})
      .finally(() => {
        if (this.releasing === job) this.releasing = null
      })
    this.releasing = job
    await job
  }

  init(): Promise<void> {
    this.clearIdleTimer()
    if (!this.ready) {
      this.ready = (async () => {
        // 等上一次闲置释放结束再加载，避免原生释放与新建并发导致 S.busy 被提前清零
        if (this.releasing) await this.releasing
        const ort = await this.native(async () => getOrt())
        // Windows 优先 DirectML（GPU）；macOS 用 ONNX Runtime CPU 后端。
        const create = async (ep: 'dml' | 'cpu') => {
          const opts: ortTypes.InferenceSession.SessionOptions = {
            graphOptimizationLevel: 'all',
            executionProviders: [ep],
            executionMode: 'sequential',
            enableMemPattern: ep !== 'dml',
            logSeverityLevel: 3,
            ...(ep === 'cpu'
              ? {
                  intraOpNumThreads: 4,
                  // 内存池会按最大输入尺寸一直占着（真实截图约 1 GB），直到闲置释放。Mac 实测关掉只多约 2% 指令数；
                  // Windows 的 CPU 后备路径未实测（安卓上关掉会慢约 1.7 倍，而用户在等识别结果），保持开启。
                  enableCpuMemArena: process.platform !== 'darwin',
                  extra: { session: { intra_op: { allow_spinning: '0' } } }
                }
              : {})
          }
          const det = await this.native(() => ort.InferenceSession.create(join(this.modelDir, 'det.onnx'), opts))
          try {
            const rec = await this.native(() => ort.InferenceSession.create(join(this.modelDir, 'rec.onnx'), opts))
            return [det, rec] as const
          } catch (err) {
            await this.native(() => Promise.allSettled([det.release?.()]))
            throw err
          }
        }
        if (process.platform === 'win32') {
          try {
            ;[this.det, this.rec] = await create('dml')
            this.provider = 'dml'
          } catch {
            ;[this.det, this.rec] = await create('cpu')
            this.provider = 'cpu'
          }
        } else {
          ;[this.det, this.rec] = await create('cpu')
          this.provider = 'cpu'
        }
        this.recArgmax = this.rec.outputNames.includes('best_idx')
        if (!this.dict.length) {
          const lines = readFileSync(join(this.modelDir, 'rec_dict.txt'), 'utf8').split(/\r?\n/)
          if (lines[lines.length - 1] === '') lines.pop()
          // CTC: 0 = blank, 1..N = 字典, N+1 = 空格
          this.dict = ['', ...lines, ' ']
        }
        // 预热几种常见尺寸，GPU 首次遇到新形状需要编译
        const warm = (w: number, h: number) => {
          const d = new Uint8Array(w * h * 4).fill(255)
          for (let y = (h / 2 - 6) | 0; y < h / 2 + 6; y++) for (let x = 20; x < w - 20; x += 3) d.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3)
          return this.run({ data: d, width: w, height: h })
        }
        // CPU has no GPU shape compilation. Do not make the first capture wait
        // for two synthetic detector + recognizer passes on a Retina Mac.
        if (this.provider === 'dml') {
          const yieldTurn = () =>
            typeof setImmediate === 'function' ? new Promise<void>((r) => setImmediate(r)) : Promise.resolve()
          if (this.activeCount === 0) {
            await yieldTurn()
            if (this.activeCount === 0) await warm(640, 360)
          }
          if (this.activeCount === 0) {
            await yieldTurn()
            if (this.activeCount === 0) await warm(1280, 720)
          }
        }
        this.initialized = true
        if (this.activeCount === 0) this.scheduleIdleRelease()
      })().catch((err) => {
        this.ready = null
        throw err
      })
    }
    return this.ready
  }

  /** canceled：加载或排队期间选区已改变 / 遮罩已关闭的请求不再识别，返回空结果 */
  async recognize(img: RgbaImage, canceled: () => boolean = () => false): Promise<OcrLine[]> {
    this.clearIdleTimer()
    this.activeCount++
    try {
      await this.init()
      const job = this.tail.then(() => (canceled() ? [] : this.run(img, canceled)))
      this.tail = job.catch(() => {})
      return await job
    } finally {
      if (--this.activeCount === 0 && this.initialized) this.scheduleIdleRelease()
    }
  }

  private allocF32(slot: 'detBuf' | 'recBuf', len: number): Float32Array {
    const bytes = len * 4
    if (!this[slot] || this[slot]!.byteLength < bytes) this[slot] = new ArrayBuffer(bytes)
    return new Float32Array(this[slot]!, 0, len)
  }

  private allocSeen(len: number): Uint8Array {
    if (!this.seenBuf || this.seenBuf.byteLength < len) this.seenBuf = new ArrayBuffer(len)
    const out = new Uint8Array(this.seenBuf, 0, len)
    out.fill(0)
    return out
  }

  private allocStack(len: number): Int32Array {
    const bytes = len * 4
    if (!this.stackBuf || this.stackBuf.byteLength < bytes) this.stackBuf = new ArrayBuffer(bytes)
    return new Int32Array(this.stackBuf, 0, len)
  }

  private async run(img: RgbaImage, canceled: () => boolean = () => false): Promise<OcrLine[]> {
    const t0 = performance.now()
    const boxes = await this.detect(img)
    this.timing = { det: performance.now() - t0 }
    if (!boxes.length || canceled()) return []
    const t1 = performance.now()
    const texts = await this.recognizeBoxes(img, boxes, canceled)
    this.timing.rec = performance.now() - t1
    if (canceled()) return []
    // 低置信度的行也保留位置，由模型看图补全（例如 OCR 不支持的韩文）
    return boxes.map((b, i) => ({
      id: i + 1,
      text: texts[i].text,
      score: +texts[i].score.toFixed(3),
      box: b.rect,
      vertical: b.vertical || undefined,
      rotation: texts[i].rotation,
      cx: b.vertical ? undefined : texts[i].cx
    }))
  }

  // ---------------------------------------------------------------- 检测
  private async detect(img: RgbaImage): Promise<Box[]> {
    const ort = getOrt()
    const { width: W, height: H, data } = img
    // 小图放大以提升细小文字的检出率；大图限制最长边
    let scale = Math.min(2, Math.max(1, 960 / Math.max(W, H)))
    scale = this.provider === 'cpu'
      ? Math.min(1, (CPU_MAX_SIDE - DET_PAD * 2) / Math.max(W, H), Math.sqrt(CPU_MAX_PIXELS / (W * H)))
      : Math.min(scale, (DET_MAX_SIDE - DET_PAD * 2) / Math.max(W, H))
    const cw = Math.round(W * scale)
    const ch = Math.round(H * scale)
    const dw = Math.ceil((cw + DET_PAD * 2) / 32) * 32
    const dh = Math.ceil((ch + DET_PAD * 2) / 32) * 32
    const plane = dw * dh
    const input = this.allocF32('detBuf', 3 * plane)
    const [lb, lg, lr] = DET_LUT

    // 只填充四周留白区域，避免先把整张 3*plane 写一遍再覆盖中间 96% 的像素
    const bg = borderMean(img)
    const fillPlanePads = (base: number, val: number) => {
      input.fill(val, base, base + DET_PAD * dw)
      input.fill(val, base + (DET_PAD + ch) * dw, base + dh * dw)
      const rightStart = DET_PAD + cw
      for (let y = DET_PAD; y < DET_PAD + ch; y++) {
        const row = base + y * dw
        input.fill(val, row, row + DET_PAD)
        input.fill(val, row + rightStart, row + dw)
      }
    }
    fillPlanePads(0, lb[bg[2]])
    fillPlanePads(plane, lg[bg[1]])
    fillPlanePads(2 * plane, lr[bg[0]])

    if (cw === W && ch === H) {
      for (let y = 0; y < H; y++) {
        let s = y * W * 4
        let d = (y + DET_PAD) * dw + DET_PAD
        for (let x = 0; x < W; x++, s += 4, d++) {
          input[d] = lb[data[s + 2]]
          input[plane + d] = lg[data[s + 1]]
          input[2 * plane + d] = lr[data[s]]
        }
      }
    } else {
      const cols = axisTable(cw, W, 0, W)
      const rows = axisTable(ch, H, 0, H)
      for (let y = 0; y < ch; y++) {
        const r0 = rows.i0[y] * W
        const r1 = rows.i1[y] * W
        const ay = rows.a[y]
        let d = (y + DET_PAD) * dw + DET_PAD
        for (let x = 0; x < cw; x++, d++) {
          const ax = cols.a[x]
          const p00 = (r0 + cols.i0[x]) * 4
          const p10 = (r0 + cols.i1[x]) * 4
          const p01 = (r1 + cols.i0[x]) * 4
          const p11 = (r1 + cols.i1[x]) * 4
          const tR = data[p00] + (data[p10] - data[p00]) * ax
          const bR = data[p01] + (data[p11] - data[p01]) * ax
          const tG = data[p00 + 1] + (data[p10 + 1] - data[p00 + 1]) * ax
          const bG = data[p01 + 1] + (data[p11 + 1] - data[p01 + 1]) * ax
          const tB = data[p00 + 2] + (data[p10 + 2] - data[p00 + 2]) * ax
          const bB = data[p01 + 2] + (data[p11 + 2] - data[p01 + 2]) * ax
          input[d] = lb[(tB + (bB - tB) * ay + 0.5) | 0]
          input[plane + d] = lg[(tG + (bG - tG) * ay + 0.5) | 0]
          input[2 * plane + d] = lr[(tR + (bR - tR) * ay + 0.5) | 0]
        }
      }
    }

    const res = await this.native(() => this.det.run({ x: new ort.Tensor('float32', input, [1, 3, dh, dw]) }))
    const prob = res[this.det.outputNames[0]].data as Float32Array

    // 8 邻域连通域（先判 prob 阈值再读 seen；坐标打包为 (py << 16) | px 省去内层除法取模；直接对候选框求和省去 47MB Float64 积分图）
    const seen = this.allocSeen(plane)
    const stack = this.allocStack(plane)
    const boxes: Box[] = []
    for (let py0 = 0, start = 0; py0 < dh; py0++) {
      for (let px0 = 0; px0 < dw; px0++, start++) {
        if (prob[start] <= DET_THRESH || seen[start]) continue
        let sp = 0
        stack[sp++] = (py0 << 16) | px0
        seen[start] = 1
        let minX = dw, minY = dh, maxX = 0, maxY = 0, area = 0
        while (sp) {
          const packed = stack[--sp]
          const px = packed & 0xffff
          const py = packed >>> 16
          area++
          if (px < minX) minX = px
          if (px > maxX) maxX = px
          if (py < minY) minY = py
          if (py > maxY) maxY = py
          const yA = py > 0 ? py - 1 : 0
          const yB = py < dh - 1 ? py + 1 : py
          const xA = px > 0 ? px - 1 : 0
          const xB = px < dw - 1 ? px + 1 : px
          for (let ny = yA; ny <= yB; ny++) {
            const nyBits = ny << 16
            for (let nx = xA, q = ny * dw + xA; nx <= xB; nx++, q++) {
              if (prob[q] > DET_THRESH && !seen[q]) {
                seen[q] = 1
                stack[sp++] = nyBits | nx
              }
            }
          }
        }
        const bw = maxX - minX + 1
        const bh = maxY - minY + 1
        if (Math.min(bw, bh) < 3 || area < 6) continue
        let sum = 0
        for (let y = minY; y <= maxY; y++) {
          let rowSum = 0
          const rowOff = y * dw
          for (let x = minX; x <= maxX; x++) rowSum += prob[rowOff + x]
          sum += rowSum
        }
        if (sum / (bw * bh) < DET_BOX_THRESH) continue
        // DB unclip：按面积/周长外扩
        const dd = (bw * bh * DET_UNCLIP) / (2 * (bw + bh))
        const x0 = (minX - dd - DET_PAD) / scale
        const y0 = (minY - dd - DET_PAD) / scale
        const x1 = (maxX + 1 + dd - DET_PAD) / scale
        const y1 = (maxY + 1 + dd - DET_PAD) / scale
        const rx = Math.max(0, x0)
        const ry = Math.max(0, y0)
        const rw = Math.min(W, x1) - rx
        const rh = Math.min(H, y1) - ry
        if (rw < 4 || rh < 4) continue
        boxes.push({ rect: { x: round1(rx), y: round1(ry), w: round1(rw), h: round1(rh) }, vertical: rh >= rw * 2 && rw >= 10 })
      }
    }
    return sortReadingOrder(boxes)
  }

  // ---------------------------------------------------------------- 识别
  private async recognizeBoxes(img: RgbaImage, boxes: Box[], canceled: () => boolean) {
    const ort = getOrt()
    type Candidate = { i: number; img: RgbaImage; box: Box; rotation: 90 | 270 | undefined; glyphs: number; ratio: number }
    const makeItem = (c: Omit<Candidate, 'ratio'>): Candidate => {
      const w = c.box.vertical ? c.box.rect.h : c.box.rect.w
      const h = c.box.vertical ? c.box.rect.w : c.box.rect.h
      return { ...c, ratio: w / h }
    }

    // 第一阶段：水平行 + 竖排正立展开条带；若正立条带已高置信度识别出完整 CJK，无需再白跑 90°/270° 两侧旋转推理
    const primary: Candidate[] = []
    const fallbacksByBox: Candidate[][] = new Array(boxes.length)
    boxes.forEach((b, i) => {
      if (!b.vertical) {
        primary.push(makeItem({ i, img, box: b, rotation: undefined, glyphs: 0 }))
        return
      }
      const strip = unfoldVertical(img, b.rect)
      const rotated = [
        makeItem({ i, img, box: b, rotation: 90, glyphs: 0 }),
        makeItem({ i, img, box: b, rotation: 270, glyphs: 0 })
      ]
      if (strip) {
        primary.push(makeItem({ i, img: strip, box: { rect: { x: 0, y: 0, w: strip.width, h: strip.height }, vertical: false }, rotation: undefined, glyphs: strip.glyphs }))
        fallbacksByBox[i] = rotated
      } else {
        primary.push(...rotated)
      }
    })

    const results: { text: string; score: number; cx: number[]; rotation?: 90 | 270 }[] = new Array(boxes.length)
    const ranks = new Array<number>(boxes.length).fill(-1)
    const accept = (it: Candidate, decoded: ReturnType<PaddleOcr['decodeIdx']>, imgW: number, T: number) => {
      const value = this.withPositions(decoded, it.box, it.ratio, imgW, T)
      // A single confident character from a long unreadable column is not a
      // successful recognition. Prefer a complete upright CJK candidate.
      const count = [...value.text].length
      const coverage = it.glyphs ? Math.min(1, count / (it.glyphs * 0.8)) : 1
      const upright = it.glyphs && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(value.text)
      const rank = value.score * coverage + (upright ? 0.06 : 0)
      if (rank > ranks[it.i]) {
        ranks[it.i] = rank
        results[it.i] = { ...value, score: value.score * coverage, rotation: it.rotation }
      }
    }

    const runItems = async (items: Candidate[]) => {
      if (!items.length) return
      items.sort((a, b) => a.ratio - b.ratio)
      let k = 0
      const batches: { batch: Candidate[]; imgW: number }[] = []
      while (k < items.length) {
        const batch = [items[k]]
        let maxRatio = Math.max(REC_MIN_W / REC_H, items[k].ratio)
        while (k + batch.length < items.length && batch.length < 24) {
          const r = Math.max(maxRatio, items[k + batch.length].ratio)
          if ((batch.length + 1) * r > 260) break
          // 防止单条长句把整批短标签一起补齐拉宽数倍
          if (batch.length >= 2 && r > maxRatio * 1.45) break
          batch.push(items[k + batch.length])
          maxRatio = r
        }
        k += batch.length
        batches.push({ batch, imgW: Math.ceil((REC_H * maxRatio) / 8) * 8 })
      }

      for (const { batch, imgW } of batches) {
        if (canceled()) return
        const plane = REC_H * imgW
        const len = batch.length * 3 * plane
        const input = this.allocF32('recBuf', len)
        input.fill(0) // 0 即灰色补齐
        batch.forEach((it, bi) => this.fillRec(it.img, it.box, it.ratio, imgW, input, bi * 3 * plane, it.rotation))
        const res = await this.native(() => this.rec.run({ x: new ort.Tensor('float32', input, [batch.length, 3, REC_H, imgW]) }))
        if (this.recArgmax) {
          const idx = res.best_idx
          const T = idx.dims[1] as number
          const ids = idx.data as BigInt64Array | Int32Array
          const ps = res.best_prob.data as Float32Array
          batch.forEach((it, bi) => accept(it, this.decodeIdx(ids, ps, bi * T, T), imgW, T))
        } else {
          const out = res[this.rec.outputNames[0]]
          const [, T, C] = out.dims as number[]
          const probs = out.data as Float32Array
          batch.forEach((it, bi) => accept(it, this.decodeProbs(probs, bi * T * C, T, C), imgW, T))
        }
      }
    }

    await runItems(primary)
    // 旋转候选最高可能 rank 为 1.0；仅对未达高置信度的竖排框补跑旋转候选
    const secondary: Candidate[] = []
    for (let i = 0; i < fallbacksByBox.length; i++) {
      if (fallbacksByBox[i] && ranks[i] < 0.94) secondary.push(...fallbacksByBox[i])
    }
    if (secondary.length) await runItems(secondary)
    return results
  }

  /** 把一个文字框裁出、缩放到高 48，写进批张量 */
  private fillRec(img: RgbaImage, box: Box, ratio: number, imgW: number, out: Float32Array, base: number, rotation: 90 | 270 = 270) {
    const { data, width: W, height: H } = img
    const { rect, vertical } = box
    const tw = Math.min(imgW, Math.max(8, Math.ceil(REC_H * ratio)))
    const plane = REC_H * imgW
    if (!vertical) {
      const cols = axisTable(tw, rect.w, rect.x, W)
      const rows = axisTable(REC_H, rect.h, rect.y, H)
      for (let y = 0; y < REC_H; y++) {
        const r0 = rows.i0[y] * W
        const r1 = rows.i1[y] * W
        const ay = rows.a[y]
        let d = base + y * imgW
        for (let x = 0; x < tw; x++, d++) {
          const ax = cols.a[x]
          const p00 = (r0 + cols.i0[x]) * 4
          const p10 = (r0 + cols.i1[x]) * 4
          const p01 = (r1 + cols.i0[x]) * 4
          const p11 = (r1 + cols.i1[x]) * 4
          const tR = data[p00] + (data[p10] - data[p00]) * ax
          const bR = data[p01] + (data[p11] - data[p01]) * ax
          const tG = data[p00 + 1] + (data[p10 + 1] - data[p00 + 1]) * ax
          const bG = data[p01 + 1] + (data[p11 + 1] - data[p01 + 1]) * ax
          const tB = data[p00 + 2] + (data[p10 + 2] - data[p00 + 2]) * ax
          const bB = data[p01 + 2] + (data[p11 + 2] - data[p01 + 2]) * ax
          out[d] = REC_LUT[(tB + (bB - tB) * ay + 0.5) | 0]
          out[d + plane] = REC_LUT[(tG + (bG - tG) * ay + 0.5) | 0]
          out[d + 2 * plane] = REC_LUT[(tR + (bR - tR) * ay + 0.5) | 0]
        }
      }
      return
    }
    // Sideways text: precompute 1D coordinate tables outside inner pixel loop.
    const xCoords = new Int32Array(REC_H)
    for (let y = 0; y < REC_H; y++) {
      xCoords[y] = clamp(rect.x + (rotation === 90 ? 1 - (y + 0.5) / REC_H : (y + 0.5) / REC_H) * rect.w - 0.5, 0, W - 1) | 0
    }
    const yRows = new Int32Array(tw)
    for (let x = 0; x < tw; x++) {
      yRows[x] = (clamp(rect.y + (rotation === 90 ? (x + 0.5) / tw : 1 - (x + 0.5) / tw) * rect.h - 0.5, 0, H - 1) | 0) * W
    }
    for (let y = 0; y < REC_H; y++) {
      const ix = xCoords[y]
      let d = base + y * imgW
      for (let x = 0; x < tw; x++, d++) {
        const p = (yRows[x] + ix) * 4
        out[d] = REC_LUT[data[p + 2]]
        out[d + plane] = REC_LUT[data[p + 1]]
        out[d + 2 * plane] = REC_LUT[data[p]]
      }
    }
  }

  private decodeIdx(ids: BigInt64Array | Int32Array, ps: Float32Array, off: number, T: number) {
    const chars: string[] = []
    const steps: number[] = []
    let last = 0
    let sum = 0
    for (let t = 0; t < T; t++) {
      const c = Number(ids[off + t])
      if (c !== 0 && c !== last && this.dict[c]) {
        chars.push(this.dict[c])
        steps.push(t)
        sum += ps[off + t]
      }
      last = c
    }
    return { chars, steps, score: chars.length ? sum / chars.length : 0 }
  }

  /** 时间步 → 原图中字符中心的横坐标（相对框左边） */
  private withPositions(d: { chars: string[]; steps: number[]; score: number }, box: Box, ratio: number, imgW: number, T: number) {
    const tw = Math.min(imgW, Math.max(8, Math.ceil(REC_H * ratio)))
    const step = imgW / T
    const k = (box.vertical ? box.rect.h : box.rect.w) / tw
    // 去掉首尾空白，位置数组与文本保持一一对应
    let a = 0
    let b = d.chars.length
    while (a < b && !d.chars[a].trim()) a++
    while (b > a && !d.chars[b - 1].trim()) b--
    return {
      text: d.chars.slice(a, b).join(''),
      score: d.score,
      cx: d.steps.slice(a, b).map((t) => Math.round((t + 0.5) * step * k * 10) / 10)
    }
  }

  private decodeProbs(p: Float32Array, off: number, T: number, C: number) {
    const chars: string[] = []
    const steps: number[] = []
    let last = 0
    let sum = 0
    for (let t = 0; t < T; t++) {
      const o = off + t * C
      let best = 0
      let bestP = p[o]
      for (let c = 1; c < C; c++) {
        if (p[o + c] > bestP) {
          bestP = p[o + c]
          best = c
        }
      }
      if (best !== 0 && best !== last && this.dict[best]) {
        chars.push(this.dict[best])
        steps.push(t)
        sum += bestP
      }
      last = best
    }
    return { chars, steps, score: chars.length ? sum / chars.length : 0 }
  }
}

// ---------------------------------------------------------------- 工具
/** 一维双线性采样表：目标 n 个采样点映射到源区间 [start, start+len) */
function axisTable(n: number, len: number, start: number, limit: number) {
  const i0 = new Int32Array(n)
  const i1 = new Int32Array(n)
  const a = new Float32Array(n)
  for (let k = 0; k < n; k++) {
    const f = clamp(start + ((k + 0.5) * len) / n - 0.5, 0, limit - 1)
    const lo = f | 0
    i0[k] = lo
    i1[k] = lo + 1 < limit ? lo + 1 : lo
    a[k] = f - lo
  }
  return { i0, i1, a }
}

function clamp(v: number, lo: number, hi: number) {
  return v < lo ? lo : v > hi ? hi : v
}

function borderMean(img: RgbaImage): [number, number, number] {
  const { data, width: W, height: H } = img
  let r = 0, g = 0, b = 0, n = 0
  const add = (x: number, y: number) => {
    const i = (y * W + x) * 4
    r += data[i]
    g += data[i + 1]
    b += data[i + 2]
    n++
  }
  for (let x = 0; x < W; x += 2) {
    add(x, 0)
    add(x, H - 1)
  }
  for (let y = 0; y < H; y += 2) {
    add(0, y)
    add(W - 1, y)
  }
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)]
}

function round1(v: number) {
  return Math.round(v * 10) / 10
}

/** 阅读顺序：先按行（y 中心接近视为同一行），行内从左到右 */
function sortReadingOrder<T extends { rect: Rect; vertical: boolean }>(boxes: T[]): T[] {
  const sorted = [...boxes].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
  const rows: T[][] = []
  for (const b of sorted) {
    const cy = b.rect.y + b.rect.h / 2
    const row = rows.find((r) => {
      const ref = r[0].rect
      if (b.vertical && r.every((o) => o.vertical)) {
        return Math.min(ref.y + ref.h, b.rect.y + b.rect.h) - Math.max(ref.y, b.rect.y) > Math.min(ref.h, b.rect.h) * 0.3
      }
      if (b.vertical || r.some((o) => o.vertical)) return false
      return Math.abs(ref.y + ref.h / 2 - cy) < Math.min(ref.h, b.rect.h) * 0.5
    })
    if (row) row.push(b)
    else rows.push([b])
  }
  rows.sort((a, b) => a[0].rect.y - b[0].rect.y)
  return rows.flatMap((r) => r.sort((a, b) => a.vertical && b.vertical ? b.rect.x - a.rect.x : a.rect.x - b.rect.x))
}
