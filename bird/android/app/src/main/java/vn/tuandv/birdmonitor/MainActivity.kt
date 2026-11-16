package vn.tuandv.birdmonitor

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Setup: the on/off switch, the server, the permissions, updates. */
class MainActivity : Activity() {
    private lateinit var cfg: Config
    private lateinit var status: TextView
    private lateinit var notice: TextView
    private val ui = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cfg = Config(this)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }
        fun label(t: String, bold: Boolean = false) = TextView(this).apply {
            text = t
            if (bold) setTypeface(typeface, Typeface.BOLD)
            setPadding(0, pad / 2, 0, pad / 4)
        }.also { col.addView(it) }
        fun field(v: String, hint: String, secret: Boolean = false) = EditText(this).apply {
            setText(v)
            this.hint = hint
            isSingleLine = true
            inputType = if (secret) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }.also { col.addView(it) }
        fun button(t: String, on: () -> Unit) = Button(this).apply {
            text = t
            isAllCaps = false
            setOnClickListener { on() }
        }.also { col.addView(it) }

        status = label("").apply { setTypeface(Typeface.MONOSPACE) }

        val enabled = CheckBox(this).apply {
            text = "Bật camera, micro và loa cho vẹt"
            isChecked = cfg.enabled
            setOnCheckedChangeListener { _, on ->
                cfg.enabled = on
                if (on) { askCameraMic(); BirdService.start(this@MainActivity) } else BirdService.stop(this@MainActivity)
                refresh()
            }
        }.also { col.addView(it) }
        label("Chỉ một app dùng được camera: tắt \"Loa\" và \"Camera + micro\" trong app khác trước khi bật ở đây.")

        label("Máy chủ", true)
        val server = field(cfg.server, DEFAULT_SERVER)
        label("API token", true)
        val token = field(cfg.token, "để trống nếu server không bật", secret = true)
        button("Lưu") {
            cfg.server = server.text.toString().ifBlank { DEFAULT_SERVER }
            cfg.token = token.text.toString()
            if (enabled.isChecked) BirdService.start(this, reload = true)
            refresh()
        }

        label("Cấp quyền (một lần)", true)
        button("1. Cho phép Camera và Micro") { askCameraMic() }
        button("2. Cho chạy nền liên tục") {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }
        label("Thêm trên Samsung: Cài đặt → Bảo trì thiết bị → Pin → không cho BirdMonitor vào \"ứng dụng ngủ\". Khoá màn hình nên để \"Vuốt\" hoặc \"Không\".")
        button("3. Cho phép tự cập nhật") {
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
        }

        button("4. Bật Trợ năng → BirdMonitor (tự cập nhật)") {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        label("Chỉ để tự bấm \"Cài đặt\" khi cập nhật từ nút trên web, không cần ai cầm máy. Trên Samsung: Trợ năng → Dịch vụ đã cài đặt → BirdMonitor → Bật.")

        label("Cập nhật", true)
        button("Kiểm tra và cập nhật") {
            notice.text = "Đang kiểm tra…"
            Updater.run(this, cfg) { msg -> ui.post { notice.text = msg } }
        }
        notice = label("")
        label("Phiên bản ${BuildConfig.VERSION_NAME}")

        setContentView(ScrollView(this).apply { addView(col) })
        if (cfg.enabled) BirdService.start(this)
    }

    private fun camMicGranted() = PERMS.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun askCameraMic() {
        if (!camMicGranted()) requestPermissions(PERMS, 1)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        // The camera client retries on its own; make it pick the grant up now.
        if (camMicGranted() && cfg.enabled) BirdService.start(this, reload = true)
        refresh()
    }

    override fun onResume() {
        super.onResume()
        tick()
    }

    override fun onPause() {
        ui.removeCallbacksAndMessages(null)
        super.onPause()
    }

    private fun tick() {
        refresh()
        ui.postDelayed(::tick, 1_000)
    }

    private fun refresh() {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        fun ok(b: Boolean) = if (b) "✓" else "✗"
        val (speaker, camera) = BirdService.instance?.status() ?: Pair(null, null)
        status.text = buildString {
            append("${ok(cfg.enabled)} Đang bật\n")
            append("${ok(camMicGranted())} Quyền Camera + Micro\n")
            append("${ok(pm.isIgnoringBatteryOptimizations(packageName))} Chạy nền liên tục\n")
            append("${ok(packageManager.canRequestPackageInstalls())} Cho phép cài bản mới\n")
            append("${ok(UpdateTapService.enabled)} Trợ năng (tự bấm Cài đặt)\n")
            speaker?.let { append("• Loa: $it\n") }
            camera?.let { append("• Camera: $it\n") }
        }
    }

    companion object {
        private val PERMS = arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
    }
}
