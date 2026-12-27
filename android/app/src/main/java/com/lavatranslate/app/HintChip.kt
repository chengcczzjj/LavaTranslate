package com.lavatranslate.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import com.lavatranslate.app.capture.Screen
import kotlin.math.roundToInt

/**
 * 悬浮球旁边的一句话：正在做什么（识别、翻译到第几段）、译好了、暂停了、出错了怎么办。
 * 单独一个小窗口，只占文字那么大，不影响滑动别处；点它执行对应的操作（或只是收起）。
 * 必须加在悬浮球之后（窗口在悬浮球上面），这样点它不会被当成「碰了屏幕」。
 */
@SuppressLint("ViewConstructor")
class HintChip(private val ctx: Context, private val wm: WindowManager) {
    enum class Tone { NORMAL, OK, WARN }

    private val density = ctx.resources.displayMetrics.density
    private val bg = GradientDrawable().apply {
        cornerRadius = 18 * density
        setColor(Color.rgb(28, 24, 22))
    }
    private val text = TextView(ctx).apply {
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_DIP, 14f)
        setTypeface(typeface, android.graphics.Typeface.BOLD)
        includeFontPadding = false
        maxLines = 3
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(14), dp(10), dp(14), dp(10))
        background = bg
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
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
    private val expire = Runnable { hide() }

    private fun dp(v: Int) = (v * density).roundToInt()

    /** orb：悬浮球的位置；ms：多久后自己收起，0 表示等下一句 */
    fun show(message: String, orb: Rect, side: String, tone: Tone, ms: Long, onClick: () -> Unit) {
        text.removeCallbacks(expire)
        text.text = message
        text.setOnClickListener { onClick() }
        bg.setStroke(
            dp(1).coerceAtLeast(1),
            when (tone) {
                Tone.NORMAL -> Color.argb(70, 255, 255, 255)
                Tone.OK -> Color.rgb(52, 199, 123)
                Tone.WARN -> Color.rgb(255, 176, 32)
            }
        )
        val screen = Screen.size(ctx)
        val gap = dp(8)
        val room = (if (side == "left") screen.x - orb.right else orb.left) - gap - dp(12)
        text.measure(View.MeasureSpec.makeMeasureSpec(room.coerceIn(dp(120), dp(300)), View.MeasureSpec.AT_MOST), View.MeasureSpec.UNSPECIFIED)
        params.width = text.measuredWidth
        params.height = text.measuredHeight
        params.x = if (side == "left") orb.right + gap else orb.left - gap - params.width
        params.y = orb.centerY() - params.height / 2
        if (attached) wm.updateViewLayout(text, params)
        else {
            wm.addView(text, params)
            attached = true
            text.alpha = 0f
            text.translationX = dp(if (side == "left") -10 else 10).toFloat()
            text.animate().alpha(1f).translationX(0f).setDuration(160).start()
        }
        if (ms > 0) text.postDelayed(expire, ms)
    }

    /** 立刻消失，不做动画：马上可能要截屏 */
    fun hide() {
        text.removeCallbacks(expire)
        text.animate().cancel()
        if (attached) wm.removeViewImmediate(text)
        attached = false
    }

    /** 在屏幕上占的地方；没显示时是空的 */
    fun bounds() = if (attached) Rect(params.x, params.y, params.x + params.width, params.y + params.height) else Rect()
}
