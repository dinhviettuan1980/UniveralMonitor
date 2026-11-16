package vn.tuandv.birdmonitor

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager

/**
 * Keeps the phone by the cage connected to the BirdMonitor server: camera and
 * microphone ([CameraClient]), speaker and screen ([SpeakerClient]). Runs while
 * the app is switched on and comes back after a reboot or an update.
 */
class BirdService : Service() {
    private lateinit var cfg: Config
    private var speaker: SpeakerClient? = null
    private var camera: CameraClient? = null
    private val main = Handler(Looper.getMainLooper())

    private var cpuLock: PowerManager.WakeLock? = null
    private var screenLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onCreate() {
        super.onCreate()
        cfg = Config(this)
        instance = this
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "BirdMonitor", NotificationManager.IMPORTANCE_MIN))
        startForeground(NOTIF_ID, notification("Đang khởi động…"))
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        // Keep the CPU and Wi-Fi awake so the links survive the screen being off.
        cpuLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "birdmonitor:cpu").apply { acquire() }
        @Suppress("DEPRECATION")
        wifiLock = (applicationContext.getSystemService(WIFI_SERVICE) as WifiManager)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "birdmonitor:wifi").apply { acquire() }
        speaker = SpeakerClient(this, cfg).also { it.start() }
        camera = CameraClient(this, cfg).also { it.start() }
        main.postDelayed(::tick, 5_000)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_RELOAD) {
            speaker?.restartIfChanged()
            camera?.restartIfChanged()
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        instance = null
        main.removeCallbacksAndMessages(null)
        speaker?.stop()
        camera?.stop()
        releaseScreen()
        cpuLock?.takeIf { it.isHeld }?.release()
        wifiLock?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }

    private fun tick() {
        val text = "Loa: ${speaker?.state} · Camera: ${camera?.state}"
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID, notification(text))
        main.postDelayed(::tick, 30_000)
    }

    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("BirdMonitor")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    fun wakeScreen() {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        if (screenLock == null) {
            @Suppress("DEPRECATION")
            screenLock = pm.newWakeLock(
                PowerManager.SCREEN_DIM_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE,
                "birdmonitor:screen",
            )
        }
        if (!screenLock!!.isHeld) screenLock!!.acquire(4 * 60 * 60 * 1000L)
    }

    fun releaseScreen() {
        screenLock?.takeIf { it.isHeld }?.release()
    }

    fun battery(): Pair<Int, Boolean> {
        val b = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = b?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = b?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val status = b?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        return Pair(if (level < 0) -1 else level * 100 / scale, charging)
    }

    fun status(): Pair<String?, String?> = Pair(speaker?.state, camera?.state)

    fun updateFailed(message: String) {
        camera?.updateStatus(message)
    }

    companion object {
        private const val CHANNEL = "bird"
        private const val NOTIF_ID = 1
        const val ACTION_RELOAD = "reload"

        @Volatile var instance: BirdService? = null; private set

        fun start(ctx: Context, reload: Boolean = false) {
            val i = Intent(ctx, BirdService::class.java)
            if (reload) i.action = ACTION_RELOAD
            ctx.startForegroundService(i)
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, BirdService::class.java))
        }
    }
}
