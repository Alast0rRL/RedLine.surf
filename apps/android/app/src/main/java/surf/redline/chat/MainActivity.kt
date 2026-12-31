package surf.redline.chat

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.lang.ref.WeakReference

class MainActivity : ComponentActivity() {
    companion object {
        const val EXTRA_ROOM = "room_id"
        const val EXTRA_ROUTE = "route"
        const val ACTION_INCOMING_CALL = "surf.redline.chat.INCOMING_CALL"
        const val ACTION_ANSWER_CALL = "surf.redline.chat.ANSWER_CALL"
    }

    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermission: PermissionRequest? = null
    /** Высота статус-бара в CSS-пикселях: страница рисуется под ним и сама отступает. */
    private var insetTopCss = 0
    private var insetBottomCss = 0

    private val pickMedia = registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(20)) { uris ->
        fileCallback?.onReceiveValue(uris.toTypedArray())
        fileCallback = null
    }
    private val pickOneMedia = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        fileCallback?.onReceiveValue(uri?.let { arrayOf(it) })
        fileCallback = null
    }

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        // parseResult видит только data.data; при выборе нескольких (а у многих проводников и одного)
        // файлы приходят в clipData — без этого страница получала null и окно отправки не открывалось
        val clip = r.data?.clipData
        val uris = if (r.resultCode == RESULT_OK && clip != null && clip.itemCount > 0) {
            Array(clip.itemCount) { clip.getItemAt(it).uri }
        } else {
            WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data)
        }
        fileCallback?.onReceiveValue(uris)
        fileCallback = null
    }

    private val mediaPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        val req = pendingPermission ?: return@registerForActivityResult
        pendingPermission = null
        val allowed = req.resources.filter { res ->
            val perm = permissionFor(res) ?: return@filter false
            granted[perm] == true || has(perm)
        }
        if (allowed.isEmpty()) req.deny() else req.grant(allowed.toTypedArray())
    }

    private val galleryPermission = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        Web.send("gallery", "state" to Gallery.state(this))
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        Web.send("notifications", "granted" to Notifier.canPost(this))
        ReminderSetup.onNotificationAnswer(this)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        root = FrameLayout(this).apply { setBackgroundColor(ContextCompat.getColor(context, R.color.bg)) }
        web = WebView(this).apply { setBackgroundColor(ContextCompat.getColor(context, R.color.bg)) }
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)

        // системные панели и клавиатура — отступами; фон корня = цвет шапки страницы
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            web.setPadding(0, 0, 0, 0)
            // Сверху страница уходит под статус-бар (цвет шапки совпадает сам), снизу — под панель навигации:
            // иначе под нижней кнопкой/окном видна полоса цвета шапки (баг «белая полоса снизу», 14.12.2026).
            // Отступ навигации страница берёт из --native-inset-bottom; при открытой клавиатуре — поднимаемся над ней.
            val keyboard = ime.bottom > bars.bottom
            (web.layoutParams as FrameLayout.LayoutParams).setMargins(bars.left, 0, bars.right, if (keyboard) ime.bottom else 0)
            web.requestLayout()
            insetTopCss = (bars.top / resources.displayMetrics.density).toInt()
            insetBottomCss = if (keyboard) 0 else (bars.bottom / resources.displayMetrics.density).toInt()
            pushInsets()
            WindowInsetsCompat.CONSUMED
        }

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString RedlineApp/${BuildConfig.VERSION_NAME} (Android)"
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        web.addJavascriptInterface(NativeBridge(this), "RedlineNative")
        web.webViewClient = Client()
        // запросы, которые проходят через service worker страницы, WebViewClient не видит
        if (Build.VERSION.SDK_INT >= 24) {
            android.webkit.ServiceWorkerController.getInstance().setServiceWorkerClient(object : android.webkit.ServiceWorkerClient() {
                override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? = interceptGallery(request)
            })
        }
        web.webChromeClient = Chrome()
        web.setDownloadListener { url, ua, disposition, mime, _ -> download(url, ua, disposition, mime) }
        Web.attach(web)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
            }
        })

        val start = intent?.data?.takeIf { isOurs(it) }?.toString() ?: BuildConfig.APP_URL
        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        if (web.url == null) web.loadUrl(start)
        handleIntent(intent, coldStart = true)
        maybeAskFullScreenIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent, coldStart = false)
    }

    private fun handleIntent(intent: Intent?, coldStart: Boolean) {
        intent ?: return
        val roomId = intent.getStringExtra(EXTRA_ROOM)
        val route = intent.getStringExtra(EXTRA_ROUTE)
        when (intent.action) {
            ACTION_INCOMING_CALL -> {
                setCallMode(true)
                if (roomId != null) Web.send("open-room", "roomId" to roomId)
            }
            ACTION_ANSWER_CALL -> {
                setCallMode(true)
                Notifier.cancelCall(this, roomId)
                if (roomId != null) Web.send("call-accept", "roomId" to roomId)
            }
            else -> when {
                route != null -> {
                    // открыли RedHead из напоминания — дальше отвечают на экране, вибрация не нужна
                    if (route.startsWith("/#/redhead")) ReminderRepeat.silence(this)
                    Web.send("open-route", "route" to route)
                }
                roomId != null -> {
                    Notifier.clearRoom(this, roomId)
                    Web.send("open-room", "roomId" to roomId)
                }
                // ссылка chat.redline.surf (приглашение) пришла в уже открытое приложение
                !coldStart && intent.data?.let { isOurs(it) } == true -> web.loadUrl(intent.data.toString())
            }
        }
    }

    /**
     * Android 14+: если полноэкранные уведомления запрещены, входящий звонок не развернётся
     * на заблокированном экране. Один раз за установку при обычном запуске предлагаем включить.
     */
    private fun maybeAskFullScreenIntent(intent: Intent?) {
        if (Build.VERSION.SDK_INT < 34) return
        if (intent?.action == ACTION_INCOMING_CALL || intent?.action == ACTION_ANSWER_CALL) return
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (nm.canUseFullScreenIntent()) return
        val prefs = getSharedPreferences("ui", MODE_PRIVATE)
        if (prefs.getBoolean("asked_full_screen_intent", false)) return
        prefs.edit().putBoolean("asked_full_screen_intent", true).apply()
        AlertDialog.Builder(this)
            .setMessage("Чтобы входящий звонок открывался на заблокированном экране, разрешите полноэкранные уведомления")
            .setPositiveButton("Открыть настройки") { _, _ -> openFullScreenIntentSettings() }
            .setNegativeButton("Позже", null)
            .show()
    }

    private fun openFullScreenIntentSettings() {
        try {
            startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$packageName")))
        } catch (_: ActivityNotFoundException) {
            openNotificationSettings()
        }
    }

    override fun onResume() {
        super.onResume()
        Web.foreground = true
        web.onResume()
        Updater.activity = WeakReference(this)
        Updater.check(this)
        RedHeadPin.refresh(this)
        ReminderSetup.check(this)
        // вернулись из настройки «Установка неизвестных приложений» — продолжаем установку сами
        if (Updater.pendingManual && Updater.status == "need_permission" && Updater.hasReady() && packageManager.canRequestPackageInstalls()) Updater.resumeAfterPermission(this)
    }

    override fun onStop() {
        super.onStop()
        // свернули — удобный момент поставить скачанное обновление (приложение перезапустится)
        if (!isChangingConfigurations) Updater.installIfReady(this)
        if (!isChangingConfigurations) RedHeadPin.refresh(this)
    }

    override fun onPause() {
        Web.foreground = false
        if (Updater.activity?.get() === this) Updater.activity = null
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        ReminderSetup.dismiss()
        Web.detach(web)
        (web.parent as? ViewGroup)?.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    // ---------- для моста ----------

    fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else if (!Notifier.canPost(this)) {
            openNotificationSettings()
        } else {
            Web.send("notifications", "granted" to true)
        }
    }

    /** Доступ к фото для встроенной галереи; ответ — событие gallery {state}. */
    fun requestGallery() {
        if (Gallery.state(this) == "granted") Web.send("gallery", "state" to "granted")
        else galleryPermission.launch(Gallery.permissions())
    }

    fun openAppSettings() {
        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
    }

    fun openNotificationSettings() {
        startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
    }

    fun applyTheme(color: String, dark: Boolean) {
        val c = runCatching { Color.parseColor(color) }.getOrNull() ?: return
        root.setBackgroundColor(c)
        WindowInsetsControllerCompat(window, root).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    /** Во время звонка — поверх экрана блокировки и без засыпания экрана. */
    fun setCallMode(on: Boolean) {
        setShowWhenLocked(on)
        setTurnScreenOn(on)
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    fun shareText(text: String) {
        startActivity(Intent.createChooser(
            Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), null))
    }

    fun openExternal(url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme !in setOf("http", "https", "mailto", "tel", "tg")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
        }
    }

    fun vibrate(ms: Long) {
        val v = getSystemService(Vibrator::class.java) ?: return
        v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE))
    }

    // ---------- внутреннее ----------

    private fun pushInsets() {
        web.evaluateJavascript(
            "document.documentElement.style.setProperty('--native-inset-top','${insetTopCss}px');" +
                "document.documentElement.style.setProperty('--native-inset-bottom','${insetBottomCss}px')", null)
    }

    /** Встроенная галерея: свои адреса отдаём из памяти телефона, всё остальное — как обычно. */
    private fun interceptGallery(request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (request.method != "GET" || !isOurs(url)) return null
        val path = url.path ?: return null
        return if (path.startsWith(Gallery.PREFIX)) Gallery.respond(this, path) else null
    }

    private fun isOurs(uri: Uri) = uri.scheme == "https" && uri.host == BuildConfig.APP_HOST

    private fun has(perm: String) = ContextCompat.checkSelfPermission(this, perm) == PackageManager.PERMISSION_GRANTED

    private fun permissionFor(resource: String) = when (resource) {
        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
        else -> null
    }

    private fun download(url: String, ua: String, disposition: String?, mime: String?) {
        if (!url.startsWith("https://")) return
        val name = URLUtil.guessFileName(url, disposition, mime)
        val req = DownloadManager.Request(Uri.parse(url))
            .setMimeType(mime)
            .addRequestHeader("User-Agent", ua)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
        getSystemService(DownloadManager::class.java)?.enqueue(req)
    }

    private inner class Client : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            interceptGallery(request)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            if (isOurs(uri)) return false
            // всё чужое (ссылки в сообщениях и т. п.) — во внешнем браузере/приложении
            openExternal(uri.toString())
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            Web.pageStarted()
        }

        override fun onPageFinished(view: WebView, url: String?) {
            pushInsets()
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // движок страницы упал или выгружен системой — пересоздаём экран, а не падаем целиком
            Web.detach(view)
            recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            runOnUiThread {
                if (!isOurs(request.origin)) return@runOnUiThread request.deny()
                val needed = request.resources.mapNotNull { permissionFor(it) }
                if (needed.isEmpty()) return@runOnUiThread request.deny()
                val missing = needed.filterNot { has(it) }
                if (missing.isEmpty()) {
                    request.grant(request.resources.filter { permissionFor(it) != null }.toTypedArray())
                } else {
                    pendingPermission?.deny()
                    pendingPermission = request
                    mediaPermissions.launch(missing.toTypedArray())
                }
            }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            // только фото/видео — системная галерея с выбором нескольких, как в мессенджерах
            val accept = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
            val visual = accept.isNotEmpty() && accept.all { it.startsWith("image/") || it.startsWith("video/") }
            if (visual) {
                val images = accept.all { it.startsWith("image/") }
                val videos = accept.all { it.startsWith("video/") }
                val type = when {
                    images -> ActivityResultContracts.PickVisualMedia.ImageOnly
                    videos -> ActivityResultContracts.PickVisualMedia.VideoOnly
                    else -> ActivityResultContracts.PickVisualMedia.ImageAndVideo
                }
                val req = androidx.activity.result.PickVisualMediaRequest.Builder().setMediaType(type).build()
                if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) pickMedia.launch(req) else pickOneMedia.launch(req)
                return true
            }
            return try {
                pickFiles.launch(params.createIntent().apply {
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                })
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }
    }
}
