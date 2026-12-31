package surf.redline.chat

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Постоянное закреплённое уведомление RedHead — только для владельца сервера.
 * Показывает воду/еду и напоминает о следующей воде; действие «+250 мл» пишет воду сразу.
 */
object RedHeadPin {
    const val CH_ID = "redhead_pin_v1"
    private const val TAG = "redhead-pin"
    private const val NOTIF_ID = 0
    private const val GROUP = "redhead-pin"
    private const val PREFS = "redhead_pin"
    private const val PERIOD_MS = 30 * 60 * 1000L

    const val ACTION_WATER = "surf.redline.chat.REDHEAD_PIN_WATER"
    const val ACTION_REPOST = "surf.redline.chat.REDHEAD_PIN_REPOST"
    const val ACTION_TICK = "surf.redline.chat.REDHEAD_PIN_TICK"

    private val io = Executors.newSingleThreadExecutor()
    private val HHMM: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.getDefault())

    private data class State(
        val waterMl: Int,
        val waterGoal: Int?,
        val kcal: Int,
        val kcalGoal: Int?,
        val nextAt: String?,
        val fetchedAt: Long,
    )

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Сервер подтвердил, что это владелец RedHead. */
    fun isOwner(ctx: Context): Boolean = prefs(ctx).getBoolean("owner", false)

    fun createChannel(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_ID, "RedHead — закреплено", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "Постоянное уведомление RedHead с водой и едой"
            group = "chat"
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
        })
    }

    /** Обновить с сервера (в фоне). Вызывать с главного потока можно. */
    fun refresh(ctx: Context, done: () -> Unit = {}) {
        val app = ctx.applicationContext
        val session = Session.get(app) ?: run { hide(app); done(); return }
        val token = session.accessToken
        io.execute {
            try {
                fetchAndApply(app, token)
            } finally {
                done()
            }
        }
    }

    /** Перерисовать из кэша (например после свайпа). Ничего не делает, если владелец не подтверждён. */
    fun repost(ctx: Context) {
        val app = ctx.applicationContext
        val p = prefs(app)
        if (!p.getBoolean("owner", false)) return
        val state = readState(app) ?: return
        if (Session.get(app) == null) return
        postNotification(app, state, stale = null, overrideLine = null)
    }

    /** Выход из аккаунта: убрать уведомление, забыть кэш и остановить будильник. */
    fun onLogout(ctx: Context) {
        val app = ctx.applicationContext
        hide(app)
        clearCache(app)
        cancelAlarm(app)
        ReminderRepeat.stopAll(app)
    }

    /** Будильник: обновить и переустановить, если пользователь — подтверждённый владелец. */
    fun onTick(ctx: Context, done: () -> Unit = {}) {
        val app = ctx.applicationContext
        val p = prefs(app)
        if (!p.getBoolean("owner", false)) {
            cancelAlarm(app)
            done()
            return
        }
        scheduleAlarm(app) // переустановить на следующие 30 минут
        refresh(app, done)
    }

    /** Ответ на push RedHead / поездки: просто обновить (проверка владельца внутри). */
    fun onRedHeadPush(ctx: Context) {
        refresh(ctx.applicationContext)
    }

    private fun fetchAndApply(ctx: Context, token: String) {
        val session = Session.get(ctx)
        // сессии нет или токен сменился до запроса — не трогаем
        if (session == null || session.accessToken != token) return
        val result = fetchDashboard(token)
        // после запроса токен мог смениться / выйти из аккаунта — не применять устаревший ответ
        val current = Session.get(ctx)
        if (current == null || current.accessToken != token) return
        when (result) {
            is FetchResult.Owner -> {
                saveState(ctx, result.state)
                markOwner(ctx, true)
                scheduleAlarm(ctx)
                postNotification(ctx, result.state, stale = null, overrideLine = null)
            }
            is FetchResult.NotOwner -> {
                hide(ctx)
                clearCache(ctx)
                cancelAlarm(ctx)
            }
            is FetchResult.Error -> {
                val p = prefs(ctx)
                if (!p.getBoolean("owner", false)) return
                val cached = readState(ctx) ?: return
                postNotification(ctx, cached, stale = cached.fetchedAt, overrideLine = null)
            }
        }
    }

    private sealed class FetchResult {
        data class Owner(val state: State) : FetchResult()
        data object NotOwner : FetchResult()
        data object Error : FetchResult()
    }

    private fun fetchDashboard(token: String): FetchResult {
        val conn = try {
            (URL("${BuildConfig.APP_URL}mari/dashboard").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 5000
                readTimeout = 5000
                setRequestProperty("Authorization", "Bearer $token")
                setRequestProperty("Accept", "application/json")
            }
        } catch (_: Exception) {
            return FetchResult.Error
        }
        return try {
            val code = conn.responseCode
            when (code) {
                200 -> {
                    val body = conn.inputStream.bufferedReader().readText()
                    parseState(body)?.let { FetchResult.Owner(it) } ?: FetchResult.Error
                }
                401, 403 -> FetchResult.NotOwner
                else -> FetchResult.Error
            }
        } catch (_: Exception) {
            FetchResult.Error
        } finally {
            conn.disconnect()
        }
    }

    private fun parseState(body: String): State? = runCatching {
        val root = JSONObject(body)
        val water = root.optJSONObject("water")
        val food = root.optJSONObject("food")
        val waterMl = water?.optInt("ml", 0) ?: 0
        val waterGoal = water?.optInt("goal_ml", -1)?.takeIf { it > 0 }
        val nextAt = water?.optString("next_at")?.takeIf { it.isNotBlank() && it != "null" }
        val kcal = food?.optDouble("kcal", 0.0)?.toInt() ?: 0
        val kcalGoalRaw = food?.optDouble("kcal_goal", Double.NaN)
        val kcalGoal = if (kcalGoalRaw != null && !kcalGoalRaw.isNaN() && kcalGoalRaw > 0) kcalGoalRaw.toInt() else null
        State(waterMl, waterGoal, kcal, kcalGoal, nextAt, System.currentTimeMillis())
    }.getOrNull()

    private fun markOwner(ctx: Context, owner: Boolean) {
        prefs(ctx).edit().putBoolean("owner", owner).apply()
    }

    private fun saveState(ctx: Context, s: State) {
        prefs(ctx).edit()
            .putInt("water_ml", s.waterMl)
            .putInt("water_goal", s.waterGoal ?: -1)
            .putInt("kcal", s.kcal)
            .putInt("kcal_goal", s.kcalGoal ?: -1)
            .putString("next_at", s.nextAt)
            .putLong("fetched_at", s.fetchedAt)
            .apply()
    }

    private fun readState(ctx: Context): State? {
        val p = prefs(ctx)
        if (!p.contains("fetched_at")) return null
        val wg = p.getInt("water_goal", -1)
        val kg = p.getInt("kcal_goal", -1)
        return State(
            waterMl = p.getInt("water_ml", 0),
            waterGoal = wg.takeIf { it > 0 },
            kcal = p.getInt("kcal", 0),
            kcalGoal = kg.takeIf { it > 0 },
            nextAt = p.getString("next_at", null),
            fetchedAt = p.getLong("fetched_at", 0L),
        )
    }

    private fun clearCache(ctx: Context) {
        prefs(ctx).edit().clear().apply()
    }

    private fun isOldDay(fetchedAt: Long): Boolean {
        val then = Instant.ofEpochMilli(fetchedAt).atZone(ZoneId.systemDefault()).toLocalDate()
        return then != LocalDate.now(ZoneId.systemDefault())
    }

    private fun postNotification(ctx: Context, state: State, stale: Long?, overrideLine: String?) {
        if (!Notifier.canPost(ctx)) return
        if (!prefs(ctx).getBoolean("owner", false)) return
        if (Session.get(ctx) == null) return

        val old = isOldDay(state.fetchedAt)
        val waterMl = if (old) 0 else state.waterMl
        val kcal = if (old) 0 else state.kcal

        val waterText = if (state.waterGoal != null) "Вода $waterMl из ${state.waterGoal} мл" else "Вода $waterMl мл"
        val foodText = if (state.kcalGoal != null) "Еда $kcal из ${state.kcalGoal} ккал" else "Еда $kcal ккал"
        val text = "$waterText · $foodText"

        val extraLine = overrideLine ?: when {
            stale != null -> "нет связи, данные на ${formatTime(stale)}"
            else -> nextWaterLine(state.nextAt)
        }
        val big = if (extraLine != null) "$text\n$extraLine" else text

        val open = PendingIntent.getActivity(
            ctx,
            "/#/redhead".hashCode(),
            Notifier.openRouteIntent(ctx, "/#/redhead"),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val delete = PendingIntent.getBroadcast(
            ctx,
            ACTION_REPOST.hashCode(),
            Intent(ctx, RedHeadPinReceiver::class.java).setAction(ACTION_REPOST),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val addWater = PendingIntent.getBroadcast(
            ctx,
            ACTION_WATER.hashCode(),
            Intent(ctx, RedHeadPinReceiver::class.java).setAction(ACTION_WATER),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val n = NotificationCompat.Builder(ctx, CH_ID)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle("RedHead")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(big))
            .setContentIntent(open)
            .setDeleteIntent(delete)
            .addAction(R.drawable.ic_notification_icon, "+250 мл", addWater)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setSortKey("0")
            .setGroup(GROUP)
            .build()
        try {
            NotificationManagerCompat.from(ctx).notify(TAG, NOTIF_ID, n)
        } catch (_: SecurityException) {
        }
    }

    private fun nextWaterLine(nextAt: String?): String? {
        val iso = nextAt ?: return null
        val at = runCatching { Instant.parse(iso) }.getOrNull() ?: return null
        if (!at.isAfter(Instant.now())) return null
        return "Напомню о воде в ${formatTime(at.toEpochMilli())}"
    }

    private fun formatTime(epochMs: Long): String =
        Instant.ofEpochMilli(epochMs).atZone(ZoneId.systemDefault()).format(HHMM)

    private fun hide(ctx: Context) {
        NotificationManagerCompat.from(ctx).cancel(TAG, NOTIF_ID)
    }

    // ---------- будильник (периодическое обновление) ----------

    fun scheduleAlarm(ctx: Context) {
        val app = ctx.applicationContext
        if (!prefs(app).getBoolean("owner", false)) return
        val am = app.getSystemService(AlarmManager::class.java)
        val at = System.currentTimeMillis() + PERIOD_MS
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarmPi(app))
    }

    fun cancelAlarm(ctx: Context) {
        val app = ctx.applicationContext
        app.getSystemService(AlarmManager::class.java).cancel(alarmPi(app))
    }

    private fun alarmPi(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
        ctx,
        ACTION_TICK.hashCode(),
        Intent(ctx, RedHeadPinReceiver::class.java).setAction(ACTION_TICK),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    // ---------- действие «+250 мл» ----------

    fun addWater(ctx: Context, done: () -> Unit) {
        val app = ctx.applicationContext
        val session = Session.get(app)
        if (session == null) {
            onLogout(app)
            done()
            return
        }
        val token = session.accessToken
        val asked = "water" in ReminderRepeat.sections(app)
        Notifier.clearWater(app) // нажали — вибрация прекращается сразу
        io.execute {
            try {
                val ok = postWater(token)
                val current = Session.get(app)
                // гонка: за время запроса вышли или сменили аккаунт — не воскрешать уведомление
                if (current == null || current.accessToken != token) return@execute
                if (ok) {
                    fetchAndApply(app, token)
                } else {
                    if (asked) ReminderRepeat.failed(app, "water")
                    val cached = readState(app)
                    if (cached != null) postNotification(app, cached, stale = null, overrideLine = "Не записано: нет связи")
                }
            } finally {
                done()
            }
        }
    }

    private fun postWater(token: String): Boolean {
        val conn = try {
            (URL("${BuildConfig.APP_URL}mari/water").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 5000
                readTimeout = 5000
                doOutput = true
                setRequestProperty("Authorization", "Bearer $token")
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("Accept", "application/json")
            }
        } catch (_: Exception) {
            return false
        }
        return try {
            conn.outputStream.use { it.write("{\"ml\":250}".toByteArray()) }
            conn.responseCode in 200..299
        } catch (_: Exception) {
            false
        } finally {
            conn.disconnect()
        }
    }
}

/** Действия закреплённого уведомления RedHead и периодический тик. */
class RedHeadPinReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            RedHeadPin.ACTION_WATER -> {
                val result = goAsync()
                RedHeadPin.addWater(context) { result.finish() }
            }
            RedHeadPin.ACTION_REPOST -> {
                // пользователь смахнул закреп — вернуть из кэша сразу
                RedHeadPin.repost(context)
            }
            RedHeadPin.ACTION_TICK -> {
                val result = goAsync()
                RedHeadPin.onTick(context) { result.finish() }
            }
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                // после перезагрузки/обновления: если владелец подтверждён — восстановить и обновить
                // сразу показываем сохранённое: сети после включения может ещё не быть
                RedHeadPin.repost(context)
                val result = goAsync()
                RedHeadPin.onTick(context) { result.finish() }
            }
        }
    }
}
