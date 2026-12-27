package com.lavatranslate.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.PixelFormat
import android.hardware.input.InputManager
import android.os.Build
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import com.lavatranslate.app.web.Bridge
import com.lavatranslate.app.web.createWebView
import org.json.JSONObject

/**
 * 盖在所有应用上面的全屏透明窗口，里面是 WebView（overlay.html）：译文，以及长按悬浮球的菜单、回复框。
 * 用时才创建，不用一段时间后由 [LiveHost] 释放。三种状态，之间只改窗口参数、不重新加窗口：
 * - 收起（[conceal]）：完全透明、不接触摸；
 * - 译文（[reveal] touch = false）：看得见，触摸、返回键、焦点都留给下面的应用，所以照常滑动、点按；
 * - 可操作（[reveal] touch = true）：菜单、回复框。
 *
 * Android 12 起，悬浮窗不透明度超过 [passAlpha]（系统规定 0.8）时，系统会丢弃穿过它的触摸——下面的应用就划不动了。
 * 所以译文状态整个窗口用这个不透明度，透出来的两成原文由网页预先抵消（见 src/mobile/src/overlay/see-through.ts）。
 */
@SuppressLint("ViewConstructor")
class OverlayHost(
    ctx: Context,
    private val wm: WindowManager,
    handle: (String, JSONObject, Bridge.Reply) -> Unit,
    /** 输入法弹出、收起了（下面的应用在打字，或者回复框在打字） */
    private val onIme: (Boolean) -> Unit
) {
    private val density = ctx.resources.displayMetrics.density
    private var backCallback: Any? = null
    private var ime = false

    val root: FrameLayout = object : FrameLayout(ctx) {
        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
            if (event.keyCode == KeyEvent.KEYCODE_BACK) {
                if (event.action == KeyEvent.ACTION_UP) bridge.emit("back")
                return true
            }
            return super.dispatchKeyEvent(event)
        }
    }
    val web = createWebView(ctx, "overlay.html", transparent = true)
    val bridge = Bridge(web, handle)

    var attached = false
        private set
    var visible = false
        private set
    /** 接触摸（菜单、回复框）；看得见但不接触摸时就是译文 */
    var touchable = false
        private set

    init {
        root.addView(web, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        root.isFocusable = true
        root.isFocusableInTouchMode = true
        root.setOnApplyWindowInsetsListener { _, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bottom = insets.getInsets(WindowInsets.Type.ime()).bottom
                val top = insets.getInsets(WindowInsets.Type.statusBars() or WindowInsets.Type.displayCutout()).top
                val nav = insets.getInsets(WindowInsets.Type.navigationBars()).bottom
                bridge.emit("insets", JSONObject().put("ime", bottom / density).put("top", top / density).put("bottom", nav / density))
                val open = insets.isVisible(WindowInsets.Type.ime()) && bottom > 0
                if (open != ime) {
                    ime = open
                    onIme(open)
                }
            }
            insets
        }
        root.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {
                // Android 13 起返回手势走 OnBackInvokedCallback
                if (Build.VERSION.SDK_INT >= 33) {
                    val cb = OnBackInvokedCallback { bridge.emit("back") }
                    v.findOnBackInvokedDispatcher()?.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_OVERLAY, cb)
                    backCallback = cb
                }
            }

            override fun onViewDetachedFromWindow(v: View) {
                if (Build.VERSION.SDK_INT >= 33) (backCallback as? OnBackInvokedCallback)?.let { v.findOnBackInvokedDispatcher()?.unregisterOnBackInvokedCallback(it) }
                backCallback = null
            }
        })
    }

    private fun params(alpha: Float, touch: Boolean) = WindowManager.LayoutParams(
        WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED or
            // ALT_FOCUSABLE_IM：不抢焦点，但下面的应用弹出输入法时也通知这个窗口
            (if (touch) 0 else WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM),
        PixelFormat.TRANSLUCENT
    ).apply {
        gravity = Gravity.TOP or Gravity.START
        title = "LavaTranslate overlay"
        this.alpha = alpha
        windowAnimations = 0
        softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
        layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= 30) WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        else WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        if (Build.VERSION.SDK_INT >= 30) {
            fitInsetsTypes = 0
            fitInsetsSides = 0
        }
    }

    /** 以收起的状态挂上屏幕。返回 true 表示刚挂上（现在在别的悬浮窗上面） */
    fun attach(): Boolean {
        LavaApp.instance.webVisible(web, true)
        if (attached) return false
        wm.addView(root, params(0f, false))
        attached = true
        visible = false
        touchable = false
        return true
    }

    fun reveal(touch: Boolean) {
        if (!attached || (visible && touchable == touch)) return
        wm.updateViewLayout(root, params(if (touch) 1f else passAlpha, touch))
        visible = true
        touchable = touch
        LavaApp.instance.webVisible(web, true)
        // 拿到焦点，返回手势 / 返回键才会交给这个窗口
        if (touch) root.post { if (!web.requestFocus()) root.requestFocus() }
    }

    fun showKeyboard() {
        if (!visible || !touchable) return
        web.requestFocus()
        if (Build.VERSION.SDK_INT >= 30) root.windowInsetsController?.show(WindowInsets.Type.ime())
        else root.context.getSystemService(android.view.inputmethod.InputMethodManager::class.java).showSoftInput(web, 0)
    }

    /** 收起但不撤掉窗口；pauseWeb：之后一段时间用不到网页，暂停它 */
    fun conceal(pauseWeb: Boolean) {
        if (!attached) return
        if (visible) wm.updateViewLayout(root, params(0f, false))
        visible = false
        touchable = false
        if (pauseWeb) LavaApp.instance.webVisible(web, false)
    }

    /** 释放网页（几百 MB 内存）；之后这个对象不能再用 */
    fun destroy() {
        if (attached) wm.removeView(root)
        attached = false
        visible = false
        touchable = false
        LavaApp.instance.webGone(web)
        web.destroy()
    }

    companion object {
        /** 触摸能穿过悬浮窗的最大不透明度。Android 11 及以前没有这个限制，用同一个值，表现一致 */
        val passAlpha: Float by lazy {
            if (Build.VERSION.SDK_INT >= 31) LavaApp.instance.getSystemService(InputManager::class.java).maximumObscuringOpacityForTouch else 0.8f
        }
    }
}
