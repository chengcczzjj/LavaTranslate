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
import android.graphics.RadialGradient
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
 * 悬浮球：贴边、可拖动；单击暂停 / 继续，长按打开菜单。外观随 [mode] 变，一眼看出在做什么。
 * 画法与应用图标一致：深色玻璃球里一滴从朱红到琥珀的发光熔岩，里面两行文字。
 *
 * 它还负责发现「手指碰了屏幕」：窗口带 FLAG_WATCH_OUTSIDE_TOUCH，别处按下时系统通知一声（[onOutside]），
 * 那一下照常交给下面的应用。
 */
@SuppressLint("ViewConstructor")
class BubbleView(
    ctx: Context,
    private val wm: WindowManager,
    private val onTap: () -> Unit,
    private val onLongPress: () -> Unit,
    private val onOutside: () -> Unit,
    private val onMoved: (side: String, yFraction: Double) -> Unit
) : View(ctx) {
    enum class Mode {
        /** 开着，等画面停下 */
        READY,
        /** 正在识别、翻译：外圈转动，按进度填满 */
        WORKING,
        /** 译文已显示：绿色对勾 */
        DONE,
        /** 用户暂停了：灰色 + 暂停符号 */
        PAUSED,
        /** 没有录屏授权：灰色 + 黄点 */
        OFF,
        /** 出错了：红色叹号 */
        ERROR
    }

    var mode = Mode.READY
        set(v) {
            if (field == v) return
            field = v
            progress = 0f
            val filter = if (v == Mode.PAUSED || v == Mode.OFF) grey else null
            for (p in arrayOf(lava, glow, shade)) p.colorFilter = filter
            contentDescription = when (v) {
                Mode.READY -> "LavaTranslate，自动翻译已开启，点按暂停，长按打开菜单"
                Mode.WORKING -> "LavaTranslate，正在翻译"
                Mode.DONE -> "LavaTranslate，已翻译，点按暂停，长按打开菜单"
                Mode.PAUSED -> "LavaTranslate，已暂停，点按继续"
                Mode.OFF -> "LavaTranslate，点按开启翻译"
                Mode.ERROR -> "LavaTranslate，翻译出错"
            }
            if (attached && visibility == VISIBLE) wake()
            invalidate()
        }

    /** 翻译进度 0..1（[Mode.WORKING]），0 表示还在识别 */
    var progress = 0f
        set(v) {
            field = v
            invalidate()
        }

    private val density = resources.displayMetrics.density
    val orb = (ORB_DP * density).roundToInt()
    private val pad = (PAD_DP * density).roundToInt() // 留给阴影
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

    private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    private val glow = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rim = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = density
        color = Color.argb(46, 255, 255, 255)
    }
    private val lava = Paint(Paint.ANTI_ALIAS_FLAG)
    private val shade = Paint(Paint.ANTI_ALIAS_FLAG)
    private val shine = Paint(Paint.ANTI_ALIAS_FLAG)
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(242, 255, 255, 255) }
    private val badge = Paint(Paint.ANTI_ALIAS_FLAG)
    private val mark = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 2 * density
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.WHITE
    }
    private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 4 * density
        color = Color.argb(150, 13, 11, 10)
    }
    private val arc = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 4 * density
        strokeCap = Paint.Cap.ROUND
        color = Color.rgb(255, 170, 40)
    }
    private val ring = RectF()
    private val check = Path()
    private val grey = ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(0f) })
    private val badgeRim = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 2 * density
        color = Color.rgb(13, 11, 10)
    }
    private val drop = Path()
    private val lines = ArrayList<RectF>()

    init {
        val o = pad.toFloat()
        val c = o + orb / 2f
        val r = orb / 2f
        // 深色玻璃球，里面一滴发光的熔岩（与应用图标同一画法：scripts/icons/lava.py）
        fill.shader = RadialGradient(c, c - r * 0.45f, r * 1.35f, Color.rgb(48, 40, 37), Color.rgb(13, 11, 10), Shader.TileMode.CLAMP)
        glow.shader = RadialGradient(c, c + r * 0.3f, r * 0.85f, Color.argb(110, 255, 138, 0), Color.TRANSPARENT, Shader.TileMode.CLAMP)
        // 熔岩滴：图标 1024 视口里底部圆心 (512, 616)、半径 236，尖端在圆心上方 470；整体竖向中心 499
        val k = orb * 0.6f / 706f
        val ox = c - 512f * k
        val oy = c - 499f * k
        val cx = ox + 512f * k
        val cy = oy + 616f * k
        val dr = 236f * k
        val tip = 470f * k
        val beta = Math.toDegrees(Math.acos((dr / tip).toDouble())).toFloat()
        val start = 180f + (90f - beta) // 左侧切点（屏幕坐标，顺时针为正）
        drop.apply {
            moveTo(cx, cy - tip)
            val a = Math.toRadians(start.toDouble())
            lineTo(cx + dr * Math.cos(a).toFloat(), cy + dr * Math.sin(a).toFloat())
            arcTo(cx - dr, cy - dr, cx + dr, cy + dr, start, -(360f - 2 * (90f - beta)) , false)
            close()
        }
        val top = cy - tip
        val bottom = cy + dr
        lava.shader = LinearGradient(0f, top, 0f, bottom, intArrayOf(Color.rgb(255, 45, 45), Color.rgb(255, 90, 31), Color.rgb(255, 182, 39)), floatArrayOf(0f, 0.55f, 1f), Shader.TileMode.CLAMP)
        shade.shader = RadialGradient(cx - dr + 2 * dr * 0.7f, top + (bottom - top) * 0.85f, (bottom - top) * 0.6f, intArrayOf(Color.TRANSPARENT, Color.TRANSPARENT, Color.argb(90, 122, 20, 0)), floatArrayOf(0f, 0.4f, 1f), Shader.TileMode.CLAMP)
        shine.shader = RadialGradient(cx - dr + 2 * dr * 0.36f, top + (bottom - top) * 0.42f, 2 * dr * 0.32f, Color.argb(140, 255, 255, 255), Color.TRANSPARENT, Shader.TileMode.CLAMP)
        for ((x, y, w) in listOf(Triple(392f, 600f, 240f), Triple(392f, 684f, 160f))) lines.add(RectF(ox + x * k, oy + y * k, ox + (x + w) * k, oy + (y + 50f) * k))
        outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) = outline.setOval(pad, pad, pad + orb, pad + orb)
        }
        elevation = 7 * density
        alpha = 0f
    }

    override fun onDraw(canvas: Canvas) {
        val c = pad + orb / 2f
        val r = orb / 2f
        canvas.drawCircle(c, c, r, fill)
        canvas.drawCircle(c, c, r, glow)
        canvas.drawCircle(c, c, r - density / 2, rim)
        canvas.drawPath(drop, lava)
        canvas.drawPath(drop, shade)
        canvas.drawPath(drop, shine)
        if (mode == Mode.PAUSED) {
            // 两道竖线代替两行文字
            val bw = orb * 0.075f
            val bh = orb * 0.2f
            val cy = lines[0].top + (lines[1].bottom - lines[0].top) / 2
            for (dx in floatArrayOf(-orb * 0.08f, orb * 0.08f)) canvas.drawRoundRect(c + dx - bw / 2, cy - bh / 2, c + dx + bw / 2, cy + bh / 2, bw / 2, bw / 2, text)
        } else for (l in lines) canvas.drawRoundRect(l, l.height() / 2, l.height() / 2, text)
        when (mode) {
            Mode.WORKING -> drawRing(canvas, c, r)
            Mode.DONE -> drawBadge(canvas, Color.rgb(38, 178, 104)) { x, y, s ->
                check.rewind()
                check.moveTo(x - s * 0.45f, y + s * 0.02f)
                check.lineTo(x - s * 0.1f, y + s * 0.36f)
                check.lineTo(x + s * 0.46f, y - s * 0.32f)
                canvas.drawPath(check, mark)
            }
            Mode.OFF -> drawBadge(canvas, Color.rgb(255, 196, 10)) { _, _, _ -> }
            Mode.ERROR -> drawBadge(canvas, Color.rgb(230, 50, 50)) { x, y, s ->
                canvas.drawLine(x, y - s * 0.45f, x, y + s * 0.08f, mark)
                canvas.drawPoint(x, y + s * 0.46f, mark)
            }
            else -> {}
        }
    }

    /** 外圈：识别时一小段一直转；翻译时从顶上开始按进度填，同时有一点光在走，看得出没卡住 */
    private fun drawRing(canvas: Canvas, c: Float, r: Float) {
        val rr = r + 3 * density
        ring.set(c - rr, c - rr, c + rr, c + rr)
        canvas.drawOval(ring, track)
        val turn = SystemClock.uptimeMillis() % TURN_MS * 360f / TURN_MS
        if (progress <= 0f) {
            arc.alpha = 255
            canvas.drawArc(ring, turn - 90f, 90f, false, arc)
        } else {
            arc.alpha = 255
            canvas.drawArc(ring, -90f, 360f * progress.coerceAtMost(1f), false, arc)
            arc.alpha = 120
            canvas.drawArc(ring, turn - 90f, 40f, false, arc)
        }
        if (visibility == VISIBLE) postInvalidateDelayed(FRAME_MS)
    }

    private inline fun drawBadge(canvas: Canvas, color: Int, symbol: (x: Float, y: Float, r: Float) -> Unit) {
        val br = orb * 0.17f
        val bx = pad + orb - br * 0.8f
        val by = pad + br * 0.8f
        badge.color = color
        canvas.drawCircle(bx, by, br, badge)
        canvas.drawCircle(bx, by, br, badgeRim)
        symbol(bx, by, br)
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
        private const val ORB_DP = 52
        private const val PAD_DP = 14
        private const val MARGIN_DP = 6

        /** 外圈转一圈的时间、每隔多久画一帧（不用跟满刷新率，省电） */
        private const val TURN_MS = 1100L
        private const val FRAME_MS = 33L
    }
}
