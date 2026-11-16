package vn.tuandv.birdmonitor

import android.accessibilityservice.AccessibilityService
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Taps "Install" on Android's prompt during this app's own update, so the update
 * button on the web needs nobody at the phone. It does nothing outside the short
 * window [Updater] opens. Without this service the prompt just waits for a tap.
 */
class UpdateTapService : AccessibilityService() {
    private val main = Handler(Looper.getMainLooper())

    override fun onServiceConnected() {
        instance = this
    }

    override fun onDestroy() {
        instance = null
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun onInterrupt() {}

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = tap()

    /** Events can be missed while the screen wakes up: keep looking during the window. */
    private fun watch() {
        tap()
        if (SystemClock.uptimeMillis() < until) main.postDelayed(::watch, 1_000)
    }

    private fun tap() {
        if (SystemClock.uptimeMillis() >= until) return
        val root = rootInActiveWindow ?: return
        val pkg = root.packageName?.toString() ?: return
        if (!pkg.contains("packageinstaller")) return
        val byId = listOf("$pkg:id/ok_button", "android:id/button1")
            .firstNotNullOfOrNull { root.findAccessibilityNodeInfosByViewId(it).firstOrNull() }
        val b = byId ?: LABELS.firstNotNullOfOrNull { label ->
            root.findAccessibilityNodeInfosByText(label).firstOrNull { it.isClickable }
        } ?: return
        if (b.isEnabled) b.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    }

    companion object {
        private val LABELS = listOf("Cài đặt", "Install", "Tiếp", "Next")
        @Volatile private var until = 0L
        @Volatile private var instance: UpdateTapService? = null

        val enabled get() = instance != null

        /** The update is about to ask: tap for 2 minutes. */
        fun expect() {
            until = SystemClock.uptimeMillis() + 120_000
            instance?.let { s -> s.main.post { s.watch() } }
        }

        fun done() {
            until = 0
        }
    }
}
