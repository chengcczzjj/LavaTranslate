// 主进程（ocr-client）与 OCR 线程（ocr-worker）之间的消息与共享状态；不能引入 ./ocr 的实现
import type { OcrLine } from '../shared/types'
import type { PaddleOcr, RgbaImage } from './ocr'

export interface OcrRequest {
  id: number
  /** 不带图片时只加载模型 */
  img?: RgbaImage
  /** 共享内存取消标记：加载或推理占着线程时收不到消息，但能直接读到它 */
  cancel?: Int32Array
  /** 实时翻译激活期间置 true 暂停 5 分钟闲置释放；关闭实时翻译时置 false 恢复闲置释放 */
  pin?: boolean
}

export interface OcrReply {
  id: number
  provider: PaddleOcr['provider']
  timing: Record<string, number>
  lines?: OcrLine[]
  error?: string
}

export interface OcrWorkerData {
  modelDir: string
  state: Int32Array
}

/** state 下标。stop：应用正在退出；busy：线程正在执行 ONNX Runtime 原生调用 */
export const OCR_STATE = { stop: 0, busy: 1 } as const
