// OCR 工作线程。onnxruntime-node 的建会话与推理虽然返回 Promise，实际会同步占住调用它的线程
// （DirectML 首次还要编译着色器），放在主进程里会让遮罩、鼠标和框选一起卡住，所以整套识别都在这里跑。
import { parentPort, workerData } from 'node:worker_threads'
import type { OcrLine } from '../shared/types'
import { PaddleOcr } from './ocr'
import { OCR_STATE as S, type OcrReply, type OcrRequest, type OcrWorkerData } from './ocr-protocol'

const port = parentPort!
const { modelDir, state } = workerData as OcrWorkerData

/**
 * 线程在 ONNX Runtime 原生代码里被终止会让整个应用崩溃：退出时主进程置 stop 并等 busy 归零。
 * 先置 busy 再读 stop，与主进程的顺序相反，两边不会错过对方。
 */
async function native<T>(op: () => Promise<T>): Promise<T> {
  Atomics.store(state, S.busy, 1)
  const stopping = Atomics.load(state, S.stop) === 1
  try {
    if (!stopping) return await op()
  } finally {
    Atomics.store(state, S.busy, 0)
    Atomics.notify(state, S.busy)
  }
  return new Promise<never>(() => {}) // 正在退出：停在这里，不再发起新的原生调用
}

const ocr = new PaddleOcr(modelDir, native)

port.on('message', async ({ id, img, cancel, pin }: OcrRequest) => {
  let lines: OcrLine[] | undefined
  let error: string | undefined
  try {
    if (typeof pin === 'boolean') ocr.setPinned(pin)
    if (img) lines = await ocr.recognize(img, () => !!cancel && Atomics.load(cancel, 0) === 1)
    else if (pin === undefined) await ocr.init()
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  port.postMessage({ id, provider: ocr.provider, timing: ocr.timing, lines, error } satisfies OcrReply)
})
