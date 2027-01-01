package surf.redline.chat

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Владелец RedHead: подтверждение с сервера (нужно подсказке ReminderSetup) и кнопка «Выпил 250 мл» в напоминании.
 * Постоянного уведомления с водой и едой больше нет (31.12.2026, просьба владельца): только сами напоминания.
 */
object RedHeadOwner {
    const val ACTION_WATER = "surf.redline.chat.REDHEAD_WATER"
    private const val PREFS = "redhead_pin" // имя прежнее, чтобы подтверждение пережило обновление

    private val io = Executors.newSingleThreadExecutor()

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Сервер подтвердил, что это владелец RedHead. */
    fun isOwner(ctx: Context): Boolean = prefs(ctx).getBoolean("owner", false)

    /** Спросить сервер в фоне. Нет связи — остаётся прежний ответ. */
    fun refresh(ctx: Context) {
        val app = ctx.applicationContext
        val token = Session.get(app)?.accessToken ?: return
        io.execute {
            val code = request("nag", token, null)
            // за время запроса могли выйти или сменить аккаунт
            if (Session.get(app)?.accessToken != token) return@execute
            when (code) {
                200 -> {
                    prefs(app).edit().putBoolean("owner", true).apply()
                    WakeWatch.sync(app)
                }
                401, 403 -> {
                    prefs(app).edit().clear().apply()
                    WakeWatch.stop(app)
                }
            }
        }
    }

    /** Выход из аккаунта: забыть владельца и замолчать. */
    fun onLogout(ctx: Context) {
        val app = ctx.applicationContext
        prefs(app).edit().clear().apply()
        ReminderRepeat.stopAll(app)
        WakeWatch.stop(app)
    }

    /** Кнопка «Выпил 250 мл». */
    fun addWater(ctx: Context, done: () -> Unit) {
        val app = ctx.applicationContext
        val token = Session.get(app)?.accessToken
        if (token == null) {
            onLogout(app)
            done()
            return
        }
        Notifier.clearWater(app) // нажали — вибрация прекращается сразу
        io.execute {
            try {
                val code = request("water", token, "{\"ml\":250}")
                if (code !in 200..299 && Session.get(app)?.accessToken == token) ReminderRepeat.failed(app, "water")
            } finally {
                done()
            }
        }
    }

    /** Код ответа `/mari/<name>`; 0 — нет связи. С телом — POST. */
    private fun request(name: String, token: String, body: String?): Int = runCatching {
        val c = URL("${BuildConfig.APP_URL}mari/$name").openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 4000
            c.readTimeout = 4000
            c.setRequestProperty("Authorization", "Bearer $token")
            c.setRequestProperty("Accept", "application/json")
            if (body != null) {
                c.requestMethod = "POST"
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toByteArray()) }
            }
            c.responseCode
        } finally {
            c.disconnect()
        }
    }.getOrDefault(0)
}

class RedHeadWaterReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != RedHeadOwner.ACTION_WATER) return
        val result = goAsync()
        RedHeadOwner.addWater(context) { result.finish() }
    }
}
