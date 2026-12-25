package surf.redline.chat

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.net.URLEncoder

/**
 * Отдельное окно дополнения (или входа в Redline ID). Своя WebView без JavaScript-моста:
 * страница не получает доступа к RedlineNative.
 */
class AddonActivity : ComponentActivity() {
    private var web: WebView? = null
    private var login = false
    private var loginDone = false
    private var hosts: List<String> = emptyList()
    private var media: List<String> = emptyList()
    private var start = ""
    private var pendingPermission: PermissionRequest? = null

    private val mediaPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val req = pendingPermission ?: return@registerForActivityResult
        pendingPermission = null
        if (req.resources.all { res -> permissionFor(res)?.let { has(it) } == true }) req.grant(req.resources)
        else req.deny()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        login = intent.getBooleanExtra("login", false)
        if (!prepare()) return

        val view = WebView(this).apply { setBackgroundColor(ContextCompat.getColor(context, R.color.bg)) }
        web = view
        val root = FrameLayout(this).apply { setBackgroundColor(ContextCompat.getColor(context, R.color.bg)) }
        root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        // системные панели, вырез и клавиатура — отступами
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        with(view.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
        }
        CookieManager.getInstance().setAcceptCookie(true)
        view.webViewClient = Client()
        view.webChromeClient = Chrome()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (view.canGoBack()) view.goBack() else finish()
            }
        })

        view.loadUrl(start)
    }

    override fun onResume() {
        super.onResume()
        if (!isFinishing) prepare()
    }

    override fun onDestroy() {
        web?.let {
            (it.parent as? ViewGroup)?.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    /** Параметры окна; для дополнения — только после проверки подписи, иначе закрываемся. */
    private fun prepare(): Boolean {
        if (login) {
            hosts = listOf("home.redline.surf")
            media = emptyList()
            start = "https://home.redline.surf/auth/?rd=" +
                URLEncoder.encode("https://home.redline.surf/addons/done.html", "UTF-8")
            return true
        }
        val manifest = intent.getStringExtra("id")?.let { Addons.verified(this, it) }
        if (manifest == null) {
            Toast.makeText(this, "Подпись дополнения не прошла проверку", Toast.LENGTH_LONG).show()
            finish()
            return false
        }
        hosts = manifest.hosts
        media = manifest.media
        start = manifest.start
        title = manifest.name
        @Suppress("DEPRECATION")
        setTaskDescription(ActivityManager.TaskDescription(manifest.name))
        return true
    }

    private fun allowed(uri: Uri) = uri.scheme == "https" && uri.host in hosts && uri.port == -1

    /** Вход закончен: сохранить куки, обновить список и закрыть окно. */
    private fun checkLoginDone(uri: Uri): Boolean {
        if (!login || !allowed(uri) || uri.path?.startsWith("/addons/done") != true) return false
        if (!loginDone) {
            loginDone = true
            CookieManager.getInstance().flush()
            Addons.refresh(applicationContext)
            finish()
        }
        return true
    }

    private fun openExternal(uri: Uri) {
        if (uri.scheme != "http" && uri.scheme != "https") return
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    private fun has(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun permissionFor(resource: String): String? = when (resource) {
        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
        else -> null
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            // вложенные фреймы: только разрешённые хосты, наружу не открываем
            if (!request.isForMainFrame) return !allowed(uri)
            if (checkLoginDone(uri)) return true
            if (allowed(uri)) return false
            openExternal(uri)
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // движок страницы упал — закрываем только это окно, а не всё приложение
            web = null
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            finish()
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            val uri = Uri.parse(url)
            if (checkLoginDone(uri) || allowed(uri)) return
            // например, переадресация сервера на чужой адрес
            view.stopLoading()
            openExternal(uri)
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            runOnUiThread {
                val o = request.origin
                val needed = request.resources.map { permissionFor(it) }
                if (o.port != -1 || "${o.scheme}://${o.host}" !in media || needed.isEmpty() || needed.any { it == null }) {
                    return@runOnUiThread request.deny()
                }
                val missing = needed.filterNotNull().filterNot { has(it) }
                if (missing.isEmpty()) {
                    request.grant(request.resources)
                } else {
                    pendingPermission?.deny()
                    pendingPermission = request
                    mediaPermissions.launch(missing.toTypedArray())
                }
            }
        }
    }
}
