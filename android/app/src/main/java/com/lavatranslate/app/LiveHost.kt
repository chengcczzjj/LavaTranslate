package com.lavatranslate.app

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import android.view.WindowManager
import androidx.core.content.ContextCompat
import com.lavatranslate.app.capture.CaptureException
import com.lavatranslate.app.capture.Frame
import com.lavatranslate.app.capture.ProjectionCapturer
import com.lavatranslate.app.capture.Sample
import com.lavatranslate.app.capture.Screen
import com.lavatranslate.app.web.Bridge
import com.lavatranslate.app.web.CommonBridge
import com.lavatranslate.app.web.FrameStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.Future
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * 悬浮翻译：悬浮球 + 盖在应用上面的译文。两种用法（设置 autoTranslate）：
 *
 * 手动（默认）：点一下悬浮球 → 截一帧、识别、翻译（[translate]）→ 译文盖在原文上（触摸穿透）
 *   → 手指碰了屏幕，或再点一下悬浮球 → 译文收起（[rest]），等下一次点
 * 自动：手指碰了屏幕 → 译文立刻让开（[moving]，同一下就在滑动、点按应用）→ 盯着画面，停稳了（[settle]）就翻译
 *   → 等下一次触摸。点悬浮球暂停 / 继续
 *
 * 每次都重新截屏、识别、翻译，不留任何历史译文。长按悬浮球：菜单（网页画）。
 *
 * - 怎么知道手指碰了屏幕：悬浮球窗口带 FLAG_WATCH_OUTSIDE_TOUCH，别处按下时收到一次通知（只有按下那一下，没有坐标）；
 * - 怎么知道停稳了：[ProjectionCapturer.watch] 给出屏幕采样，连续 [QUIET_MS] 没有明显变化就算停；
 * - 开始翻译以后页面才变（网页刚加载完、惯性还在滚）：[FOLLOW_MS] 内继续盯着译文以外的地方，变了就重来，
 *   至多 [MAX_REDO] 次，有视频、动画的页面不会没完没了地翻译。手动时译文已经出来了就只是收起。
 *
 * 进度只用悬浮球的外圈表示。旁边的气泡只用来说明第一次用到的功能（[guide]）、报错、回应用户刚点的操作。
 */
