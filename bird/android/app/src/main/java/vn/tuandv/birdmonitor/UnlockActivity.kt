package vn.tuandv.birdmonitor

import android.app.Activity
import android.app.KeyguardManager
import android.os.Bundle
import android.view.WindowManager

/** Invisible: lifts a swipe lock screen so Android's install prompt can show. */
class UnlockActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION")
        window.addFlags(
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD,
        )
        val km = getSystemService(KEYGUARD_SERVICE) as KeyguardManager
        if (km.isKeyguardLocked && !km.isKeyguardSecure) km.requestDismissKeyguard(this, null)
        finish()
    }
}
