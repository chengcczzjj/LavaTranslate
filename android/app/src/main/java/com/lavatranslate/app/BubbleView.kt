package com.lavatranslate.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.LinearGradient
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.os.SystemClock
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewOutlineProvider
import android.view.WindowManager
import androidx.dynamicanimation.animation.FloatValueHolder
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce
import com.lavatranslate.app.capture.Screen
import kotlin.math.hypot
import kotlin.math.roundToInt

/**
 * 悬浮球：贴边、可拖动；单击翻译，长按打开菜单（见 [LiveHost]）。外观随 [mode] 变，一眼看出在做什么。
 * 白色瓷面，里面一滴熔岩和两行文字（形状同应用图标：scripts/icons/lava.py；网页里的同款见 OrbGlyph.tsx）。
 *
 * 它还负责发现「手指碰了屏幕」：窗口带 FLAG_WATCH_OUTSIDE_TOUCH，别处按下时系统通知一声（[onOutside]），
 * 那一下照常交给下面的应用。
 */
@SuppressLint("ViewConstructor")
class BubbleView(
    ctx: Context,
    private val wm: WindowManager,
    sizeDp: Int,
    private val onTap: () -> Unit,
    private val onLongPress: () -> Unit,
    private val onOutside: () -> Unit,
    private val onMoved: (side: String, yFraction: Double) -> Unit
) : View(ctx) {
    enum class Mode {
        /** 开着，没在翻译 */
        READY,
        /** 正在识别、翻译：外圈转动，按进度填满 */
        WORKING,
        /** 译文已显示：整颗变成熔岩色 */
        DONE,
        /** 自动翻译暂停了：两道竖线 */
        PAUSED,
        /** 没有录屏授权：灰色的一滴 */
        OFF,
        /** 出错了：红色叹号 */
        ERROR
    }

    var mode = Mode.READY
        set(v) {
            if (field == v) return
            field = v
            progress = 0f
            drop.colorFilter = if (v == Mode.OFF) grey else null
            describe()
            if (attached && visibility == VISIBLE) wake()
            invalidate()
        }

    /** 自动翻译开着：外面多一道细圈 */
    var auto = false
        set(v) {
            field = v
            describe()
            invalidate()
        }

    /** 眼前是聊天，可以直接回复：右上角一个绿点 */
    var chat = false
        set(v) {
            field = v
            invalidate()
        }

    private fun describe() {
        contentDescription = "LavaTranslate，" + when (mode) {
            Mode.READY -> if (auto) "自动翻译已开启，点按暂停，长按打开菜单" else "点按翻译这一屏，长按打开菜单"
            Mode.WORKING -> "正在翻译"
            Mode.DONE -> if (auto) "已翻译，点按暂停，长按打开菜单" else "已翻译，点按收起译文，长按打开菜单"
            Mode.PAUSED -> "自动翻译已暂停，点按继续"
            Mode.OFF -> "点按重新开启翻译"
            Mode.ERROR -> "翻译出错，点按重试"
        }
    }

    /** 翻译进度 0..1（[Mode.WORKING]），0 表示还在识别 */
    var progress = 0f
        set(v) {
            field = v
            invalidate()
        }

    private val density = resources.displayMetrics.density
    private var orb = (sizeDp * density).roundToInt()
    private val pad = (PAD_DP * density).roundToInt() // 留给阴影、外圈
    private val margin = (MARGIN_DP * density).roundToInt()

    val params = WindowManager.LayoutParams(
        orb + pad * 2, orb + pad * 2,
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
        PixelFormat.TRANSLUCENT
    ).apply {
        gravity = Gravity.TOP or Gravity.START
        title = "LavaTranslate bubble"
        // 坐标按整块屏幕算（默认会从状态栏下面算起，和翻译界面里那个球对不齐）
        flags = flags or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            fitInsetsTypes = 0
            fitInsetsSides = 0
        }
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
    }

    // 以下都按直径 40 的球画，onDraw 里整体缩放到实际大小
    private val face = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE }
    private val edge = stroke(0.8f).apply { color = Color.argb(20, 0, 0, 0) }
    private val lava = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = LinearGradient(0f, 0f, 40f, 40f, intArrayOf(Color.rgb(255, 138, 60), Color.rgb(255, 90, 43), Color.rgb(240, 52, 47)), floatArrayOf(0f, 0.55f, 1f), Shader.TileMode.CLAMP)
    }
    private val halo = stroke(2f).apply { shader = LinearGradient(0f, -3f, 0f, 43f, TOP, BOTTOM, Shader.TileMode.CLAMP) }
    private val track = stroke(3f).apply { color = Color.argb(70, 255, 120, 60) }
    private val arc = stroke(3f).apply { color = Color.rgb(255, 106, 46) }
    private val bars = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(138, 138, 144) }
    private val badge = Paint(Paint.ANTI_ALIAS_FLAG)
    private val mark = stroke(1.7f).apply { color = Color.WHITE }
    private val ring = RectF(20 - RING, 20 - RING, 20 + RING, 20 + RING)

    // 图案：坐标同应用图标的 1024 视口，中心 (512, 499)
    private val shape = Path().apply {
        moveTo(512f, 146f)
        lineTo(307.91f, 497.5f)
        arcTo(276f, 380f, 748f, 852f, 210.14f, -240.28f, false)
        close()
    }
    private val drop = glyph().apply { shader = LinearGradient(0f, 146f, 0f, 852f, TOP, BOTTOM, Shader.TileMode.CLAMP) }
    private val white = glyph().apply { color = Color.WHITE }
    private val cut = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(255, 90, 43) }
    private val grey = ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(0f) })

    private fun stroke(w: Float) = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = w
        strokeCap = Paint.Cap.ROUND
    }

    /** 描一圈同色的边，尖角变圆 */
    private fun glyph() = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL_AND_STROKE
        strokeWidth = 40f
        strokeJoin = Paint.Join.ROUND
    }

    init {
        outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) = outline.setOval(pad, pad, pad + orb, pad + orb)
        }
        elevation = 5 * density
        alpha = 0f
        describe()
    }

    override fun onDraw(canvas: Canvas) {
        canvas.save()
        canvas.translate(pad.toFloat(), pad.toFloat())
        canvas.scale(orb / 40f, orb / 40f)
        if (mode == Mode.WORKING) drawRing(canvas)
        else if (auto && (mode == Mode.READY || mode == Mode.DONE)) canvas.drawOval(ring, halo)
        canvas.drawCircle(20f, 20f, 20f, if (mode == Mode.DONE) lava else face)
        if (mode != Mode.DONE) canvas.drawCircle(20f, 20f, 19.6f, edge)
        when (mode) {
            Mode.PAUSED -> for (x in floatArrayOf(14.2f, 21.8f)) canvas.drawRoundRect(x, 13f, x + 4f, 27f, 2f, 2f, bars)
            Mode.DONE -> drawDrop(canvas, 0.5f, white, cut)
            else -> drawDrop(canvas, 0.54f, drop, face)
        }
        if (mode == Mode.ERROR) {
            drawBadge(canvas, 5.6f, Color.rgb(226, 44, 44))
            canvas.drawLine(34.6f, 2.9f, 34.6f, 5.9f, mark)
            canvas.drawPoint(34.6f, 8.5f, mark)
        } else if (chat && mode == Mode.DONE) drawBadge(canvas, 4.6f, Color.rgb(38, 190, 108))
        canvas.restore()
    }

    private fun drawDrop(canvas: Canvas, size: Float, body: Paint, lines: Paint) {
        canvas.save()
        canvas.translate(20f, 20.3f)
        canvas.scale(40 * size / 746, 40 * size / 746)
        canvas.translate(-512f, -499f)
        canvas.drawPath(shape, body)
        canvas.drawRoundRect(400f, 560f, 624f, 616f, 28f, 28f, lines)
        canvas.drawRoundRect(400f, 664f, 540f, 720f, 28f, 28f, lines)
        canvas.restore()
    }

    /** 外圈：识别时一小段一直转；翻译时从顶上开始按进度填，同时有一点光在走，看得出没卡住 */
    private fun drawRing(canvas: Canvas) {
        canvas.drawOval(ring, track)
        val turn = SystemClock.uptimeMillis() % TURN_MS * 360f / TURN_MS
        arc.alpha = 255
        if (progress <= 0f) canvas.drawArc(ring, turn - 90f, 90f, false, arc)
        else {
            canvas.drawArc(ring, -90f, 360f * progress.coerceAtMost(1f), false, arc)
            arc.alpha = 110
            canvas.drawArc(ring, turn - 90f, 40f, false, arc)
        }
        if (visibility == VISIBLE) postInvalidateDelayed(FRAME_MS)
    }

    private fun drawBadge(canvas: Canvas, r: Float, color: Int) {
        canvas.drawCircle(34.6f, 5.4f, r + 1.5f, face)
        badge.color = color
        canvas.drawCircle(34.6f, 5.4f, r, badge)
    }

    // ------------------------------------------------------------ 位置
    var side = "right"
        private set
    private var yFraction = 0.38

    fun place(side: String, yFraction: Double) {
        this.side = side
        this.yFraction = yFraction
        val size = Screen.size(context)
        params.x = edgeX(side, size.x)
        params.y = clampY((yFraction * size.y).roundToInt() - pad, size.y)
        if (attached) wm.updateViewLayout(this, params)
    }

    /** 换大小；返回是不是真的变了 */
    fun resize(sizeDp: Int): Boolean {
        val size = (sizeDp * density).roundToInt()
        if (size == orb) return false
        orb = size
        params.width = orb + pad * 2
        params.height = orb + pad * 2
        invalidateOutline()
        invalidate()
        place(side, yFraction)
        return true
    }

    private fun edgeX(side: String, screenW: Int) = if (side == "left") margin - pad else screenW - margin - orb - pad

    private fun clampY(y: Int, screenH: Int): Int {
        val top = Screen.content(context, Screen.size(context).x, screenH).top
        return y.coerceIn(top + margin - pad, screenH - Screen.navBottom(context) - orb - margin - pad)
    }

    /** 球在屏幕上的位置（物理像素） */
    fun orbRect() = Rect(params.x + pad, params.y + pad, params.x + pad + orb, params.y + pad + orb)

    /** 整个窗口（含阴影、外圈）；没显示时是空的 */
    fun bounds() = if (attached && visibility == VISIBLE) Rect(params.x, params.y, params.x + params.width, params.y + params.height) else Rect()

    /** 已经加到屏幕上（isAttachedToWindow 要等到下一帧才变） */
    var attached = false
        private set

    fun attach() {
        if (!attached) wm.addView(this, params)
        attached = true
    }

    fun detach() {
        removeCallbacks(rest)
        snap?.cancel()
        if (attached) wm.removeViewImmediate(this)
        attached = false
    }

    /** 重新加到最上面（后加的窗口在上） */
    fun raise() {
        detach()
        attach()
    }

    // ------------------------------------------------------------ 显示
    fun show() {
        animate().cancel()
        visibility = VISIBLE
        animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(220).start()
        scheduleRest()
    }

    /** 回复框打开时藏起，不挡着 */
    fun hide() {
        animate().cancel()
        removeCallbacks(rest)
        alpha = 0f
        visibility = GONE
    }

    /** 状态变了：恢复不透明，过一会儿再变淡 */
    private fun wake() {
        animate().alpha(1f).setDuration(120).start()
        scheduleRest()
    }

    /** 一段时间不碰就变淡，不挡内容 */
    private val rest = Runnable { if (mode != Mode.WORKING && mode != Mode.ERROR) animate().alpha(0.62f).setDuration(600).start() }

    private fun scheduleRest() {
        removeCallbacks(rest)
        postDelayed(rest, 3200)
    }

    // ------------------------------------------------------------ 触摸
    private val slop = ViewConfiguration.get(ctx).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var startX = 0
    private var startY = 0
    private var dragging = false
    private var longFired = false
    private var snap: SpringAnimation? = null

    private val longPress = Runnable {
        longFired = true
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        press(false)
        onLongPress()
    }

    private fun press(on: Boolean) {
        animate().scaleX(if (on) 0.9f else 1f).scaleY(if (on) 0.9f else 1f).alpha(1f).setDuration(if (on) 90 else 180).start()
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        when (e.actionMasked) {
            MotionEvent.ACTION_OUTSIDE -> onOutside()
            MotionEvent.ACTION_DOWN -> {
                snap?.cancel()
                downX = e.rawX
                downY = e.rawY
                startX = params.x
                startY = params.y
                dragging = false
                longFired = false
                removeCallbacks(rest)
                press(true)
                postDelayed(longPress, ViewConfiguration.getLongPressTimeout().toLong())
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = e.rawX - downX
                val dy = e.rawY - downY
                if (!dragging && !longFired && hypot(dx, dy) > slop) {
                    dragging = true
                    removeCallbacks(longPress)
                    press(false)
                }
                if (dragging) {
                    params.x = (startX + dx).roundToInt()
                    params.y = clampY((startY + dy).roundToInt(), Screen.size(context).y)
                    wm.updateViewLayout(this, params)
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                removeCallbacks(longPress)
                if (!longFired) press(false)
                if (dragging) settle()
                else if (!longFired && e.actionMasked == MotionEvent.ACTION_UP) {
                    performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                    onTap()
                }
                scheduleRest()
            }
        }
        return true
    }

    /** 松手后弹回最近的一侧边缘 */
    private fun settle() {
        val size = Screen.size(context)
        val center = params.x + pad + orb / 2
        side = if (center < size.x / 2) "left" else "right"
        val target = edgeX(side, size.x).toFloat()
        yFraction = (params.y + pad).toDouble() / size.y
        onMoved(side, yFraction)
        snap = SpringAnimation(FloatValueHolder(params.x.toFloat())).apply {
            spring = SpringForce(target).setStiffness(520f).setDampingRatio(0.72f)
            addUpdateListener { _, v, _ ->
                params.x = v.roundToInt()
                if (attached) wm.updateViewLayout(this@BubbleView, params)
            }
            start()
        }
    }

    companion object {
        private const val PAD_DP = 12
        private const val MARGIN_DP = 6

        /** 外圈的半径（球的半径是 20） */
        private const val RING = 22.6f

        /** 熔岩：从朱红到琥珀 */
        private val TOP = Color.rgb(255, 74, 51)
        private val BOTTOM = Color.rgb(255, 168, 46)

        /** 外圈转一圈的时间、每隔多久画一帧（不用跟满刷新率，省电） */
        private const val TURN_MS = 1100L
        private const val FRAME_MS = 33L
    }
}
