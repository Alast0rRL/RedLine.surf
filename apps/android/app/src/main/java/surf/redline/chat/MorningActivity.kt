package surf.redline.chat

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import androidx.core.app.NotificationManagerCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.util.concurrent.Future
import java.util.concurrent.FutureTask

/**
 * Утренняя страница RedHead на весь экран. Вид — с сайта RedHead (apps/chat/src/redhead-site/morning), его можно менять
 * без нового APK. Данные берёт приложение (GET /mari/morning) и кладёт в страницу: токена и моста у неё нет.
 * Сайт не открылся — то же самое простым текстом.
 */
class MorningActivity : Activity() {
    companion object {
        /** Экран действительно открылся: прошивка может запретить окно из фона и ничего не сказать. */
        @Volatile
        var shown = false

        private const val EXTRA_IDLE = "idle_min"
        private const val EXTRA_OVER = "over_fitness"
        private const val HOST = "redhead.redline.surf"
        private const val SCHEME = "redline-morning"  // кнопки страницы: close, open, retry и ready — нарисовалась
        private const val PAGE_MS = 6000L
        private const val SLEEP_EVERY_MS = 8000L
        private const val SLEEP_TRIES = 15  // две минуты: обычно сон приходит за полминуты
        private val BG = Color.rgb(10, 10, 10)

        private var ahead: Future<JSONObject?>? = null

        private fun request(ctx: Context): Future<JSONObject?> = FutureTask {
            // погода, задачи и календарь собираются на сервере, это бывает небыстро
            WakeWatch.fetch(ctx.applicationContext, "morning", 30_000)
        }.also { Thread(it).start() }

        /** Начать собирать сводку до показа экрана, чтобы она не менялась на глазах. */
        fun prepare(ctx: Context) {
            ahead = request(ctx)
        }

        /** idleMin — сколько телефон лежал: по нему сервер понимает, какой сон ждём. overFitness — под нами Mi Fitness. */
        fun intent(ctx: Context, idleMin: Long, overFitness: Boolean): Intent = Intent(ctx, MorningActivity::class.java)
            .putExtra(EXTRA_IDLE, idleMin).putExtra(EXTRA_OVER, overFitness)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION)
    }

    private lateinit var root: FrameLayout
    private var web: WebView? = null
    private var loaded = false
    private var plain: TextView? = null
    private val main = Handler(Looper.getMainLooper())
    private val askSleep = Runnable { sleep() }
    private val tooLong = Runnable { showPlain() }
    private var tries = 0

    private var data: JSONObject? = null
    private var waiting = false
    private var failed = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this).apply { setBackgroundColor(BG) }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            WindowInsetsCompat.CONSUMED
        }
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(
            OnBackInvokedDispatcher.PRIORITY_DEFAULT) { close() }
        runCatching { openPage() }.onFailure { showPlain() }
        start()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun openPage() {
        val view = WebView(this).apply {
            setBackgroundColor(BG)
            alpha = 0f // до первого кадра с данными: ни заставки, ни пустой страницы
            isVerticalScrollBarEnabled = false
        }
        with(view.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            textZoom = 100
        }
        view.webViewClient = Client()
        web = view
        root.addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        main.postDelayed(tooLong, PAGE_MS)
        view.loadUrl("https://$HOST/redhead.html?morning")
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            if (uri.scheme == SCHEME) when (uri.host) {
                "ready" -> {
                    main.removeCallbacks(tooLong)
                    view.animate().alpha(1f).setDuration(200).start()
                }
                "close" -> close()
                "open" -> open()
                "retry" -> start()
            }
            return !(uri.scheme == "https" && uri.host == HOST)
        }

        override fun onPageFinished(view: WebView, url: String) {
            loaded = android.net.Uri.parse(url).let { it.scheme == "https" && it.host == HOST }
            push()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) showPlain()
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            showPlain()
            return true
        }
    }

    /** Отдать странице всё, что известно сейчас; страница может ещё загружаться — тогда отдадим по готовности. */
    private fun push() {
        plain?.text = plainText()
        if (!loaded) return
        val state = JSONObject().put("page", data?.optJSONObject("page") ?: JSONObject.NULL)
            .put("waiting", waiting).put("failed", failed)
        web?.evaluateJavascript("window.__rlMorning=$state;window.dispatchEvent(new Event('rl:morning'))", null)
    }

    /** Уснул снова и проснулся, а прежний экран не закрыт. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        start()
    }

    @Deprecated("До Android 13")
    override fun onBackPressed() = close()

    override fun onResume() {
        super.onResume()
        shown = true
        NotificationManagerCompat.from(this).cancel(WakeWatch.NOTIF_SHOW)
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        dropPage()
        super.onDestroy()
    }

    private fun dropPage() {
        main.removeCallbacks(tooLong)
        loaded = false
        web?.let {
            root.removeView(it)
            it.destroy()
        }
        web = null
    }

    /** Под нами остался Mi Fitness, открытый ради сна, — возвращаем на рабочий стол, а не в него. */
    private fun close() {
        if (intent.getBooleanExtra(EXTRA_OVER, false)) runCatching {
            startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        finish()
    }

    private fun open() {
        startActivity(Notifier.openRouteIntent(this, "/#/redhead"))
        finish()
    }

    private fun start() {
        tries = 0
        failed = false
        main.removeCallbacks(askSleep)
        waiting = intent.getLongExtra(EXTRA_IDLE, 0) > 0
        if (waiting) sleep()
        load()
    }

    /** Ждём, пока сон дойдёт от часов; каждый вопрос заодно просит сервер сходить за ним в облако. */
    private fun sleep() {
        val idle = intent.getLongExtra(EXTRA_IDLE, 0)
        Thread {
            val ready = WakeWatch.fetch(applicationContext, "sleep?idle_min=$idle", 8000)?.optBoolean("ready", false) == true
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                main.removeCallbacks(askSleep)
                when {
                    ready -> if (tries > 0) load(quiet = true) else {
                        waiting = false
                        push()
                    }
                    ++tries < SLEEP_TRIES -> main.postDelayed(askSleep, SLEEP_EVERY_MS)
                    else -> {
                        waiting = false
                        push()
                    }
                }
            }
        }.start()
    }

    /** quiet — сон пришёл, а сводка уже на экране: меняем её только на новую. */
    private fun load(quiet: Boolean = false) {
        val job = ahead ?: request(this)
        ahead = null
        if (!quiet) push()
        Thread {
            val got = runCatching { job.get() }.getOrNull()
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                if (quiet) waiting = false
                if (got != null) data = got
                failed = data == null
                push()
            }
        }.start()
    }

    private fun plainText() = data?.optString("text")?.ifEmpty { null }
        ?: if (failed) "Доброе утро!\n\nХоум не отвечает, сводку показать не могу." else "Собираю сводку…"

    /** Запасной вид: сайт не открылся. */
    private fun showPlain() {
        dropPage()
        if (plain != null || isDestroyed) return
        val pad = dp(24)
        val view = TextView(this).apply {
            setTextColor(0xFFF2F2F2.toInt())
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setLineSpacing(0f, 1.25f)
            setPadding(pad, pad, pad, pad)
            text = plainText()
        }
        plain = view
        root.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(ScrollView(context).apply { addView(view) }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(LinearLayout(context).apply {
                setPadding(pad, dp(8), pad, dp(16))
                addView(button("Закрыть", 0xFF242424.toInt()) { close() },
                    LinearLayout.LayoutParams(0, dp(52), 1f).apply { marginEnd = dp(12) })
                addView(button("Открыть RedHead", 0xFFC4001D.toInt()) { open() }, LinearLayout.LayoutParams(0, dp(52), 1.4f))
            })
        }, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun button(label: String, color: Int, click: (View) -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        stateListAnimator = null
        background = android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = dp(14).toFloat()
            setColor(color)
        }
        setOnClickListener(click)
    }
}
