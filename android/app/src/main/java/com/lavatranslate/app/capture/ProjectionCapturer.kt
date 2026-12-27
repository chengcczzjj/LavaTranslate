package com.lavatranslate.app.capture

import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Handler
import android.os.HandlerThread
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * 系统录屏授权（MediaProjection）。Android 14 起每个会话都要用户点一次同意、只能建一个虚拟显示器；
 * 会话保持期间可以截任意多帧。锁屏、用户点状态栏停止共享等都会结束会话（onStop）。
 *
 * 两种用法，都在自己的线程 [handler] 上操作 ImageReader：
 * - [capture]：截一帧；
 * - [watch]：盯着屏幕，画面每有更新就给一份稀疏采样（见 [Sample]），用来判断画面在动还是停下了。
 *   系统只在画面有变化时才送新帧，静止时没有任何工作。
 * 都不用的时候虚拟显示器不接画面（setSurface(null)），不会一直镜像屏幕耗电。
 */
class ProjectionCapturer(private val ctx: Context, private val onStopped: () -> Unit) {
    private val thread = HandlerThread("lava-capture").apply { start() }
    private val handler = Handler(thread.looper)

    @Volatile
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null

    /** 正在等一帧（[capture]） */
    private var grab: ((Image) -> Unit)? = null

    /** 正在盯屏（[watch]） */
    private var onSample: ((Sample) -> Unit)? = null

    /** 最新的、还没采样的一帧：来得太密时只留最后一帧，保证停下时的样子不会漏掉 */
    private var pending: Image? = null
    private var scheduled = false

    val active: Boolean get() = projection != null

    fun start(resultCode: Int, data: Intent) {
        stop()
        val mpm = ctx.getSystemService(MediaProjectionManager::class.java)
        val mp = mpm.getMediaProjection(resultCode, data) ?: throw CaptureException("没有拿到录屏授权")
        // Android 14 起必须先注册回调再建虚拟显示器
        mp.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                // 已经换了新的会话时，旧会话的回调不算
                if (projection !== mp) return
                projection = null
                release()
                onStopped()
            }
        }, handler)
        val size = Screen.size(ctx)
        val r = newReader(size.x, size.y)
        projection = mp
        val vd = try {
            mp.createVirtualDisplay(
                "LavaTranslate", size.x, size.y, ctx.resources.displayMetrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, null, null, handler
            )
        } catch (e: Exception) {
            // 没建成：不能留着「已授权」的样子
            projection = null
            r.close()
            mp.stop()
            throw e
        }
        handler.post {
            if (projection !== mp) {
                vd?.release()
                r.close()
                return@post
            }
            reader = r
            display = vd
        }
    }

    /** 主动结束会话（不触发 onStopped） */
    fun stop() {
        val mp = projection ?: return
        projection = null
        handler.post { release() }
        mp.stop()
    }

    /** 不再使用：结束会话和线程 */
    fun destroy() {
        stop()
        thread.quitSafely()
    }

    // ------------------------------------------------------------ 盯屏
    /** 开始盯屏；回调在截屏线程，至多每 [SAMPLE_MS] 一次。再次调用换成新的回调 */
    fun watch(callback: (Sample) -> Unit) {
        handler.post {
            val vd = display ?: return@post
            fit(vd)
            onSample = callback
            vd.surface = reader?.surface
        }
    }

    fun unwatch() {
        handler.post {
            if (onSample == null) return@post
            stopSampling()
            if (grab == null) display?.surface = null
        }
    }

    private fun stopSampling() {
        onSample = null
        scheduled = false
        handler.removeCallbacks(sample)
        pending?.close()
        pending = null
    }

    private val sample = Runnable {
        scheduled = false
        val img = pending ?: return@Runnable
        pending = null
        val callback = onSample
        val s = if (callback != null) runCatching { Sample.of(img) }.getOrNull() else null
        img.close()
        if (s != null) callback?.invoke(s)
    }

    private fun arrived(r: ImageReader) {
        val img = runCatching { r.acquireLatestImage() }.getOrNull() ?: return
        val g = grab
        if (g != null) {
            grab = null
            g(img)
            return
        }
        if (onSample == null) return img.close()
        pending?.close()
        pending = img
        if (!scheduled) {
            scheduled = true
            handler.postDelayed(sample, SAMPLE_MS)
        }
    }

    // ------------------------------------------------------------ 截一帧
    /** 阻塞直到拿到一帧；在后台线程调用。正在盯屏的话会停掉 */
    fun capture(): Frame {
        val latch = CountDownLatch(1)
        var frame: Frame? = null
        var error: String? = null
        handler.post {
            val vd = display
            if (vd == null) {
                error = "录屏授权已结束"
                latch.countDown()
                return@post
            }
            stopSampling()
            // 断开再接上：画面静止时系统也会重新送一帧
            vd.surface = null
            fit(vd)
            val r = reader!!
            while (true) (runCatching { r.acquireLatestImage() }.getOrNull() ?: break).close()
            grab = { img ->
                try {
                    frame = toFrame(img)
                } catch (e: Exception) {
                    error = e.message
                } finally {
                    img.close()
                    vd.surface = null
                    latch.countDown()
                }
            }
            vd.surface = r.surface
        }
        if (!latch.await(1500, TimeUnit.MILLISECONDS)) {
            handler.post {
                grab = null
                if (onSample == null) display?.surface = null
            }
            throw CaptureException("截屏超时，请重试")
        }
        return frame ?: throw CaptureException(error ?: "截屏失败")
    }

    /** 转屏：同一个虚拟显示器改尺寸（不能新建），换一个对应尺寸的 ImageReader */
    private fun fit(vd: VirtualDisplay) {
        val size = Screen.size(ctx)
        val old = reader
        if (old != null && size.x == old.width && size.y == old.height) return
        vd.surface = null
        pending?.close()
        pending = null
        old?.close()
        reader = newReader(size.x, size.y)
        vd.resize(size.x, size.y, ctx.resources.displayMetrics.densityDpi)
    }

    // 3 个缓冲：手里留着一帧等采样时，acquireLatestImage 还需要两个空位
    private fun newReader(w: Int, h: Int) = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3).apply {
        setOnImageAvailableListener({ arrived(it) }, handler)
    }

    private fun release() {
        stopSampling()
        grab = null
        display?.release()
        display = null
        reader?.close()
        reader = null
    }

    private fun toFrame(img: Image): Frame {
        val w = img.width
        val h = img.height
        val plane = img.planes[0]
        val buf = plane.buffer
        val rowStride = plane.rowStride
        val out = ByteArray(w * h * 4)
        if (rowStride == w * 4) buf.get(out, 0, out.size)
        else for (y in 0 until h) {
            buf.position(y * rowStride)
            buf.get(out, y * w * 4, w * 4)
        }
        return Frame(seq.incrementAndGet(), w, h, out, Screen.content(ctx, w, h), ctx.resources.displayMetrics.density)
    }

    private companion object {
        val seq = AtomicInteger()

        /** 盯屏时两次采样至少隔这么久 */
        const val SAMPLE_MS = 80L
    }
}
