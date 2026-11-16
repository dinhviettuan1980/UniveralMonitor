package vn.tuandv.birdmonitor

import android.content.Context

const val DEFAULT_SERVER = "https://birdmonitor.tuandv.id.vn"

/** Settings, kept in the app's private SharedPreferences. */
class Config(ctx: Context) {
    private val p = ctx.getSharedPreferences("config", Context.MODE_PRIVATE)

    var server: String
        get() = p.getString("server", DEFAULT_SERVER)!!
        set(v) = p.edit().putString("server", v.trim().trimEnd('/')).apply()
    /** API token, empty when the server does not ask for one. */
    var token: String
        get() = p.getString("token", "")!!
        set(v) = p.edit().putString("token", v.trim()).apply()
    /**
     * Off until switched on: the server keeps one camera connection, so this
     * app and another one holding the camera would keep kicking each other out.
     */
    var enabled: Boolean
        get() = p.getBoolean("enabled", false)
        set(v) = p.edit().putBoolean("enabled", v).apply()

    /** wss://server/ws?role=speaker|camera */
    fun wsUrl(role: String): String {
        val base = server.replaceFirst("https://", "wss://").replaceFirst("http://", "ws://")
        return "$base/ws?role=$role"
    }
}