class LiveHost(
    private val ctx: Context,
    private val wm: WindowManager,
    private val capturer: ProjectionCapturer,
    private val owner: Owner
) {
    interface Owner {
        /** 没有录屏授权（或已失效）：去请求，成功后接着翻译 */
        fun requestConsent()

        /** 打开应用界面 */
        fun openApp()

        /** 菜单里的「退出」 */
        fun quit()

        /** 用了一次（重新计时） */
        fun used()

        /** 暂停、继续了，或者没授权了 */
        fun stateChanged()

        /** 菜单、回复框关掉了 */
        fun panelClosed()
    }

    private enum class State {
        /** 没有录屏授权 */
        OFF,
        /** 自动翻译暂停了 */
        PAUSED,
        /** 手动：等用户点悬浮球 */
        IDLE,
        /** 自动：等下一次触摸，或等画面停下；手动：点了悬浮球，马上截屏 */
        WAITING,
        /** 正在截屏、识别、翻译，或译文已经显示 */
        SHOWING
    }

    private val app get() = LavaApp.instance
    private val main = Handler(Looper.getMainLooper())
    private var state = State.OFF

    /** 每次作废前一轮（手指碰了、暂停、重来）加一，晚到的结果据此丢弃 */
    @Volatile
    private var gen = 0

    private val chip = HintChip(ctx, wm)
    private val bubble = BubbleView(ctx, wm, orbSize(), onTap = { tap() }, onLongPress = { menu() }, onOutside = { touched() }, onMoved = { side, y -> moved(side, y) })

    private var overlay: OverlayHost? = null
    private var webReady = false

    /** 菜单、回复框开着：不自动翻译 */
    private var panel = false

    /** 输入法开着（在打字，每按一个键都是一次触摸）：不自动翻译。用户主动点了翻译时（forced）照翻 */
    private var keyboard = false
    private var forced = false
    private val typing get() = keyboard && !forced

    /** 滑动停下来就自动翻译（设置） */
    var auto = app.settings.bool("autoTranslate")
        private set

    /** 正在翻译、译文显示着，或者（自动时）盯着屏幕 */
    private val active get() = state == State.WAITING || state == State.SHOWING

    /** 可以翻译：有授权，没暂停 */
    val running get() = state != State.OFF && state != State.PAUSED
    val paused get() = state == State.PAUSED
    val panelOpen get() = panel

    // ------------------------------------------------------------ 开始、暂停
    /** 拿到录屏授权了。now：马上翻译眼前这一屏；否则等用户打开要翻译的应用 */
    fun start(now: Boolean) {
        showBubble()
        if (now) return refresh()
        rest()
        // 提前载入翻译界面的网页，第一次翻译不用等
        overlay()
        owner.stateChanged()
        if (auto) guideAuto() else guide("start", "打开要看的页面\n点一下悬浮球，翻译这一屏；长按有更多功能")
    }

    /** 录屏授权结束了（锁屏、用户在状态栏停止共享）：悬浮球变灰留着，点一下重新授权 */
    fun lost() {
        reset(State.OFF)
        showBubble()
        bubble.mode = BubbleView.Mode.OFF
        guideLost()
        owner.stateChanged()
        scheduleRelease(WARM_MS)
    }

    /** 暂停太久，录屏授权已经收回（点悬浮球时会重新请求） */
    fun expired() {
        reset(State.OFF)
        bubble.mode = BubbleView.Mode.OFF
        owner.stateChanged()
    }

    /** 翻译眼前这一屏（悬浮球、通知栏、快捷开关、菜单里的「重新翻译」）；min：至少等这么久再截屏 */
    fun refresh(min: Long = START_MS) {
        if (!capturer.active) return owner.requestConsent()
        val resumed = !running
        lastTouch = SystemClock.uptimeMillis()
        redo = 0
        restless = false
        forced = true
        showBubble()
        moving(min)
        if (resumed) owner.stateChanged()
    }

    fun pause() {
        if (!auto || !active) return
        reset(State.PAUSED)
        bubble.mode = BubbleView.Mode.PAUSED
        guide("pause", "自动翻译已暂停\n再点一下悬浮球继续")
        owner.stateChanged()
        scheduleRelease(WARM_MS)
    }

    /** 收起译文。自动：等下一次触摸；手动：等用户点悬浮球 */
    private fun rest() {
        reset(if (auto) State.WAITING else State.IDLE)
        forced = false
        bubble.mode = BubbleView.Mode.READY
        if (!auto) scheduleRelease(IDLE_WARM_MS)
    }

    /** 出错以后点悬浮球做什么（重试，或去设置），和气泡上写的一样 */
    private var fix: (() -> Unit)? = null

    private fun tap() {
        owner.used()
        val f = fix
        when {
            panel -> overlay?.bridge?.emit("back")
            f != null -> f()
            !active -> refresh(TAP_MS)
            auto -> pause()
            else -> rest()
        }
    }

    /** 设置改了（菜单里，或应用界面里） */
    fun settingsChanged() {
        if (bubble.resize(orbSize())) chip.hide()
        val a = app.settings.bool("autoTranslate")
        if (a == auto) return
        auto = a
        bubble.auto = a
        // 正在翻译、译文显示着的不动，下一次触摸起按新的来
        if (state == State.IDLE || state == State.PAUSED || (state == State.WAITING && !forced)) rest()
        owner.stateChanged()
    }

    private fun orbSize() = when (app.settings.str("bubbleSize")) {
        "large" -> 56
        "medium" -> 48
        else -> 40
    }

    /** 作废这一轮，收起译文 */
    private fun reset(to: State) {
        gen++
        state = to
        shifted = false
        main.removeCallbacks(settle)
        main.removeCallbacks(unfollow)
        main.removeCallbacks(confirmShift)
        capturer.unwatch()
        textJob = null
        imageJob = null
        FrameStore.current = null
        cover = emptyList()
        latest = null
        fading = false
        veil = 0f
        fix = null
        bubble.chat = false
        chip.hide()
        overlay?.let {
            it.bridge.emit("stop")
            if (!panel) it.conceal(pauseWeb = !active)
        }
    }

    // ------------------------------------------------------------ 等画面停下
    /** 最近一次碰屏幕（或主动开始翻译）的时间 */
    private var lastTouch = 0L

    /** 开始等的时间、最早什么时候翻译、画面最近一次变化 */
    private var waitFrom = 0L
    private var notBefore = 0L
    private var lastChange = 0L

    /** 比较用的上一份采样 */
    private var base: Sample? = null

    /** 画面一直不停（视频、动画）：等不到停稳，直接翻译，之后也不再跟着变 */
    private var restless = false

    /** 手指碰了屏幕（这一下照常交给下面的应用） */
    private fun touched() {
        if (panel) return
        if (!active) return chip.dismiss()
        if (!auto) return rest()
        lastTouch = SystemClock.uptimeMillis()
        redo = 0
        restless = false
        forced = false
        moving(TOUCH_MS)
    }

    /** 译文让开，等画面停稳再翻译；至少等 min 毫秒 */
    private fun moving(min: Long) {
        reset(State.WAITING)
        main.removeCallbacks(releaseTask)
        bubble.mode = if (forced) BubbleView.Mode.WORKING else BubbleView.Mode.READY
        if (panel || typing) return
        val now = SystemClock.uptimeMillis()
        waitFrom = now
        notBefore = now + min
        // 用户刚点的翻译：画面多半本来就停着，不用再等满 QUIET_MS
        lastChange = if (forced && min > 0) now + min - QUIET_MS else now
        base = null
        val g = gen
        capturer.watch { s -> main.post { if (g == gen) sampled(s) } }
        main.postDelayed(settle, min)
    }

    private fun sampled(s: Sample) {
        if (state == State.SHOWING) return follow(s)
        val b = base
        if (b == null) base = s
        else if (s.changed(b, statusBar(), own()) > MOVE) {
            base = s
            lastChange = SystemClock.uptimeMillis()
        }
    }

    private val settle = object : Runnable {
        override fun run() {
            if (state != State.WAITING || panel || typing) return
            val now = SystemClock.uptimeMillis()
            // 自己的界面开着：等离开再说
            if (SettingsActivity.visible && !forced) {
                waitFrom = now
                lastChange = now
                main.postDelayed(this, 300)
                return
            }
            val ready = max(notBefore, lastChange + QUIET_MS)
            restless = now < ready && now - waitFrom > if (forced) HURRY_MS else ENDLESS_MS
            if (now >= ready || restless) translate() else main.postDelayed(this, (ready - now).coerceAtMost(200))
        }
    }

    // ------------------------------------------------------------ 翻译
    private var textJob: Future<JSONObject>? = null
    private var imageJob: Future<JSONObject>? = null

    /** 网页上画了东西的地方（屏幕坐标）：跟踪画面变化时不算 */
    private var cover: List<Rect> = emptyList()
    private var redo = 0

    private fun translate() {
        val g = ++gen
        state = State.SHOWING
        capturer.unwatch()
        bubble.mode = BubbleView.Mode.WORKING
        main.removeCallbacks(releaseTask)
        main.removeCallbacks(closeOcr)
        owner.used()
        overlay()
        val masks = own()
        app.worker.execute { capture(g, masks) }
    }

    private fun capture(g: Int, masks: List<Rect>) {
        val t0 = SystemClock.elapsedRealtime()
        val f = try {
            capturer.capture()
        } catch (e: CaptureException) {
            main.post { if (g == gen && capturer.active) failed(e.message ?: "截屏失败") }
            return
        }
        if (g != gen) return
        val ms = SystemClock.elapsedRealtime() - t0
        val crop = f.crop(f.content, masks)
        val first = Sample.of(f)
        val text = app.worker.submit(Callable { readText(f, crop, ms, g) })
        val image = app.worker.submit(Callable { encodeForModel(crop, f.content.width(), f.content.height()) })
        main.post {
            if (g != gen) return@post
            FrameStore.current = f
            if (BuildConfig.DEBUG) FrameStore.last = f
            textJob = text
            imageJob = image
            base = first
            latest = null
            overlay().bridge.emit("open", message().put("frame", JSONObject().put("id", f.id).put("w", f.width).put("h", f.height).put("content", rect(f.content))))
            // 识别、翻译的时候页面又变了：这一轮作废
            if (!restless && redo < MAX_REDO) {
                capturer.watch { s -> main.post { if (g == gen) sampled(s) } }
                main.postDelayed(unfollow, (lastTouch + FOLLOW_MS - SystemClock.uptimeMillis()).coerceAtLeast(MIN_FOLLOW_MS))
            }
        }
    }

    private fun readText(f: Frame, crop: ByteArray, captureMs: Long, g: Int): JSONObject {
        val t0 = SystemClock.elapsedRealtime()
        val lines = app.ocr.recognize(crop, f.content.width(), f.content.height()) { g == gen }
        return JSONObject()
            .put("frame", f.id)
            .put("lines", JSONArray().apply { lines.forEach { put(it.json()) } })
            .put("ms", SystemClock.elapsedRealtime() - t0)
            .put("timing", JSONObject(app.ocr.timing as Map<*, *>).put("capture", captureMs))
    }

    private fun failed(message: String) {
        capturer.unwatch()
        trouble(message, "点这里重试") { refresh() }
    }

    /** 出错了：悬浮球上一个叹号，旁边说明原因、点它做什么 */
    private fun trouble(message: String, label: String, action: () -> Unit) {
        bubble.mode = BubbleView.Mode.ERROR
        fix = action
        // 自动翻译时同样的错误只说一次，之后只留叹号
        if (forced || message != lastTrouble) say(message, 8000, label, action)
        lastTrouble = message
    }

    private var lastTrouble = ""

    // ------------------------------------------------------------ 译文出来以后页面又变了
    private var shifted = false
    private var latest: Sample? = null

    /** 网页蒙在整页上的一层（见 see-through.ts）：占多少、什么颜色；正在蒙上或撤掉时先不比较 */
    private var veil = 0f
    private var veilTone = 0
    private var fading = false

    /** 手动时译文已经出来了 */
    private val settled get() = !auto && bubble.mode != BubbleView.Mode.WORKING

    private fun follow(s: Sample) {
        latest = s
        // 键盘、系统导航条在译文窗口上面，没有蒙上那一层
        if (fading || keyboard) return
        val b = base ?: return
        // 译文出来以后：弹出一条通知这样的小变化不用收起
        val now = s.changed(b, statusBar(), own() + cover + navBar(), veil, veilTone) > if (settled) TURNED else SHIFT
        if (now == shifted) return
        shifted = now
        main.removeCallbacks(confirmShift)
        // 停留一会儿才算（一闪而过的不算）；之后画面静止的话不会再有新的采样，所以用定时器确认
        if (now) main.postDelayed(confirmShift, SHIFT_MS)
    }

    private fun veiled(a: JSONObject) {
        fading = a.optBoolean("moving")
        shifted = false
        main.removeCallbacks(confirmShift)
        if (fading) return
        veil = a.optDouble("amount", 0.0).toFloat()
        veilTone = a.optInt("tone")
        latest?.let { follow(it) }
    }

    private val confirmShift = Runnable {
        if (state != State.SHOWING || panel || typing) return@Runnable
        dbg("page changed, redo $redo")
        if (settled) return@Runnable rest()
        redo++
        moving(0)
    }

    private val unfollow = Runnable { if (state == State.SHOWING) capturer.unwatch() }

    // ------------------------------------------------------------ 菜单、回复框（网页画）
    /** 长按悬浮球 */
    private fun menu() {
        owner.used()
        if (panel) overlay?.bridge?.emit("back") else openPanel("menu")
    }

    /** 输入翻译：不截屏，不需要录屏授权 */
    fun quick() {
        owner.used()
        openPanel("quick")
    }

    private val panelTimeout = Runnable { if (panel && overlay?.touchable != true) panelClosed() }

    private fun openPanel(event: String) {
        if (panel) return
        panel = true
        main.removeCallbacks(settle)
        main.removeCallbacks(confirmShift)
        main.removeCallbacks(releaseTask)
        capturer.unwatch()
        chip.hide()
        overlay().bridge.emit(event, message())
        // 网页没响应（例如 WebView 崩溃重建）时不要一直卡住；冷启动要载入网页引擎，多等一会
        main.postDelayed(panelTimeout, if (webReady) 4000L else 12000L)
    }

    /** 网页画好了菜单或回复框；orb：悬浮球留着（菜单围着它展开，点它收起菜单） */
    private fun panelShown(orb: Boolean) {
        if (!panel) return
        main.removeCallbacks(panelTimeout)
        overlay?.reveal(touch = true)
        if (orb) bubble.show() else bubble.hide()
    }

    private fun panelClosed() {
        if (!panel) return
        panel = false
        main.removeCallbacks(panelTimeout)
        bubble.show()
        when (state) {
            State.SHOWING -> overlay?.reveal(touch = false)
            State.WAITING -> moving(QUIET_MS)
            else -> {
                overlay?.conceal(pauseWeb = true)
                scheduleRelease(if (state == State.IDLE) IDLE_WARM_MS else WARM_MS)
            }
        }
        owner.panelClosed()
    }

    // ------------------------------------------------------------ 悬浮窗
    /** 悬浮球被拖到了别处 */
    private fun moved(side: String, y: Double) {
        app.settings.update(JSONObject().put("bubbleSide", side).put("bubbleY", y))
        chip.hide()
        // 菜单是照着悬浮球原来的位置排的
        if (panel) overlay?.bridge?.emit("back")
    }

    private fun overlay(): OverlayHost {
        val o = overlay ?: OverlayHost(ctx, wm, ::handle, ::keyboardChanged).also {
            overlay = it
            webReady = false
            // 新窗口从「键盘没开」算起，开着的话系统会马上通知
            keyboard = false
        }
        // 新加的窗口在最上面：把悬浮球放回译文上面
        if (o.attach() && bubble.attached) {
            chip.hide()
            bubble.raise()
        }
        return o
    }

    /** 在别的应用里打字期间不翻译，收起键盘再继续 */
    private fun keyboardChanged(open: Boolean) {
        keyboard = open
        if (!active || panel) return
        dbg("keyboard $open")
        // 键盘本来就开着时点了悬浮球：照常翻译（去碰输入框会先收到触摸，那时 forced 已经清掉）
        if (open) { if (!forced) rest() } else if (auto) moving(QUIET_MS)
    }

    private fun showBubble() {
        if (!bubble.attached) {
            bubble.place(app.settings.str("bubbleSide"), app.settings.num("bubbleY"))
            bubble.attach()
        }
        if (!panel) bubble.show()
    }

    /** 悬浮球旁边的气泡；label：最后一行，说明点它会怎样；action：点它做什么（默认只是收起） */
    private fun say(text: String, ms: Long, label: String? = null, action: () -> Unit = {}) {
        if (panel || !bubble.attached) return
        chip.show(text, label, bubble.orbRect(), bubble.side, ms) {
            chip.hide()
            owner.used()
            action()
        }
    }

    /** 操作引导：同一件事只说一次（设置里可以关掉；重新打开时从头再说一遍）。返回这次说没说 */
    private fun guide(id: String, text: String): Boolean {
        if (panel || !bubble.attached || !app.settings.bool("guide")) return false
        val seen = app.settings.str("guideSeen").split(',').filter { it.isNotEmpty() }
        if (id in seen) return false
        app.settings.update(JSONObject().put("guideSeen", (seen + id).joinToString(",")))
        say(text, GUIDE_MS, "知道了")
        return true
    }

    private fun guideAuto() = guide("auto", "自动翻译已打开\n照常滑动，停下来就翻译；点悬浮球可以暂停")

    /** 锁着屏时说了也看不见，等解锁 */
    private fun guideLost() {
        val locked = ctx.getSystemService(KeyguardManager::class.java).isKeyguardLocked || !ctx.getSystemService(PowerManager::class.java).isInteractive
        if (!locked) guide("lost", "锁屏后系统会停止录屏\n悬浮球变灰时，点一下重新开启")
    }

    /** 自己画在屏幕上的东西（悬浮球、旁边的提示）：识别时抹掉，判断画面变化时不算 */
    private fun own(): List<Rect> = listOf(bubble.bounds(), chip.bounds())

    private fun navBar(): Rect {
        val size = Screen.size(ctx)
        return Rect(0, size.y - Screen.navBottom(ctx), size.x, size.y)
    }

    private fun statusBar() = Screen.content(ctx, 1, Screen.size(ctx).y).top

    private var screen = Screen.size(ctx)

    /** 转屏（折叠屏展开）：位置重新算，译文对不上了，重来 */
    fun configChanged() {
        val now = Screen.size(ctx)
        if (now == screen) return
        screen = now
        chip.hide()
        bubble.place(app.settings.str("bubbleSide"), app.settings.num("bubbleY"))
        if (active) if (auto) moving(TOUCH_MS) else rest()
    }

    // ------------------------------------------------------------ 释放
    private val releaseTask = Runnable { release() }
    private val closeOcr = Runnable { app.worker.execute { app.ocr.close() } }

    private fun scheduleRelease(after: Long) {
        main.removeCallbacks(releaseTask)
        main.postDelayed(releaseTask, after)
    }

    /** 释放网页和 OCR 模型（下次用时重新载入） */
    private fun release() {
        main.removeCallbacks(releaseTask)
        if (panel || state == State.SHOWING) return
        overlay?.destroy()
        overlay = null
        webReady = false
        closeOcr.run()
    }

    private val screenState = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            // 锁屏会让系统收回录屏授权：第一次遇到时，解锁后说明一下
            if (intent.action == Intent.ACTION_USER_PRESENT) {
                if (state == State.OFF) guideLost()
                return
            }
            // 关屏：译文作废，释放内存
            if (panel) panelClosed()
            if (active) rest()
            release()
        }
    }

    init {
        bubble.auto = auto
        bubble.place(app.settings.str("bubbleSide"), app.settings.num("bubbleY"))
        val filter = IntentFilter(Intent.ACTION_SCREEN_OFF).apply { addAction(Intent.ACTION_USER_PRESENT) }
        // 解锁广播由系统界面（另一个 uid）发出，不导出就收不到；这两个都是受保护的广播，别的应用发不了
        ContextCompat.registerReceiver(app, screenState, filter, ContextCompat.RECEIVER_EXPORTED)
    }

    /** 撤掉所有窗口 */
    fun destroy() {
        gen++
        state = State.OFF
        runCatching { app.unregisterReceiver(screenState) }
        main.removeCallbacksAndMessages(null)
        chip.hide()
        bubble.detach()
        overlay?.destroy()
        overlay = null
        FrameStore.current = null
        closeOcr.run()
    }

    // ------------------------------------------------------------ 网页 → 原生
    private fun message(): JSONObject {
        val d = ctx.resources.displayMetrics.density
        val o = bubble.orbRect()
        return JSONObject()
            .put("density", d)
            .put("alpha", OverlayHost.passAlpha.toDouble())
            .put("orb", JSONObject().put("x", o.left / d).put("y", o.top / d).put("size", o.width() / d))
            .put("active", active)
            .put("insets", JSONObject().put("top", statusBar() / d).put("bottom", Screen.navBottom(ctx) / d))
            .put("settings", app.settings.plain())
    }

    private fun handle(m: String, a: JSONObject, reply: Bridge.Reply) {
        val o = overlay ?: return reply.err("翻译界面已关闭")
        when (m) {
            "hello" -> {
                webReady = true
                reply.ok(JSONObject().put("version", BuildConfig.VERSION_NAME))
            }
            /** 上一屏的译文已经清掉，可以显示了 */
            "shown" -> {
                if (state == State.SHOWING && !panel && a.optInt("frame") == FrameStore.current?.id) o.reveal(touch = false)
                reply.ok()
            }
            "ocr" -> {
                val text = textJob
                val image = imageJob
                if (text == null || image == null) return reply.err("stale")
                Thread {
                    try {
                        val r = text.get()
                        if (r.optInt("frame") != a.optInt("frame")) return@Thread reply.err("stale")
                        reply.ok(JSONObject(r.toString()).put("image", image.get()))
                    } catch (e: Exception) {
                        if (e is CancellationException || e.cause is CancellationException) return@Thread reply.err("stale")
                        reply.err("文字识别失败：${e.cause?.message ?: e.message}")
                    }
                }.start()
                main.removeCallbacks(closeOcr)
                main.postDelayed(closeOcr, WARM_MS)
            }
            /** 网页画了译文、占位条的地方（在画之前发来） */
            "cover" -> {
                val list = a.optJSONArray("rects") ?: JSONArray()
                cover = (0 until list.length()).map { i ->
                    val r = list.getJSONArray(i)
                    Rect(r.getInt(0), r.getInt(1), r.getInt(0) + r.getInt(2), r.getInt(1) + r.getInt(3))
                }
                reply.ok()
            }
            "progress" -> {
                if (state == State.SHOWING && a.optInt("frame") == FrameStore.current?.id) progress(a)
                reply.ok()
            }
            /** 整页开始蒙上（或撤掉）一层，以及蒙好以后的样子 */
            "veil" -> {
                if (state == State.SHOWING && a.optInt("frame") == FrameStore.current?.id) veiled(a)
                reply.ok()
            }
            "panel" -> {
                if (a.optBoolean("open")) panelShown(a.optBoolean("orb")) else panelClosed()
                reply.ok()
            }
            /** 网页里程序聚焦输入框不会弹出键盘，由原生弹 */
            "keyboard" -> {
                main.postDelayed({ o.showKeyboard() }, 160)
                reply.ok()
            }
            "say" -> {
                say(a.optString("text"), 1500)
                reply.ok()
            }
            "refresh" -> {
                panelClosed()
                refresh()
                reply.ok()
            }
            "openSettings" -> {
                panelClosed()
                openApp()
                reply.ok()
            }
            "quit" -> {
                reply.ok()
                main.post { owner.quit() }
            }
            else -> if (!CommonBridge.handle(ctx, o.root, o.bridge, m, a, reply)) reply.err("unknown method $m")
        }
    }

    /** 识别、翻译的进度，只显示在悬浮球上 */
    private fun progress(a: JSONObject) {
        val total = a.optInt("total")
        val done = a.optInt("done")
        when (a.optString("phase")) {
            "translating" -> bubble.progress = if (total > 0) (done.toFloat() / total).coerceAtLeast(0.04f) else 0f
            "done" -> {
                bubble.mode = BubbleView.Mode.DONE
                bubble.chat = a.optBoolean("chat")
                lastTrouble = ""
                val said = if (auto) guideAuto() else guide("done", "看完碰一下屏幕，译文就收起\n再点悬浮球也可以")
                if (!said && bubble.chat) guide("reply", "这一屏是聊天\n长按悬浮球，用${a.optString("mine")}写回复，自动译成对方的语言")
            }
            // 没有要翻译的：用户点的才说一声
            "none" -> {
                val asked = forced
                if (auto) bubble.mode = BubbleView.Mode.READY else rest()
                if (asked) say(a.optString("message"), 1500)
            }
            "error" -> {
                val code = a.optString("code")
                if (code == "config" || code == "auth") trouble(a.optString("message"), "点这里去设置") { openApp() }
                else trouble(a.optString("message"), "点这里重试") { refresh() }
            }
        }
    }

    /** 打开应用界面；译文先收起，自动翻译等从应用里出来再接着 */
    private fun openApp() {
        forced = false
        if (active) if (auto) moving(1200) else rest()
        owner.openApp()
    }

    private fun dbg(msg: String) {
        if (BuildConfig.DEBUG) android.util.Log.i("LavaTranslate", "live: $msg")
    }

    companion object {
        /** 手指碰了屏幕后至少等这么久（一次滑动、点按的反应时间） */
        private const val TOUCH_MS = 600L

        /** 主动开始时至少等这么久（授权框、通知栏、菜单收起）；直接点悬浮球时没有东西要收起 */
        private const val START_MS = 400L
        private const val TAP_MS = 250L

        /** 画面这么久没有明显变化就算停稳 */
        private const val QUIET_MS = 400L

        /** 一直停不下来（视频、动画）时最多等这么久 */
        private const val ENDLESS_MS = 5000L

        /** 用户点了翻译时不多等：视频上也很快就截 */
        private const val HURRY_MS = 1500L

        /** 变了的点超过这个比例算画面在动（光标闪烁、小图标转圈不算） */
        private const val MOVE = 0.012f

        /** 译文出来后，译文以外变了的点超过这个比例、持续 [SHIFT_MS] 算页面变了 */
        private const val SHIFT = 0.04f
        private const val SHIFT_MS = 180L

        /** 手动翻译的译文出来后，变了这么多才算换了页面 */
        private const val TURNED = 0.25f

        /** 触摸后这么久以内页面再变就重新翻译，每次触摸至多 [MAX_REDO] 次 */
        private const val FOLLOW_MS = 8000L
        private const val MIN_FOLLOW_MS = 2500L
        private const val MAX_REDO = 2

        /** 操作引导显示多久 */
        private const val GUIDE_MS = 7000L

        /** 网页和 OCR 模型用完后再留这么久；手动时隔一阵点一下，网页多留一会 */
        private const val WARM_MS = 3 * 60_000L
        private const val IDLE_WARM_MS = 10 * 60_000L

        private fun rect(r: Rect) = JSONObject().put("x", r.left).put("y", r.top).put("w", r.width()).put("h", r.height())

        /** 给模型的图片：太大则缩到长边 1568，太小则放大 2 倍；大图用 JPEG（与桌面版 encodeForModel 一致） */
        fun encodeForModel(rgba: ByteArray, w: Int, h: Int): JSONObject {
            val src = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            src.copyPixelsFromBuffer(ByteBuffer.wrap(rgba))
            val long = max(w, h)
            val factor = if (long > 1568) 1568f / long else if (long < 400) 2f else 1f
            val img = if (factor != 1f) Bitmap.createScaledBitmap(src, (w * factor).roundToInt(), (h * factor).roundToInt(), true) else src
            val iw = img.width
            val ih = img.height
            val big = iw * ih > 700_000
            val out = ByteArrayOutputStream()
            img.compress(if (big) Bitmap.CompressFormat.JPEG else Bitmap.CompressFormat.PNG, 90, out)
            if (img !== src) img.recycle()
            src.recycle()
            return JSONObject()
                .put("base64", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP))
                .put("mediaType", if (big) "image/jpeg" else "image/png")
                .put("width", iw)
                .put("height", ih)
                .put("factor", factor.toDouble())
        }
    }
}
