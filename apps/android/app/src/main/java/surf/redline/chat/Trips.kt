package surf.redline.chat

import android.app.Activity
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.AlarmClock
import android.util.Base64
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Calendar
import java.util.concurrent.Executors

/**
 * Поездки RedHead: список от веб-части и из push, постоянное уведомление с обратным отсчётом,
 * будильник в «Часах» за 15 минут до прибытия поезда и запасной громкий сигнал.
 * Задержка «+10 мин» из шторки применяется сразу и ждёт в очереди, пока не уйдёт на сервер.
 */
object Trips {
    private const val PREFS = "trips"
    private const val CH_LIVE = "trip_live_v1"
    private const val CH_ALARM = "trip_alarm_v1"
    private const val BEFORE_MS = 3 * 3600_000L
    private const val TICK_MS = 5 * 60_000L
    private const val LEAD_MS = 15 * 60_000L
    private const val DAY_MS = 24 * 3600_000L
    private val HHMM = DateTimeFormatter.ofPattern("HH:mm")
    private val io = Executors.newSingleThreadExecutor()

    private data class Trip(
        val id: Int,
        val train: Boolean,
        val number: String,
        val carriage: String,
        val seat: String,
        val from: String,
        val to: String,
        val depart: OffsetDateTime,
        val arrive: OffsetDateTime?,
    ) {
        val departMs get() = depart.toInstant().toEpochMilli()
        val arriveMs get() = arrive?.toInstant()?.toEpochMilli()
        /** Когда звонить: за 15 минут до прибытия поезда, с точностью до минуты (как в «Часах»). */
        val alarmAt get() = if (train) arriveMs?.let { (it - LEAD_MS) / 60_000 * 60_000 } else null
        val title get() = "$from → $to"
        val name get() = (if (train) "Поезд " else "Рейс ") + number
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun array(ctx: Context, key: String): JSONArray =
        runCatching { JSONArray(prefs(ctx).getString(key, "[]")) }.getOrDefault(JSONArray())

    private fun JSONArray.objects() = (0 until length()).mapNotNull { optJSONObject(it) }

    private fun JSONObject.text(key: String) = if (isNull(key)) "" else optString(key)

    /** Сохранённые поездки с учётом ещё не отправленных задержек. */
    @Synchronized
    private fun list(ctx: Context): List<Trip> {
        val pending = array(ctx, "pending").objects()
        return array(ctx, "list").objects().mapNotNull { o ->
            runCatching {
                val id = o.getInt("id")
                val shift = pending.filter { it.optInt("id") == id }.sumOf { it.optLong("minutes") }
                Trip(
                    id = id,
                    train = o.optString("kind") == "train",
                    number = o.text("number"),
                    carriage = o.text("carriage"),
                    seat = o.text("seat"),
                    from = o.text("from"),
                    to = o.text("to"),
                    depart = OffsetDateTime.parse(o.getString("depart_at")).plusMinutes(shift),
                    arrive = o.text("arrive_at").takeIf { it.isNotEmpty() }?.let { OffsetDateTime.parse(it).plusMinutes(shift) },
                )
            }.getOrNull()
        }
    }

    /**
     * Новый список с сервера. [full] = false для push: туда дальние поездки могут не поместиться,
     * поэтому такой список только дополняет и обновляет сохранённый по id, ничего не удаляя.
     */
    @Synchronized
    fun apply(ctx: Context, json: String, full: Boolean = true) {
        val arr = runCatching { JSONArray(json) }.getOrNull() ?: return
        val ids = arr.objects().map { it.optInt("id") }.toSet()
        if (!full) array(ctx, "list").objects().filter { it.optInt("id") !in ids }.forEach { arr.put(it) }
        val kept = arr.objects().map { it.optInt("id") }.toSet()
        list(ctx).filter { it.id !in kept }.forEach { drop(ctx, it.id) }
        prefs(ctx).edit().putString("list", arr.toString()).apply()
        if (full) ticketDir(ctx).listFiles()?.filter { it.nameWithoutExtension.toIntOrNull() !in ids }?.forEach { it.delete() }
        refresh(ctx)
    }

    /** Выход из аккаунта: убрать уведомления и сигналы, забыть поездки. */
    fun clear(ctx: Context) {
        apply(ctx, "[]")
        prefs(ctx).edit().remove("pending").apply()
    }

    // ---------- билеты ----------

    private fun ticketDir(ctx: Context) = File(ctx.filesDir, "tickets")

    private fun ticketFile(ctx: Context, id: Int) = File(ticketDir(ctx), "$id.pdf")

    @Synchronized
    fun saveTicket(ctx: Context, id: Int, base64: String): Boolean {
        // после выхода из аккаунта запоздавшую загрузку не сохраняем
        if (Session.get(ctx) == null) return false
        val bytes = Base64.decode(base64.substringAfter("base64,"), Base64.DEFAULT)
        if (bytes.isEmpty()) return false
        ticketDir(ctx).mkdirs()
        val tmp = File(ticketDir(ctx), "$id.tmp").apply { writeBytes(bytes) }
        if (!tmp.renameTo(ticketFile(ctx, id))) return false
        refresh(ctx) // в уведомлении появится кнопка «Билет»
        return true
    }

    /** Открыть сохранённый PDF системным просмотрщиком — без сети. */
    fun openTicket(ctx: Context, id: Int): Boolean = runCatching {
        val file = ticketFile(ctx, id)
        if (!file.isFile) return false
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", file)
        ctx.startActivity(
            Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/pdf")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    }.getOrDefault(false)

    /** О какой поездке напоминание: по номеру в тексте, иначе ближайшая с сохранённым билетом. */
    fun tripFor(ctx: Context, text: String): Int? {
        val trips = list(ctx).filter { ticketFile(ctx, it.id).isFile }.sortedBy { it.departMs }
        return (trips.firstOrNull { it.number.isNotEmpty() && text.contains(it.number) } ?: trips.firstOrNull())?.id
    }

    fun addTicketAction(ctx: Context, builder: NotificationCompat.Builder, id: Int?) {
        if (id == null || !ticketFile(ctx, id).isFile) return
        val pi = PendingIntent.getActivity(
            ctx, id,
            Intent(ctx, TicketActivity::class.java).setData(Uri.parse("redline://ticket/$id"))
                .putExtra(TripReceiver.EXTRA_ID, id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        builder.addAction(R.drawable.ic_notification_icon, "Билет", pi)
    }

    private fun drop(ctx: Context, id: Int) {
        NotificationManagerCompat.from(ctx).cancel(liveTag(id), 0)
        NotificationManagerCompat.from(ctx).cancel(ringTag(id), 0)
        val am = ctx.getSystemService(AlarmManager::class.java)
        am.cancel(broadcast(ctx, TripReceiver.TICK, id))
        am.cancel(broadcast(ctx, TripReceiver.RING, id))
    }

    private fun liveTag(id: Int) = "trip:$id"
    private fun ringTag(id: Int) = "trip-alarm:$id"

    private fun broadcast(ctx: Context, action: String, id: Int): PendingIntent = PendingIntent.getBroadcast(
        ctx,
        id,
        Intent(ctx, TripReceiver::class.java).setAction(action)
            .setData(Uri.parse("redline://trip/$id"))
            .putExtra(TripReceiver.EXTRA_ID, id),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    private fun exact(ctx: Context, at: Long, pi: PendingIntent) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
            am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        } else {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        }
    }

    private fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_LIVE, "Поездки", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Отсчёт до отправления и прибытия"
            setSound(null, null)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        })
        nm.createNotificationChannel(NotificationChannel(CH_ALARM, "Скоро прибытие", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Громкий сигнал за 15 минут до прибытия, если будильник не поставлен"
            setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 800, 400, 800, 400, 800)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        })
    }

