package com.lavatranslate.app.capture

import android.graphics.Rect
import android.media.Image
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * 屏幕的稀疏采样：均匀取 [COLS]×[ROWS] 个点的颜色。两份采样一比就知道画面动没动、动了多大一片，
 * 每次只读几千个像素，不用处理整帧。取点而不取平均：文字滚动时平均值几乎不变，点的颜色会变。
 */
class Sample private constructor(private val w: Int, private val h: Int, private val rgb: IntArray) {
    /**
     * 变了的点占多少（0..1）。top：状态栏高度，那里的时钟、图标不算；ignore：这些地方不算（自己的悬浮球、译文）。
     * 几乎整屏都不算时看不出来，返回 0。
     * veil、tone：这次采样时屏幕上蒙了一层（翻译时整页压暗或提亮），把 other 也按蒙上以后的颜色来比
     */
    fun changed(other: Sample, top: Int, ignore: List<Rect>, veil: Float = 0f, tone: Int = 0): Float {
        if (other.w != w || other.h != h) return 1f
        val seenAs = IntArray(256) { (it * (1 - veil) + tone * veil).roundToInt() }
        var seen = 0
        var diff = 0
        for (i in rgb.indices) {
            val x = px(i, w)
            val y = py(i, h)
            if (y < top || ignore.any { it.contains(x, y) }) continue
            seen++
            val a = rgb[i]
            val b = other.rgb[i]
            if (abs((a shr 16) - seenAs[b shr 16]) > LEVEL || abs((a shr 8 and 0xFF) - seenAs[b shr 8 and 0xFF]) > LEVEL || abs((a and 0xFF) - seenAs[b and 0xFF]) > LEVEL) diff++
        }
        return if (seen < rgb.size / 20) 0f else diff.toFloat() / seen
    }

    companion object {
        private const val COLS = 40
        private const val ROWS = 88

        /** 颜色差到这个程度才算变（压缩、抖动的误差不算） */
        private const val LEVEL = 14

        /** 相邻两行错开取点，免得正好都落在竖直的边线上 */
        private fun px(i: Int, w: Int) = ((i % COLS + if (i / COLS % 2 == 0) 0.3f else 0.8f) * w / COLS).toInt()

        private fun py(i: Int, h: Int) = ((i / COLS + 0.5f) * h / ROWS).toInt()

        fun of(img: Image): Sample {
            val plane = img.planes[0]
            val buf = plane.buffer
            val stride = plane.rowStride
            return build(img.width, img.height) { x, y ->
                val p = y * stride + x * 4
                rgb(buf.get(p), buf.get(p + 1), buf.get(p + 2))
            }
        }

        fun of(f: Frame): Sample = build(f.width, f.height) { x, y ->
            val p = (y * f.width + x) * 4
            rgb(f.rgba[p], f.rgba[p + 1], f.rgba[p + 2])
        }

        private inline fun build(w: Int, h: Int, at: (Int, Int) -> Int) = Sample(w, h, IntArray(COLS * ROWS) { at(px(it, w), py(it, h)) })

        private fun rgb(r: Byte, g: Byte, b: Byte) = (r.toInt() and 0xFF shl 16) or (g.toInt() and 0xFF shl 8) or (b.toInt() and 0xFF)
    }
}
