package com.lavatranslate.app.capture

import android.graphics.Rect

/** 一帧截图：RGBA 像素（紧密排列，无行填充） */
class Frame(
    val id: Int,
    val width: Int,
    val height: Int,
    val rgba: ByteArray,
    /** 要识别、翻译的区域（物理像素）：去掉状态栏 */
    val content: Rect,
    val density: Float
) {
    /**
     * 裁出一块给识别和模型用，并把 masks（屏幕坐标，自己的悬浮球）抹成旁边的颜色，免得被当成文字。
     * 原图不动
     */
    fun crop(r: Rect, masks: List<Rect> = emptyList()): ByteArray {
        val w = r.width()
        val h = r.height()
        val out = ByteArray(w * h * 4)
        for (y in 0 until h) System.arraycopy(rgba, ((r.top + y) * width + r.left) * 4, out, y * w * 4, w * 4)
        for (m in masks) {
            val a = Rect(m)
            if (!a.intersect(r)) continue
            a.offset(-r.left, -r.top)
            fill(out, w, h, a)
        }
        return out
    }

    /** 每一行取区域左边（贴左边缘时取右边）紧挨着的像素来填 */
    private fun fill(buf: ByteArray, w: Int, h: Int, area: Rect) {
        if (!area.intersect(0, 0, w, h)) return
        for (y in area.top until area.bottom) {
            val sx = if (area.left > 0) area.left - 1 else if (area.right < w) area.right else return
            val si = (y * w + sx) * 4
            for (x in area.left until area.right) System.arraycopy(buf, si, buf, (y * w + x) * 4, 4)
        }
    }
}

class CaptureException(message: String) : Exception(message)
