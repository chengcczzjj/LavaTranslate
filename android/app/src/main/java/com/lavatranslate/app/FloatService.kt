package com.lavatranslate.app

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.view.Display
import android.view.WindowManager
import android.widget.Toast
import androidx.core.content.ContextCompat
import com.lavatranslate.app.capture.ProjectionCapturer
import com.lavatranslate.app.update.Updater

/**
 * 翻译开着时的前台服务：保管录屏授权（MediaProjection）、常驻通知、自动退出。悬浮球和翻译本身在 [LiveHost]。
 * 由 [ConsentActivity] 在用户允许录屏后启动；只用输入翻译时也会启动，用完就退。
 *
 * 省电：画面静止时不截屏、不联网；暂停几分钟后收回录屏授权（授权期间状态栏的共享计时每秒刷新一次）。
 * 长时间不用、或系统打开省电模式时自动退出（可在设置里关掉），退出时结束进程，把内存还给系统。
 */
class FloatService : Service(), LiveHost.Owner {
    private val app get() = LavaApp.instance
    private val main = Handler(Looper.getMainLooper())
    private lateinit var host: LiveHost
    private lateinit var projection: ProjectionCapturer

    /** 录屏授权还有效 */
    val granted get() = projection.active

    /** 悬浮球开着，可以翻译 / 自动翻译暂停了 */
    val running get() = host.running
    val paused get() = host.paused

    private val onSettings: () -> Unit = {
        main.post {
            scheduleIdle()
            host.settingsChanged()
        }
    }

    /** 上次用到的时间（elapsedRealtime，含休眠），用于「长时间不用自动退出」 */
    private var lastUse = SystemClock.elapsedRealtime()
    private val alarms by lazy { getSystemService(AlarmManager::class.java) }
    private val idleAlarm = AlarmManager.OnAlarmListener { onIdle() }

    /** 菜单、回复框开着时要自动退出：等它关掉再退 */
    private var pendingQuit: String? = null

    /** 只是为了输入翻译启动的，关掉就退出 */
    private var quickOnly = false

