package vn.tuandv.uni

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.content.pm.PackageManager
import android.Manifest
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.content.ContentValues
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import android.widget.Toast
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar

/**
 * UniMonitor (UniveralMonitor): mở trang web https://uni.tuandv.id.vn/ trong WebView.
 * App luôn chạy bản web mới nhất (không cần cập nhật APK khi web đổi); đăng nhập SSO
 * (cổng nginx + Keycloak tại tuandv.id.vn) chạy ngay trong WebView, cookie được giữ lại.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var progress: ProgressBar
    private var failedUrl: String? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        web = WebView(this)
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = View.GONE
        }
        val root = FrameLayout(this)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(progress, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(4), Gravity.TOP))
        setContentView(root)

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(web, true)
        }

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            // Google chặn đăng nhập trong WebView nhận ra qua "; wv" trong User-Agent.
            userAgentString = userAgentString.replace("; wv)", ")") + " UniApp/" + BuildConfigLite.VERSION
        }

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !stayInApp(request.url)

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                progress.visibility = View.VISIBLE
            }

            override fun onPageFinished(view: WebView, url: String) {
                progress.visibility = View.GONE
                view.evaluateJavascript(BLOB_HOOK, null)
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                failedUrl = request.url.toString()
                view.loadDataWithBaseURL(null, offlinePage(error.description?.toString() ?: ""), "text/html", "utf-8", null)
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
            }

            // Gọi thoại/video (khung chat tdv-chat): trang xin micro/camera -> xin quyền Android rồi cấp cho trang.
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread { handleMediaRequest(request) }
            }

            // Chọn file: tải âm thanh lên (dạy nói), ảnh mẫu người.
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), REQ_FILE)
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback = null
                    false
                }
            }
        }
        web.addJavascriptInterface(Retry(), "UniRetry")
        web.addJavascriptInterface(Saver(), "UniSave")
        web.setDownloadListener { url, _, _, _, _ -> openOutside(Uri.parse(url)) }

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl(startUrl(intent))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.data?.let { web.loadUrl(startUrl(intent)) }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    @Deprecated("Activity.onBackPressed vẫn là cách đơn giản nhất khi không dùng AndroidX")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @Deprecated("Không dùng AndroidX Activity Result API")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_FILE) return
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
        fileCallback = null
    }

    /**
     * Trang tải file bằng link blob: (vd "Xuất bản tóm tắt .md") — WebView không tự tải được.
     * BLOB_HOOK giữ lại Blob lúc trang tạo link, khi bấm link tải thì gửi nội dung sang đây:
     * file chữ -> mở bảng Chia sẻ (lưu Drive/Zalo/Ghi chú…), file khác -> lưu vào Tải xuống (Android 10+).
     */
    inner class Saver {
        @android.webkit.JavascriptInterface
        fun save(name: String, mime: String, b64: String) {
            val bytes = Base64.decode(b64, Base64.DEFAULT)
            val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifBlank { "tai-xuong" }
            runOnUiThread {
                if (mime.startsWith("text/") || safe.endsWith(".md") || safe.endsWith(".txt")) {
                    val send = Intent(Intent.ACTION_SEND).setType("text/plain")
                        .putExtra(Intent.EXTRA_SUBJECT, safe)
                        .putExtra(Intent.EXTRA_TEXT, String(bytes, Charsets.UTF_8))
                    startActivity(Intent.createChooser(send, "Lưu / chia sẻ $safe"))
                } else if (Build.VERSION.SDK_INT >= 29) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safe)
                        put(MediaStore.Downloads.MIME_TYPE, mime.ifBlank { "application/octet-stream" })
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    if (uri != null) contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    Toast.makeText(this@MainActivity, if (uri != null) "Đã lưu vào Tải xuống: $safe" else "Không lưu được file", Toast.LENGTH_LONG).show()
                } else {
                    Toast.makeText(this@MainActivity, "Máy Android này chưa hỗ trợ lưu file từ app", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private var pendingMedia: PermissionRequest? = null

    private fun handleMediaRequest(request: PermissionRequest) {
        val host = request.origin.host
        if (!isOurHost(host)) { request.deny(); return }
        val need = mutableListOf<String>()
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in request.resources) need += Manifest.permission.RECORD_AUDIO
        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in request.resources) need += Manifest.permission.CAMERA
        val missing = need.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) { grantAllowed(request); return }
        pendingMedia?.deny()
        pendingMedia = request
        requestPermissions(missing.toTypedArray(), REQ_MEDIA)
    }

    /** Cấp cho trang những tài nguyên mà Android đã cho phép (từ chối camera vẫn gọi thoại được). */
    private fun grantAllowed(request: PermissionRequest) {
        val ok = request.resources.filter {
            when (it) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                else -> false
            }
        }
        if (ok.isEmpty()) request.deny() else request.grant(ok.toTypedArray())
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_MEDIA) return
        pendingMedia?.let { grantAllowed(it) }
        pendingMedia = null
    }

    private fun startUrl(intent: Intent?): String {
        val data = intent?.data
        return if (data != null && isOurHost(data.host)) data.toString() else START
    }

    /** Trang của hệ thống (và các bước đăng nhập) mở trong app; link ngoài mở bằng trình duyệt/app khác. */
    private fun stayInApp(uri: Uri): Boolean {
        val scheme = uri.scheme ?: return false
        if (scheme != "https" && scheme != "http") {
            openOutside(uri)
            return false
        }
        val host = uri.host ?: return false
        if (isOurHost(host) || AUTH_HOSTS.any { host == it || host.endsWith(".$it") }) return true
        openOutside(uri)
        return false
    }

    private fun isOurHost(host: String?) = host != null && (host == "tuandv.id.vn" || host.endsWith(".tuandv.id.vn"))

    private fun openOutside(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
        }
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun offlinePage(reason: String) = """
        <!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
        font-family:sans-serif;background:#F9FAFB;color:#1A0A00;text-align:center;padding:24px;box-sizing:border-box}
        .i{font-size:56px}p{color:#7a6e62;margin:8px 0 24px}
        button{border:0;border-radius:999px;background:#1F2937;color:#fff;font-size:16px;padding:12px 28px}</style></head>
        <body><div class="i">🎙️</div><h2>Không kết nối được</h2>
        <p>Kiểm tra mạng rồi thử lại.<br><small>${reason.replace("<", "")}</small></p>
        <button onclick="UniRetry.retry()">Thử lại</button></body></html>
    """.trimIndent()

    inner class Retry {
        @android.webkit.JavascriptInterface
        fun retry() {
            runOnUiThread { web.loadUrl(failedUrl ?: START) }
        }
    }

    companion object {
        const val REQ_MEDIA = 41
        const val REQ_FILE = 42

        /** Giữ Blob theo URL (trang thu hồi URL ngay sau a.click()) và chặn tải link blob: để gửi sang Saver. */
        val BLOB_HOOK = """
            (function () {
              if (window.__uniBlobHook) return; window.__uniBlobHook = true;
              var keep = {}, mk = URL.createObjectURL.bind(URL);
              URL.createObjectURL = function (o) { var u = mk(o); if (o instanceof Blob) keep[u] = o; return u; };
              function send(a) {
                var b = keep[a.href]; if (!b) return false;
                var r = new FileReader();
                r.onload = function () { UniSave.save(a.download || 'tai-xuong', b.type || '', String(r.result).split(',')[1] || ''); };
                r.readAsDataURL(b); return true;
              }
              var click = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function () {
                if (this.href && this.href.indexOf('blob:') === 0 && send(this)) return;
                return click.apply(this, arguments);
              };
              document.addEventListener('click', function (e) {
                var a = e.target && e.target.closest && e.target.closest('a[href^="blob:"]');
                if (a && send(a)) e.preventDefault();
              }, true);
            })();
        """.trimIndent()
        const val START = "https://uni.tuandv.id.vn/"

        /** Nhà cung cấp đăng nhập mà Keycloak có thể chuyển sang (phải ở lại trong app để quay về). */
        val AUTH_HOSTS = listOf("accounts.google.com", "google.com", "gstatic.com", "facebook.com", "appleid.apple.com")
    }
}

private object BuildConfigLite {
    const val VERSION = "1.0.0"
}