    /** Перерисовать уведомления и заново расставить тики. Безопасно вызывать сколько угодно раз. */
    @Synchronized
    fun refresh(ctx: Context) {
        val trips = list(ctx)
        if (trips.isEmpty()) return
        createChannels(ctx)
        val am = ctx.getSystemService(AlarmManager::class.java)
        val nm = NotificationManagerCompat.from(ctx)
        val now = System.currentTimeMillis()
        for (t in trips) {
            val end = t.arriveMs ?: t.departMs
            val start = t.departMs - BEFORE_MS
            val tick = broadcast(ctx, TripReceiver.TICK, t.id)
            val ring = broadcast(ctx, TripReceiver.RING, t.id)
            if (now >= end) {
                drop(ctx, t.id)
                continue
            }
            if (now >= start) show(ctx, t, now) else nm.cancel(liveTag(t.id), 0)
            val next = if (now < start) start else listOf(now + TICK_MS, t.departMs, end).filter { it > now }.min()
            exact(ctx, next, tick)

            val at = t.alarmAt
            if (at == null || coveredByClock(ctx, t, at)) {
                am.cancel(ring)
                nm.cancel(ringTag(t.id), 0)
            } else if (at > now) {
                // задержка отодвинула время — прежний сигнал убираем
                nm.cancel(ringTag(t.id), 0)
                exact(ctx, at, ring)
            } else if (prefs(ctx).getLong("rang_${t.id}", 0) != at) {
                if (ring(ctx, t)) prefs(ctx).edit().putLong("rang_${t.id}", at).apply()
            }
        }
    }

