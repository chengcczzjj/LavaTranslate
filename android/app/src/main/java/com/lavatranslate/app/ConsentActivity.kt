package com.lavatranslate.app

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Toast

/**
 * 开启翻译的唯一入口，透明的中转页：弹出系统录屏授权框（只有 Activity 能弹），允许后启动悬浮球。
 * 应用里的「打开悬浮球」、悬浮球、通知、下拉快捷开关都经过这里；从通知栏来时，打开页面会让通知栏收起。
 */
class ConsentActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) return
        if (!Settings.canDrawOverlays(this)) {
            // 还没设置好：去应用里
            startActivity(Intent(this, SettingsActivity::class.java))
            return finish()
        }
        val now = intent.getBooleanExtra(EXTRA_TRANSLATE, false)
        val svc = FloatService.instance
        if (intent.getBooleanExtra(EXTRA_QUICK, false)) {
            FloatService.start(this, FloatService.ACTION_QUICK)
            return finish()
        }
        if (svc?.granted == true) {
            svc.resume(now)
            if (!now) leaveApp()
            return finish()
        }
        val mpm = getSystemService(MediaProjectionManager::class.java)
        // Android 14 起默认让用户选「单个应用」，翻译要的是整个屏幕
        val i = if (Build.VERSION.SDK_INT >= 34) mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        else mpm.createScreenCaptureIntent()
        @Suppress("DEPRECATION")
        startActivityForResult(i, REQ)
    }

    @Deprecated("startActivityForResult")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ) {
            if (resultCode == RESULT_OK && data != null) {
                val now = intent.getBooleanExtra(EXTRA_TRANSLATE, false)
                FloatService.consented(this, resultCode, data, now)
                if (!now) leaveApp()
            } else Toast.makeText(this, "没有允许录屏，翻译没有开启", Toast.LENGTH_SHORT).show()
        }
        finish()
    }

    /** 在应用里点的「打开悬浮球」：退出应用界面，回到之前的页面 */
    private fun leaveApp() {
        SettingsActivity.instance?.finishAndRemoveTask()
    }

    override fun finish() {
        super.finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }

    companion object {
        /** 开启后马上翻译眼前这一屏；没有这个参数时等用户打开要翻译的页面 */
        const val EXTRA_TRANSLATE = "translate"

        /** 只打开输入翻译，不用录屏授权 */
        const val EXTRA_QUICK = "quick"
        private const val REQ = 7
    }
}
