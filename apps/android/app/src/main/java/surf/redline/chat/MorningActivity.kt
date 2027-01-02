package surf.redline.chat

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.util.Linkify
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.util.concurrent.Future
import java.util.concurrent.FutureTask

/** Утреннее сообщение RedHead на весь экран. Пока простой текст с сервера; отдельная страница будет позже. */
class MorningActivity : Activity() {
    companion object {
        /** Экран действительно открылся: прошивка может запретить окно из фона и ничего не сказать. */
        @Volatile
        var shown = false

        private const val EXTRA_IDLE = "idle_min"
        private const val EXTRA_OVER = "over_fitness"
        private const val SLEEP_EVERY_MS = 8000L
        private const val SLEEP_TRIES = 15  // две минуты: обычно сон приходит за полминуты

        private var ahead: Future<String>? = null

        private fun request(ctx: Context): Future<String> = FutureTask {
            // погода, задачи и календарь собираются на сервере, это бывает небыстро
            WakeWatch.fetch(ctx.applicationContext, "morning", 30_000)?.optString("text").orEmpty()
        }.also { Thread(it).start() }

        /** Начать собирать сводку до показа экрана, чтобы текст не менялся на глазах. */
        fun prepare(ctx: Context) {
            ahead = request(ctx)
        }

        /** idleMin — сколько телефон лежал: по нему сервер понимает, какой сон ждём. overFitness — под нами Mi Fitness. */
        fun intent(ctx: Context, idleMin: Long, overFitness: Boolean): Intent = Intent(ctx, MorningActivity::class.java)
            .putExtra(EXTRA_IDLE, idleMin).putExtra(EXTRA_OVER, overFitness)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION)
    }

    private lateinit var text: TextView
    private lateinit var retry: Button
    private lateinit var wait: TextView
    private val main = Handler(Looper.getMainLooper())
    private val askSleep = Runnable { sleep() }
    private var tries = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = dp(24)
        text = TextView(this).apply {
            setTextColor(0xFFF2F2F2.toInt())
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setLineSpacing(0f, 1.25f)
            autoLinkMask = Linkify.WEB_URLS
        }
        retry = button("Повторить") { load() }
        wait = TextView(this).apply {
            setTextColor(0xFF9A9A9A.toInt())
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setPadding(0, 0, 0, dp(16))
            setText("Загружаю сон с часов…")
            visibility = View.INVISIBLE // место занято всегда: иначе текст под строкой прыгает
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            addView(wait)
            addView(text)
            addView(retry)
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(ContextCompat.getColor(context, R.color.bg))
            addView(ScrollView(context).apply { addView(column) },
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            addView(LinearLayout(context).apply {
                gravity = Gravity.CENTER
                setPadding(pad, dp(8), pad, dp(16))
                addView(button("Закрыть") { close() }, LinearLayout.LayoutParams(0, dp(52), 1f).apply { marginEnd = dp(12) })
                addView(button("Открыть RedHead", accent = true) {
                    startActivity(Notifier.openRouteIntent(context, "/#/redhead"))
                    finish()
                }, LinearLayout.LayoutParams(0, dp(52), 1.4f))
            })
        }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            WindowInsetsCompat.CONSUMED
        }
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(
            OnBackInvokedDispatcher.PRIORITY_DEFAULT) { close() }
        start()
    }

    /** Уснул снова и проснулся, а прежний экран не закрыт. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        start()
    }

    @Deprecated("До Android 13")
    override fun onBackPressed() = close()

    override fun onDestroy() {
        main.removeCallbacks(askSleep)
        super.onDestroy()
    }

    /** Под нами остался Mi Fitness, открытый ради сна, — возвращаем на рабочий стол, а не в него. */
    private fun close() {
        if (intent.getBooleanExtra(EXTRA_OVER, false)) runCatching {
            startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        finish()
    }

    private fun start() {
        load()
        tries = 0
        main.removeCallbacks(askSleep)
        if (intent.getLongExtra(EXTRA_IDLE, 0) > 0) sleep()
    }

    /** Ждём, пока сон дойдёт от часов; каждый вопрос заодно просит сервер сходить за ним в облако. */
    private fun sleep() {
        val idle = intent.getLongExtra(EXTRA_IDLE, 0)
        Thread {
            val ready = WakeWatch.fetch(applicationContext, "sleep?idle_min=$idle", 8000)?.optBoolean("ready", false)
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                main.removeCallbacks(askSleep)
                when {
                    ready == true -> {
                        wait.visibility = View.INVISIBLE
                        if (tries > 0) load(quiet = true)
                    }
                    ++tries < SLEEP_TRIES -> {
                        wait.visibility = View.VISIBLE
                        main.postDelayed(askSleep, SLEEP_EVERY_MS)
                    }
                    else -> wait.visibility = View.INVISIBLE // в тексте сказано, что сон придёт позже
                }
            }
        }.start()
    }

    override fun onResume() {
        super.onResume()
        shown = true
        NotificationManagerCompat.from(this).cancel(WakeWatch.NOTIF_SHOW)
    }

    /** quiet — сводка уже на экране: меняем её только на новую. */
    private fun load(quiet: Boolean = false) {
        val job = ahead ?: request(this)
        ahead = null
        if (job.isDone) return show(job, quiet)
        if (!quiet) {
            retry.visibility = View.GONE
            text.text = "Собираю сводку…"
        }
        Thread {
            runCatching { job.get() }
            runOnUiThread { if (!isDestroyed) show(job, quiet) }
        }.start()
    }

    private fun show(job: Future<String>, quiet: Boolean) {
        val got = runCatching { job.get() }.getOrDefault("")
        if (quiet && (got.isEmpty() || got == text.text.toString())) return
        text.text = got.ifEmpty { "Доброе утро!\n\nСервер не отвечает, сводку показать не могу." }
        retry.visibility = if (got.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun button(label: String, accent: Boolean = false, click: () -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        setTextColor(0xFFFFFFFF.toInt())
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        stateListAnimator = null
        background = android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = dp(14).toFloat()
            setColor(if (accent) ContextCompat.getColor(context, R.color.accent) else 0xFF242424.toInt())
        }
        setOnClickListener { click() }
    }
}
