package vn.tuandv.birdmonitor

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Self-update from the BirdMonitor server: compares GET /api/android/latest with
 * this build, then hands /api/android/apk to PackageInstaller. Android shows its
 * "Install" prompt, which [UpdateTapService] taps (or someone, by remote); the new
 * version comes back up through [BootReceiver]. Started by the button in this app
 * or from the web, through the server ({"type":"update"}).
 */
object Updater {
    private const val TAG = "Updater"

    fun run(ctx: Context, cfg: Config, say: (String) -> Unit) {
        Thread {
            try {
                val http = OkHttpClient.Builder().readTimeout(60, TimeUnit.SECONDS).build()
                val latest = http.newCall(request(cfg, "/api/android/latest")).execute().use { r ->
                    if (!r.isSuccessful) throw IllegalStateException("HTTP ${r.code}")
                    JSONObject(r.body!!.string())
                }
                if (latest.optInt("versionCode") <= BuildConfig.VERSION_CODE) {
                    say("Đang là bản mới nhất (${BuildConfig.VERSION_NAME})")
                    return@Thread
                }
                say("Đang tải bản ${latest.optString("versionName")}…")
                install(ctx, http, cfg)
                say(if (UpdateTapService.enabled) "Đang cài bản mới, app sẽ tự nối lại"
                    else "Chưa bật Trợ năng: cần bấm \"Cài đặt\" trên điện thoại")
            } catch (e: Exception) {
                Log.w(TAG, "update", e)
                say("Không cập nhật được: ${e.message}")
            }
        }.start()
    }

    private fun request(cfg: Config, path: String) = Request.Builder().url(cfg.server + path).apply {
        if (cfg.token.isNotEmpty()) header("Authorization", "Bearer ${cfg.token}")
    }.build()

    private fun install(ctx: Context, http: OkHttpClient, cfg: Config) {
        val pi = ctx.packageManager.packageInstaller
        http.newCall(request(cfg, "/api/android/apk")).execute().use { r ->
            if (!r.isSuccessful) throw IllegalStateException("HTTP ${r.code}")
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                .apply { setAppPackageName(ctx.packageName) }
            val id = pi.createSession(params)
            pi.openSession(id).use { s ->
                s.openWrite("app.apk", 0, r.body!!.contentLength()).use { out ->
                    r.body!!.byteStream().copyTo(out)
                    s.fsync(out)
                }
                UpdateTapService.expect()
                val done = PendingIntent.getBroadcast(
                    ctx, id, Intent(ctx, UpdateReceiver::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
                )
                s.commit(done.intentSender)
            }
        }
    }
}

/** PackageInstaller's answer: wake the phone and show Android's confirmation, or report a failure. */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -1)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
                BirdService.instance?.wakeScreen()
                ctx.startActivity(Intent(ctx, UnlockActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                ctx.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            PackageInstaller.STATUS_SUCCESS -> {}
            else -> {
                UpdateTapService.done()
                BirdService.instance?.let {
                    it.releaseScreen()
                    it.updateFailed("Không cài được bản mới ($status): ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""}")
                }
            }
        }
    }
}
