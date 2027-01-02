package com.lavatranslate.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextUtils
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import com.lavatranslate.app.capture.Screen
import kotlin.math.roundToInt

/**
 * 悬浮球旁边的小气泡。只在三种时候出现：第一次用到某个功能时说明一次（操作引导）、出错了、用户刚点的操作有个简短的结果。
 * 翻译进度不在这里说，由悬浮球的外圈表示，不挡画面。
 *
 * 单独一个小窗口，只占文字那么大；点它执行对应的操作（或只是收起）。
 * 必须加在悬浮球之后（窗口在悬浮球上面），这样点它不会被当成「碰了屏幕」。
 */
@SuppressLint("ViewConstructor")
class HintChip(private val ctx: Context, private val wm: WindowManager) {
    private val density = ctx.resources.displayMetrics.density

    /** 卡片四周留给阴影的空、尖角的长度 */
    private val around = dp(10)
    private val tail = dp(6)
    private val card = Card()
    private val text = TextView(ctx).apply {
        setTextColor(Color.rgb(28, 28, 30))
        setTextSize(TypedValue.COMPLEX_UNIT_DIP, 13.5f)
        setLineSpacing(dp(3).toFloat(), 1f)
        includeFontPadding = false
        maxLines = 5
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER_VERTICAL
        background = card
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private val params = WindowManager.LayoutParams(
        0, 0, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT
    ).apply {
        gravity = Gravity.TOP or Gravity.START
        title = "LavaTranslate hint"
        windowAnimations = 0
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        if (Build.VERSION.SDK_INT >= 30) {
            fitInsetsTypes = 0
            fitInsetsSides = 0
        }
    }
    private var attached = false
    private var shownAt = 0L
    private val expire = Runnable { hide() }

    private fun dp(v: Int) = (v * density).roundToInt()

    /** action：最后一行，说明点它会怎样；orb：悬浮球的位置；ms：多久后自己收起 */
    fun show(message: String, action: String?, orb: Rect, side: String, ms: Long, onClick: () -> Unit) {
        text.removeCallbacks(expire)
        text.text = SpannableStringBuilder(message).apply {
            if (action != null) {
                append("\n")
                val from = length
                append(action)
                setSpan(ForegroundColorSpan(ACCENT), from, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                setSpan(StyleSpan(android.graphics.Typeface.BOLD), from, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
        text.setOnClickListener { onClick() }
        val left = side == "left"
        card.tailLeft = left
        text.setPadding(around + dp(13) + if (left) tail else 0, around + dp(10), around + dp(13) + if (left) 0 else tail, around + dp(10))
        val screen = Screen.size(ctx)
        // 尖角离球一点点；阴影那圈空可以和球重叠
        val gap = dp(7) - around
        val room = (if (left) screen.x - orb.right else orb.left) - gap
        text.measure(View.MeasureSpec.makeMeasureSpec(room.coerceIn(dp(140), dp(270)), View.MeasureSpec.AT_MOST), View.MeasureSpec.UNSPECIFIED)
        params.width = text.measuredWidth
        params.height = text.measuredHeight
        params.x = if (left) orb.right + gap else orb.left - gap - params.width
        params.y = orb.centerY() - params.height / 2
        if (attached) wm.updateViewLayout(text, params)
        else {
            wm.addView(text, params)
            attached = true
            text.alpha = 0f
            text.translationX = dp(if (left) -8 else 8).toFloat()
            text.animate().alpha(1f).translationX(0f).setDuration(180).start()
        }
        shownAt = SystemClock.uptimeMillis()
        text.postDelayed(expire, ms)
    }

    /** 立刻消失，不做动画：马上可能要截屏 */
    fun hide() {
        text.removeCallbacks(expire)
        text.animate().cancel()
        if (attached) wm.removeViewImmediate(text)
        attached = false
    }

    /** 用户去碰别处了：收起。刚出来时不收，还没来得及看 */
    fun dismiss() {
        if (attached && SystemClock.uptimeMillis() - shownAt > READ_MS) hide()
    }

    /** 在屏幕上占的地方；没显示时是空的 */
    fun bounds() = if (attached) Rect(params.x, params.y, params.x + params.width, params.y + params.height) else Rect()

    /** 白色圆角卡片，一侧有个小尖角指着悬浮球 */
    private inner class Card : Drawable() {
        var tailLeft = false
            set(v) {
                field = v
                rebuild()
            }
        private val path = Path()
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            setShadowLayer(7 * density, 0f, 2 * density, Color.argb(64, 0, 0, 0))
        }

        override fun onBoundsChange(bounds: Rect) = rebuild()

        private fun rebuild() {
            val b = bounds
            path.rewind()
            if (b.isEmpty) return
            val l = b.left + around + (if (tailLeft) tail else 0).toFloat()
            val r = b.right - around - (if (tailLeft) 0 else tail).toFloat()
            val radius = 14 * density
            path.addRoundRect(l, (b.top + around).toFloat(), r, (b.bottom - around).toFloat(), radius, radius, Path.Direction.CW)
            val x = if (tailLeft) l else r
            val out = if (tailLeft) -tail else tail
            val y = b.exactCenterY()
            val point = Path().apply {
                moveTo(x - out * 0.2f, y - tail)
                quadTo(x + out * 0.3f, y - tail * 0.45f, x + out, y)
                quadTo(x + out * 0.3f, y + tail * 0.45f, x - out * 0.2f, y + tail)
                close()
            }
            path.op(point, Path.Op.UNION)
            invalidateSelf()
        }

        override fun draw(canvas: Canvas) = canvas.drawPath(path, paint)
        override fun setAlpha(alpha: Int) {}
        override fun setColorFilter(filter: ColorFilter?) {}

        @Deprecated("Deprecated in Java")
        override fun getOpacity() = PixelFormat.TRANSLUCENT
    }

    private companion object {
        val ACCENT = Color.rgb(226, 74, 32)

        /** 刚出来这么久以内，碰别处不收 */
        const val READ_MS = 1500L
    }
}