    /**
     * Заменяет ли будильник в «Часах» запасной сигнал. «Часы» знают только ЧЧ:ММ в поясе телефона, поэтому
     * нет, если пояс при установке или сейчас не совпадает с поясом прибытия: тогда держим точный сигнал.
     */
    private fun coveredByClock(ctx: Context, t: Trip, at: Long): Boolean {
        val arrive = t.arrive?.offset?.totalSeconds ?: return false
        val p = prefs(ctx)
        return p.getLong("set_${t.id}", 0) == at && p.getInt("offset_${t.id}", Int.MIN_VALUE) == arrive &&
            phoneOffset(at) == arrive
    }

    private fun phoneOffset(at: Long) = ZoneId.systemDefault().rules.getOffset(Instant.ofEpochMilli(at)).totalSeconds

    private fun openApp(ctx: Context) = PendingIntent.getActivity(
        ctx, "/#/redhead".hashCode(), Notifier.openRouteIntent(ctx, "/#/redhead"),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    private fun show(ctx: Context, t: Trip, now: Long) {
        if (!Notifier.canPost(ctx)) return
        val arr = t.arriveMs
        val before = now < t.departMs
        val target = if (before) t.departMs else arr ?: t.departMs
        val from = if (before) t.departMs - BEFORE_MS else t.departMs
        val progress = if (target > from) ((now - from) * 1000 / (target - from)).toInt().coerceIn(0, 1000) else 1000
        val text = listOfNotNull(
            t.name,
            t.carriage.takeIf { it.isNotEmpty() }?.let { "вагон $it" },
            t.seat.takeIf { it.isNotEmpty() }?.let { "место $it" },
            if (before) "отправление ${t.depart.format(HHMM)}" else t.arrive?.let { "прибытие ${it.format(HHMM)}" },
        ).joinToString(" · ")
        val builder = NotificationCompat.Builder(ctx, CH_LIVE)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle(t.title)
            .setContentText(text)
            .setSubText(if (before) "до отправления" else "до прибытия")
            .setWhen(target)
            .setShowWhen(true)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setProgress(1000, progress, false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setTimeoutAfter((arr ?: t.departMs) - now)
            .setContentIntent(openApp(ctx))
        addTicketAction(ctx, builder, t.id)
        builder.addAction(R.drawable.ic_notification_icon, "+10 мин", broadcast(ctx, TripReceiver.DELAY, t.id))
        t.alarmAt?.let { at ->
            val clock = Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault()).format(HHMM)
            val set = PendingIntent.getActivity(
                ctx, t.id,
                Intent(ctx, AlarmSetActivity::class.java).setData(Uri.parse("redline://trip-alarm/${t.id}"))
                    .putExtra(TripReceiver.EXTRA_ID, t.id)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(R.drawable.ic_notification_icon, "Будильник $clock", set)
        }
        try {
            NotificationManagerCompat.from(ctx).notify(liveTag(t.id), 0, builder.build())
        } catch (_: SecurityException) {
        }
    }

    private fun ring(ctx: Context, t: Trip): Boolean {
        if (!Notifier.canPost(ctx)) return false
        val arrive = t.arrive ?: return false
        val builder = NotificationCompat.Builder(ctx, CH_ALARM)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle("Скоро прибытие: ${t.to}")
            .setContentText("${t.name}, прибытие в ${arrive.format(HHMM)}")
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openApp(ctx))
            .setAutoCancel(true)
            .setTimeoutAfter(20 * 60_000L)
        addTicketAction(ctx, builder, t.id)
        val n = builder.build()
        n.flags = n.flags or Notification.FLAG_INSISTENT
        return try {
            NotificationManagerCompat.from(ctx).notify(ringTag(t.id), 0, n)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    // ---------- будильник в «Часах» ----------

    /**
     * Поставить или переставить системные будильники. Вызывать только из активности на экране:
     * из фона Android не даёт открыть «Часы». [force] — поездка, по которой нажали кнопку «Будильник».
     */
    fun syncAlarms(activity: Activity, force: Int? = null) {
        val p = prefs(activity)
        val trips = list(activity).associateBy { it.id }
        val now = System.currentTimeMillis()
        val ids = trips.keys + p.all.keys.filter { it.startsWith("set_") }.mapNotNull { it.removePrefix("set_").toIntOrNull() }
        for (id in ids) {
            val at = trips[id]?.alarmAt
            val old = p.getLong("set_$id", 0)
            if (old != 0L && old == at) {
                if (id == force) toast(activity, "Будильник на это время уже стоит")
                continue
            }
            if (old != 0L) {
                // старое время больше не нужно (задержка или поездку удалили)
                val label = p.getString("label_$id", null)
                if (old > now && label != null) {
                    launch(activity, Intent(AlarmClock.ACTION_DISMISS_ALARM)
                        .putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_LABEL)
                        .putExtra(AlarmClock.EXTRA_MESSAGE, label))
                }
                p.edit().remove("set_$id").remove("label_$id").remove("offset_$id").apply()
            }
            val t = trips[id]
            if (t == null || at == null) continue
            // «Часы» знают только час и минуту — дальше суток будильник прозвенел бы раньше времени
            if (at <= now + 60_000 || at > now + DAY_MS) {
                if (id == force) toast(activity, if (at > now) "Будильник можно поставить за сутки" else "Это время уже прошло")
                continue
            }
            val c = Calendar.getInstance().apply { timeInMillis = at }
            val label = "${t.name}: скоро ${t.to}, прибытие в ${t.arrive!!.format(HHMM)}"
            val ok = launch(activity, Intent(AlarmClock.ACTION_SET_ALARM)
                .putExtra(AlarmClock.EXTRA_HOUR, c.get(Calendar.HOUR_OF_DAY))
                .putExtra(AlarmClock.EXTRA_MINUTES, c.get(Calendar.MINUTE))
                .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                .putExtra(AlarmClock.EXTRA_SKIP_UI, true))
            if (ok) p.edit().putLong("set_$id", at).putString("label_$id", label).putInt("offset_$id", phoneOffset(at)).apply()
            else if (id == force) toast(activity, "Не удалось открыть «Часы»")
        }
        refresh(activity)
    }

    private fun launch(activity: Activity, intent: Intent): Boolean =
        runCatching { activity.startActivity(intent) }.isSuccess

    private fun toast(ctx: Context, text: String) = Toast.makeText(ctx.applicationContext, text, Toast.LENGTH_LONG).show()

    // ---------- задержка и отправка на сервер ----------

    @Synchronized
    fun delay(ctx: Context, id: Int, minutes: Int) {
        if (list(ctx).none { it.id == id }) return
        val pending = array(ctx, "pending").put(JSONObject().put("id", id).put("minutes", minutes))
        prefs(ctx).edit().putString("pending", pending.toString()).apply()
        refresh(ctx)
    }

    /** Убрать из очереди первую задержку (отправлена или отправлять больше нельзя). */
    @Synchronized
    private fun shiftPending(ctx: Context) {
        val pending = array(ctx, "pending")
        pending.remove(0)
        prefs(ctx).edit().putString("pending", pending.toString()).apply()
    }

    /** Отправить накопленные задержки в фоне; [done] — когда закончили. */
    fun flush(ctx: Context, done: () -> Unit = {}) {
        val app = ctx.applicationContext
        io.execute {
            try {
                send(app)
            } catch (_: Exception) {
            } finally {
                done()
            }
        }
    }

    private fun send(ctx: Context) {
        while (true) {
            val next = array(ctx, "pending").optJSONObject(0) ?: return
            val s = Session.get(ctx) ?: return later(ctx)
            val c = URL("${BuildConfig.APP_URL}mari/trip").openConnection() as HttpURLConnection
            try {
                c.requestMethod = "POST"
                c.connectTimeout = 4000
                c.readTimeout = 4000
                c.doOutput = true
                c.setRequestProperty("Authorization", "Bearer ${s.accessToken}")
                c.setRequestProperty("Content-Type", "application/json")
                // не соединились — сервер ничего не получил, повторим позже
                if (runCatching { c.connect() }.isFailure) return later(ctx)
                val code = runCatching {
                    c.outputStream.use {
                        it.write(JSONObject().put("id", next.getInt("id")).put("action", "delay")
                            .put("minutes", next.getInt("minutes")).toString().toByteArray())
                    }
                    c.responseCode
                }.getOrNull()
                when {
                    code != null && code in 200..299 -> {
                        val body = runCatching { JSONObject(c.inputStream.bufferedReader().readText()).getJSONArray("trips") }.getOrNull()
                        shiftPending(ctx)
                        if (body != null) apply(ctx, body.toString())
                    }
                    code == 401 || (code != null && code >= 500) -> return later(ctx)
                    else -> {
                        // ответа нет (мог дойти — повтор удвоил бы задержку) или сервер отказал
                        shiftPending(ctx)
                        refresh(ctx)
                        Notifier.simple(ctx, "Поездка", "Задержка не подтверждена сервером — проверьте в RedHead", null)
                    }
                }
            } finally {
                c.disconnect()
            }
        }
    }

    private fun later(ctx: Context) =
        Notifier.simple(ctx, "Поездка", "Задержка пока не отправлена: нет связи. Отправим, когда откроете RedHead", null)
}

/** Прозрачная активность для кнопки «Билет» в уведомлениях. */
class TicketActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && !Trips.openTicket(this, intent.getIntExtra(TripReceiver.EXTRA_ID, 0))) {
            Toast.makeText(applicationContext, "Нечем открыть билет", Toast.LENGTH_LONG).show()
        }
        finish()
    }
}

/** Тики уведомления, запасной сигнал, «+10 мин» и восстановление после перезагрузки. */
class TripReceiver : BroadcastReceiver() {
    companion object {
        const val TICK = "surf.redline.chat.TRIP_TICK"
        const val RING = "surf.redline.chat.TRIP_RING"
        const val DELAY = "surf.redline.chat.TRIP_DELAY"
        const val EXTRA_ID = "trip_id"
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == DELAY) {
            Trips.delay(context, intent.getIntExtra(EXTRA_ID, 0), 10)
            val result = goAsync()
            Trips.flush(context) { result.finish() }
        } else {
            Trips.refresh(context)
        }
    }
}

/** Прозрачная активность: кнопка «Будильник» в шторке должна открыть «Часы» с переднего плана. */
class AlarmSetActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val id = intent.getIntExtra(TripReceiver.EXTRA_ID, 0)
        if (savedInstanceState == null) Trips.syncAlarms(this, id)
        finish()
    }
}