    private val powerSave = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (!getSystemService(PowerManager::class.java).isPowerSaveMode || !app.settings.bool("saverExit")) return
            if (host.panelOpen) pendingQuit = REASON_SAVER else quit(REASON_SAVER)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        val wctx = if (Build.VERSION.SDK_INT >= 30) {
            val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            createDisplayContext(display).createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
        } else this
        projection = ProjectionCapturer(this) { main.post { onProjectionStopped() } }
        host = LiveHost(wctx, wctx.getSystemService(WindowManager::class.java), projection, this)
        createChannel()
        startForegroundCompat(false)
        app.settings.onChange(onSettings)
        // 开着期间每天检查一次更新
        main.postDelayed(updateTick, 60_000)
        ContextCompat.registerReceiver(this, powerSave, IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
        getSystemService(NotificationManager::class.java).cancel(NOTICE_ID)
        used()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_CONSENT -> intent?.let { onConsent(it) }
            ACTION_QUICK -> {
                quickOnly = !granted && !host.running && !host.paused && !shown
                // 等通知栏、中转页收起
                main.postDelayed({ host.quick() }, SHADE_MS)
            }
            ACTION_PAUSE -> host.pause()
            ACTION_STOP -> quit()
            // 被系统杀掉后重新拉起：授权已经没了，留着悬浮球，点一下重新开启
            null -> if (Settings.canDrawOverlays(this)) {
                shown = true
                host.lost()
            } else quit()
        }
        return if (quickOnly) START_NOT_STICKY else START_STICKY
    }

    /** 悬浮球出现过（不是只用输入翻译） */
    private var shown = false

    private val updateTick: Runnable = object : Runnable {
        override fun run() {
            Updater.autoCheck(this@FloatService, 20 * 3600_000L)
            main.postDelayed(this, 3 * 3600_000L)
        }
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        alarms.cancel(idleAlarm)
        runCatching { unregisterReceiver(powerSave) }
        app.settings.offChange(onSettings)
        host.destroy()
        projection.destroy()
        if (instance === this) instance = null
        SettingsActivity.instance?.refresh()
        super.onDestroy()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        host.configChanged()
    }

    // ------------------------------------------------------------ 录屏授权
    private fun onConsent(intent: Intent) {
        @Suppress("DEPRECATION")
        val data = intent.getParcelableExtra<Intent>(EXTRA_DATA) ?: return
        try {
            // Android 14 起：拿到授权后、创建会话前，前台服务要带上 mediaProjection 类型
            startForegroundCompat(true)
            projection.start(intent.getIntExtra(EXTRA_CODE, 0), data)
        } catch (e: Exception) {
            startForegroundCompat(false)
            Toast.makeText(this, e.message ?: "录屏授权失败，请重试", Toast.LENGTH_SHORT).show()
            if (!shown) quit()
            return
        }
        quickOnly = false
        shown = true
        used()
        host.start(intent.getBooleanExtra(EXTRA_NOW, false))
    }

    /** 授权还在时再点「打开悬浮球」「翻译这一屏」：不用重新授权 */
    fun resume(now: Boolean) {
        used()
        if (now) main.postDelayed({ host.refresh() }, SHADE_MS) else host.start(false)
    }

    /** 系统收回了授权：锁屏、用户点了状态栏的停止共享、别的应用开始录屏 */
    private fun onProjectionStopped() {
        startForegroundCompat(false)
        host.lost()
    }

    /** 暂停太久：主动收回授权 */
    private val stopProjection = Runnable {
        if (!host.paused) return@Runnable
        projection.stop()
        startForegroundCompat(false)
        host.expired()
    }

    // ------------------------------------------------------------ LiveHost.Owner
    override fun requestConsent() {
        startActivity(Intent(this, ConsentActivity::class.java).putExtra(ConsentActivity.EXTRA_TRANSLATE, true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    override fun openApp() {
        startActivity(Intent(this, SettingsActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    override fun stateChanged() {
        main.removeCallbacks(stopProjection)
        if (host.paused) main.postDelayed(stopProjection, PROJECTION_IDLE_MS)
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification())
        SettingsActivity.instance?.refresh()
    }

    override fun panelClosed() {
        val reason = pendingQuit
        if (reason != null || quickOnly) main.post { quit(reason, keepApp = quickOnly) }
    }

    override fun quit() = quit(null)

    // ------------------------------------------------------------ 退出与省电
    /**
     * 彻底退出：悬浮球、常驻通知、录屏授权、翻译界面和应用界面都关掉，然后结束进程释放内存。
     * reason 不为空表示自动退出，留一条通知说明原因；keepApp：在应用界面里点的停止，界面留着
     */
    fun quit(reason: String?, keepApp: Boolean = false) {
        if (reason != null) notifyAutoExit(reason)
        if (!keepApp) SettingsActivity.instance?.finishAndRemoveTask()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        app.endProcessSoon()
    }

    /** 用了一次：重新计时 */
    override fun used() {
        lastUse = SystemClock.elapsedRealtime()
        scheduleIdle()
    }

    /** 「长时间不用自动退出」的时长（毫秒），0 表示从不 */
    private fun idleLimit(): Long {
        val min = app.settings.num("idleExit")
        return if (min.isNaN() || min <= 0) 0 else (min * 60_000).toLong()
    }

    /** 到点检查一次：允许推迟 10 分钟，方便系统和别的唤醒合并（也不需要精确闹钟权限） */
    private fun scheduleIdle() {
        alarms.cancel(idleAlarm)
        val limit = idleLimit()
        if (limit > 0) alarms.setWindow(AlarmManager.ELAPSED_REALTIME_WAKEUP, lastUse + limit, 10 * 60_000L, "lava:idle", idleAlarm, main)
    }

    private fun onIdle() {
        val limit = idleLimit()
        if (limit <= 0) return
        when {
            host.panelOpen -> used()
            SystemClock.elapsedRealtime() - lastUse < limit - 1000 -> scheduleIdle()
            else -> quit(REASON_IDLE)
        }
    }

    private fun notifyAutoExit(reason: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(NOTICE_CHANNEL, "自动退出提醒", NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) })
        val minutes = (idleLimit() / 60_000).toInt()
        val span = if (minutes >= 60 && minutes % 60 == 0) "${minutes / 60} 小时" else "$minutes 分钟"
        val why = if (reason == REASON_IDLE) "${span}没有使用" else "系统省电模式已打开"
        val n = Notification.Builder(this, NOTICE_CHANNEL)
            .setSmallIcon(R.drawable.ic_tile)
            .setContentTitle("翻译已自动关闭")
            .setContentText("${why}，已关闭以省电 · 点这里重新开启")
            .setContentIntent(consentIntent(4))
            .setAutoCancel(true)
            .setColor(LAVA)
            .setTimeoutAfter(12 * 3600_000L)
            .build()
        nm.notify(NOTICE_ID, n)
    }

    // ------------------------------------------------------------ 常驻通知
    private fun createChannel() {
        val ch = NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) }
        getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
    }

    /** 经由中转页翻译眼前这一屏：打开页面会让通知栏收起；没有授权时先请求 */
    private fun consentIntent(code: Int) = PendingIntent.getActivity(this, code, Intent(this, ConsentActivity::class.java).putExtra(ConsentActivity.EXTRA_TRANSLATE, true), PENDING)

    private fun serviceIntent(code: Int, action: String) = PendingIntent.getService(this, code, Intent(this, FloatService::class.java).setAction(action), PENDING)

    private fun notification(): Notification {
        val on = host.running
        val auto = host.auto
        val b = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_tile)
            .setContentTitle(if (on) (if (auto) "自动翻译已开启" else "悬浮球已开启") else if (host.paused) "自动翻译已暂停" else "翻译未开启")
            .setContentText(if (!on) "点悬浮球或「翻译这一屏」" else if (auto) "照常滑动，停下来就会翻译" else "点一下悬浮球，翻译眼前这一屏")
            .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, SettingsActivity::class.java), PENDING))
            .setOngoing(true)
            .setColor(LAVA)
        if (on && auto) b.addAction(Notification.Action.Builder(null, "暂停", serviceIntent(5, ACTION_PAUSE)).build())
        else b.addAction(Notification.Action.Builder(null, "翻译这一屏", consentIntent(1)).build())
        return b.addAction(Notification.Action.Builder(null, "关闭", serviceIntent(2, ACTION_STOP)).build()).build()
    }

    private fun startForegroundCompat(withProjection: Boolean) {
        val type = when {
            Build.VERSION.SDK_INT < 34 -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            withProjection -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            else -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        }
        startForeground(NOTIFICATION_ID, notification(), type)
    }

    companion object {
        const val ACTION_QUICK = "com.lavatranslate.app.QUICK"
        private const val ACTION_CONSENT = "com.lavatranslate.app.CONSENT"
        private const val ACTION_PAUSE = "com.lavatranslate.app.PAUSE"
        private const val ACTION_STOP = "com.lavatranslate.app.STOP"
        private const val EXTRA_CODE = "code"
        private const val EXTRA_DATA = "data"
        private const val EXTRA_NOW = "now"
        private const val PENDING = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        private const val CHANNEL = "bubble"
        private const val NOTIFICATION_ID = 1
        private const val NOTICE_CHANNEL = "notice"
        private const val NOTICE_ID = 3
        private const val REASON_IDLE = "idle"
        private const val REASON_SAVER = "saver"

        /** 通知栏、中转页收起要这么久 */
        private const val SHADE_MS = 450L

        /** 暂停后这么久没继续，就收回录屏授权 */
        private const val PROJECTION_IDLE_MS = 5 * 60_000L

        /** 熔岩色（与图标一致） */
        const val LAVA = 0xFFFF5A1F.toInt()

        @Volatile
        var instance: FloatService? = null
            private set

        fun start(ctx: Context, action: String) {
            ctx.startForegroundService(Intent(ctx, FloatService::class.java).setAction(action))
        }

        /** 用户允许录屏了：启动悬浮球。now：马上翻译眼前这一屏 */
        fun consented(ctx: Context, resultCode: Int, data: Intent, now: Boolean) {
            ctx.startForegroundService(
                Intent(ctx, FloatService::class.java).setAction(ACTION_CONSENT)
                    .putExtra(EXTRA_CODE, resultCode).putExtra(EXTRA_DATA, data).putExtra(EXTRA_NOW, now)
            )
        }
    }
}
