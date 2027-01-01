package surf.redline.chat

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.text.util.Linkify
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Утреннее сообщение RedHead на весь экран. Пока простой текст с сервера; отдельная страница будет позже. */
class MorningActivity : Activity() {
    companion object {
        /** Экран действительно открылся: прошивка может запретить окно из фона и ничего не сказать. */
        @Volatile
        var shown = false

        fun intent(ctx: Context): Intent = Intent(ctx, MorningActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }

    private lateinit var text: TextView
    private lateinit var retry: Button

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
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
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
                addView(button("Закрыть") { finish() }, LinearLayout.LayoutParams(0, dp(52), 1f).apply { marginEnd = dp(12) })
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
        load()
    }

    override fun onResume() {
        super.onResume()
        shown = true
        NotificationManagerCompat.from(this).cancel(WakeWatch.NOTIF_SHOW)
    }

    private fun load() {
        retry.visibility = View.GONE
        text.text = "Доброе утро!\n\nСобираю сводку…"
        Thread {
            // погода, задачи и календарь собираются на сервере, это бывает небыстро
            val got = WakeWatch.fetch(applicationContext, "morning", 30_000)?.optString("text").orEmpty()
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                text.text = got.ifEmpty { "Доброе утро!\n\nСервер не отвечает, сводку показать не могу." }
                retry.visibility = if (got.isEmpty()) View.VISIBLE else View.GONE
            }
        }.start()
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
