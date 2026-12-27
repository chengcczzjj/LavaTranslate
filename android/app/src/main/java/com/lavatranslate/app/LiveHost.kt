package com.lavatranslate.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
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
 * 悬浮翻译：悬浮球 + 盖在应用上面的译文。开着的时候自动循环：
 *
 *   手指碰了屏幕 → 译文立刻让开（[moving]，同一下就在滑动、点按应用）→ 盯着画面，停稳了（[settle]）
 *   → 截一帧、识别、翻译（[translate]）→ 译文盖在原文上（触摸穿透）→ 等下一次触摸
 *
 * 每次都重新截屏、识别、翻译，不留任何历史译文。
 *
 * - 怎么知道手指碰了屏幕：悬浮球窗口带 FLAG_WATCH_OUTSIDE_TOUCH，别处按下时收到一次通知（只有按下那一下，没有坐标）；
 * - 怎么知道停稳了：[ProjectionCapturer.watch] 给出屏幕采样，连续 [QUIET_MS] 没有明显变化就算停；
 * - 译文出来以后页面才变（网页刚加载完、手指还按着又拖了一下）：触摸后的 [FOLLOW_MS] 内继续盯着译文以外的地方，变了就重来。
 *   每次触摸至多重来 [MAX_REDO] 次，有视频、动画的页面不会没完没了地翻译。
 *
 * 单击悬浮球：暂停 / 继续；长按：菜单（网页画）。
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
        /** 用户暂停了 */
        PAUSED,
        /** 等第一次触摸，或等画面停下 */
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
    private val bubble = BubbleView(ctx, wm, onTap = { tap() }, onLongPress = { menu() }, onOutside = { touched() }, onMoved = { side, y -> moved(side, y) })

    private var overlay: OverlayHost? = null
    private var webReady = false

    /** 菜单、回复框开着：不自动翻译 */
    private var panel = false

    /** 输入法开着（在打字，每按一个键都是一次触摸）：不自动翻译。用户主动点了翻译时（forced）照翻 */
    private var keyboard = false
    private var forced = false
    private val typing get() = keyboard && !forced

    val active get() = state == State.WAITING || state == State.SHOWING
    val paused get() = state == State.PAUSED
    val panelOpen get() = panel

    // ------------------------------------------------------------ 开始、暂停
    /** 拿到录屏授权了。now：马上翻译眼前这一屏；否则等用户打开要翻译的应用、碰一下屏幕 */
    fun start(now: Boolean) {
        // 提前载入翻译界面的网页，第一次翻译不用等
        overlay()
        showBubble()
        if (now) return refresh()
        gen++
        state = State.WAITING
        bubble.mode = BubbleView.Mode.READY
        say("翻译已开启\n打开要看的页面，停下来就自动翻译", 8000, HintChip.Tone.OK)
        owner.stateChanged()
    }

    /** 录屏授权结束了（锁屏、用户在状态栏停止共享）：悬浮球留着，点一下重新授权 */
    fun lost() {
        reset(State.OFF)
        showBubble()
        bubble.mode = BubbleView.Mode.OFF
        remindLost()
        owner.stateChanged()
        scheduleRelease()
    }

    private fun remindLost() = say("录屏授权已结束\n点悬浮球重新开启", 6000, HintChip.Tone.WARN) { owner.requestConsent() }

    /** 暂停太久，录屏授权已经收回（不用提醒，点悬浮球时会重新请求） */
    fun expired() {
        reset(State.OFF)
        bubble.mode = BubbleView.Mode.OFF
        owner.stateChanged()
    }

    /** 翻译眼前这一屏（悬浮球、通知栏、快捷开关、菜单里的「重新翻译」） */
    fun refresh() {
        if (!capturer.active) return owner.requestConsent()
        val resumed = !active
        lastTouch = SystemClock.uptimeMillis()
        redo = 0
        restless = false
        forced = true
        showBubble()
        moving(START_MS)
        if (resumed) owner.stateChanged()
    }

    fun pause() {
        if (!active) return
        reset(State.PAUSED)
        bubble.mode = BubbleView.Mode.PAUSED
        say("已暂停 · 点悬浮球继续", 2600)
        owner.stateChanged()
        scheduleRelease()
    }

    private fun tap() {
        owner.used()
        if (panel) {
            overlay?.bridge?.emit("back")
            return
        }
        if (active) pause() else refresh()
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
        if (!active || panel) return
        lastTouch = SystemClock.uptimeMillis()
        redo = 0
        restless = false
        forced = false
        moving(TOUCH_MS)
    }

    /** 译文让开，等画面停稳再翻译；至少等 min 毫秒 */
    private fun moving(min: Long) {
        reset(State.WAITING)
        bubble.mode = BubbleView.Mode.READY
        if (panel || typing) return
        val now = SystemClock.uptimeMillis()
        waitFrom = now
        notBefore = now + min
        lastChange = now
        base = null
        val g = gen
        capturer.watch { s -> main.post { if (g == gen) sampled(s) } }
        main.postDelayed(settle, min)
    }

    private fun sampled(s: Sample) {
        if (state == State.SHOWING) return follow(s)
        val b = base
        if (b == null || s.changed(b, statusBar(), own()) > MOVE) {
            base = s
            lastChange = SystemClock.uptimeMillis()
        }
    }

    private val settle = object : Runnable {
        override fun run() {
            if (state != State.WAITING || panel || typing) return
            val now = SystemClock.uptimeMillis()
            // 自己的界面开着：等离开再说
            if (SettingsActivity.visible) {
                waitFrom = now
                lastChange = now
                main.postDelayed(this, 300)
                return
            }
            val ready = max(notBefore, lastChange + QUIET_MS)
            restless = now < ready && now - waitFrom > ENDLESS_MS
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
        bubble.mode = BubbleView.Mode.ERROR
        say("$message · 点这里重试", 8000, HintChip.Tone.WARN) { refresh() }
    }

    // ------------------------------------------------------------ 译文出来以后页面又变了
    private var shifted = false

    private fun follow(s: Sample) {
        val b = base ?: return
        val now = s.changed(b, statusBar(), own() + cover) > SHIFT
        if (now == shifted) return
        shifted = now
        main.removeCallbacks(confirmShift)
        // 停留一会儿才算（一闪而过的不算）；之后画面静止的话不会再有新的采样，所以用定时器确认
        if (now) main.postDelayed(confirmShift, SHIFT_MS)
    }

    private val confirmShift = Runnable {
        if (state != State.SHOWING || panel || typing) return@Runnable
        redo++
        dbg("page changed, redo $redo")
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
                scheduleRelease()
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
        if (open) {
            reset(State.WAITING)
            bubble.mode = BubbleView.Mode.READY
        } else moving(QUIET_MS)
    }

    private fun showBubble() {
        if (!bubble.attached) {
            bubble.place(app.settings.str("bubbleSide"), app.settings.num("bubbleY"))
            bubble.attach()
        }
        if (!panel) bubble.show()
    }

    /** 悬浮球旁边的一句话；ms = 0：一直留到下一句；action：点它做什么（默认只是收起） */
    private fun say(text: String, ms: Long, tone: HintChip.Tone = HintChip.Tone.NORMAL, action: () -> Unit = {}) {
        if (panel || !bubble.attached) return
        chip.show(text, bubble.orbRect(), bubble.side, tone, ms) {
            chip.hide()
            owner.used()
            action()
        }
    }

    /** 自己画在屏幕上的东西（悬浮球、旁边的提示）：识别时抹掉，判断画面变化时不算 */
    private fun own(): List<Rect> = listOf(bubble.bounds(), chip.bounds())

    private fun statusBar() = Screen.content(ctx, 1, Screen.size(ctx).y).top

    private var screen = Screen.size(ctx)

    /** 转屏（折叠屏展开）：位置重新算，译文对不上了，重来 */
    fun configChanged() {
        val now = Screen.size(ctx)
        if (now == screen) return
        screen = now
        chip.hide()
        bubble.place(app.settings.str("bubbleSide"), app.settings.num("bubbleY"))
        if (active) moving(TOUCH_MS)
    }

    // ------------------------------------------------------------ 释放
    private val releaseTask = Runnable { release() }
    private val closeOcr = Runnable { app.worker.execute { app.ocr.close() } }

    private fun scheduleRelease() {
        main.removeCallbacks(releaseTask)
        main.postDelayed(releaseTask, WARM_MS)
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
            // 锁屏会让系统收回录屏授权：解锁后说一声
            if (intent.action == Intent.ACTION_USER_PRESENT) {
                if (state == State.OFF && !panel) remindLost()
                return
            }
            // 关屏：译文作废，释放内存；亮屏后碰一下屏幕再接着翻译
            if (panel) panelClosed()
            if (active) {
                reset(State.WAITING)
                bubble.mode = BubbleView.Mode.READY
            }
            release()
        }
    }

    init {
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
                say(a.optString("text"), 1800, HintChip.Tone.OK)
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

    /** 识别、翻译的进度，显示在悬浮球上 */
    private fun progress(a: JSONObject) {
        val total = a.optInt("total")
        val done = a.optInt("done")
        when (a.optString("phase")) {
            "ocr" -> say("识别文字…", 0)
            "translating" -> {
                bubble.progress = if (total > 0) (done.toFloat() / total).coerceAtLeast(0.04f) else 0f
                say(if (total > 0) "翻译中 $done/$total" else "翻译中…", 0)
            }
            "done" -> {
                bubble.mode = BubbleView.Mode.DONE
                when {
                    // 前几次说明怎么用；聊天页面提示可以直接回复
                    tip() -> say("译好了\n直接往下滑，停下来会自动翻译新内容", 5000, HintChip.Tone.OK)
                    a.optBoolean("chat") -> say("译好了 · 点这里用${a.optString("mine")}回复", 5000, HintChip.Tone.OK) { openPanel("reply") }
                    else -> say("译好了", 1400, HintChip.Tone.OK)
                }
            }
            // 没有要翻译的：轻轻说一声
            "none" -> {
                bubble.mode = BubbleView.Mode.READY
                say(a.optString("message"), 1500)
            }
            "error" -> {
                bubble.mode = BubbleView.Mode.ERROR
                val config = a.optString("code") == "config" || a.optString("code") == "auth"
                say(a.optString("message") + if (config) "\n点这里去设置" else "\n点这里重试", 8000, HintChip.Tone.WARN) {
                    if (config) openApp() else refresh()
                }
            }
        }
    }

    /** 打开应用界面；译文先收起，等从应用里出来再接着翻译 */
    private fun openApp() {
        if (active) moving(1200)
        owner.openApp()
    }

    /** 前三次翻译完成时说明用法 */
    private fun tip(): Boolean {
        val n = app.settings.num("liveTips").let { if (it.isNaN()) 0 else it.toInt() }
        if (n < 3) app.settings.update(JSONObject().put("liveTips", n + 1))
        return n < 3
    }

    private fun dbg(msg: String) {
        if (BuildConfig.DEBUG) android.util.Log.i("LavaTranslate", "live: $msg")
    }

    companion object {
        /** 手指碰了屏幕后至少等这么久（一次滑动、点按的反应时间） */
        private const val TOUCH_MS = 600L

        /** 主动开始时至少等这么久（授权框、通知栏收起） */
        private const val START_MS = 350L

        /** 画面这么久没有明显变化就算停稳 */
        private const val QUIET_MS = 400L

        /** 一直停不下来（视频、动画）时最多等这么久 */
        private const val ENDLESS_MS = 5000L

        /** 变了的点超过这个比例算画面在动（光标闪烁、小图标转圈不算） */
        private const val MOVE = 0.012f

        /** 译文出来后，译文以外变了的点超过这个比例、持续 [SHIFT_MS] 算页面变了 */
        private const val SHIFT = 0.04f
        private const val SHIFT_MS = 180L

        /** 触摸后这么久以内页面再变就重新翻译，每次触摸至多 [MAX_REDO] 次 */
        private const val FOLLOW_MS = 8000L
        private const val MIN_FOLLOW_MS = 2500L
        private const val MAX_REDO = 2

        /** 网页和 OCR 模型用完后再留这么久 */
        private const val WARM_MS = 3 * 60_000L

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
