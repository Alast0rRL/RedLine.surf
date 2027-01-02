package surf.redline.chat

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Напоминания RedHead о воде и еде: одно уведомление, вибрация и звук без остановки, пока владелец не ответит
 * (31.12.2026). Вибрирует служба ReminderService: канал уведомлений и FLAG_INSISTENT на HyperOS этого не умеют.
 * Прекращают вибрацию: запись воды или еды где угодно (служба спрашивает сервер), «Стоп», открытие RedHead
 * из уведомления. Смахнули — перерыв 15 минут, потом напоминание вернётся, если за это время не ответили. Каждые 2 минуты будильник поднимает службу, если её убила прошивка.
 */
object ReminderRepeat {
    private const val TAG = "ReminderRepeat"
    private const val PREFS = "redhead_nag"
    private const val WATCHDOG_MS = 2 * 60 * 1000L
    private const val SNOOZE_MS = 15 * 60 * 1000L
    private const val KEY_SNOOZE = "snooze_until"
    const val CH_ID = "redhead_nag_v1"
    const val NOTIF_ID = 3
    const val ACTION_WATCHDOG = "surf.redline.chat.NAG_WATCHDOG"
    const val ACTION_STOP = "surf.redline.chat.NAG_STOP"
    const val ACTION_SNOOZE = "surf.redline.chat.NAG_SNOOZE"
    const val ACTION_WAKE = "surf.redline.chat.NAG_WAKE"
    const val EXTRA_ALERT = "alert"
    private val SECTIONS = listOf("water", "meal")

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun body(ctx: Context, section: String): String? = prefs(ctx).getString("body_$section", null)

    fun sections(ctx: Context): List<String> = SECTIONS.filter { body(ctx, it) != null }
    fun buzzing(ctx: Context): Boolean = prefs(ctx).getBoolean("buzz", false) && sections(ctx).isNotEmpty()

    fun createChannel(ctx: Context) {
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CH_ID, "RedHead — вода и еда", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Напоминания, которые вибрируют, пока не ответите"
                group = "chat"
                setSound(
                    Sounds.uri(ctx, Sounds.MARI),
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                )
                enableVibration(false) // вибрирует служба: канал повторять не умеет
                setShowBadge(true)
            },
        )
    }

    /** Пришло напоминание: показать и вибрировать, пока не ответят. */
    fun start(ctx: Context, section: String, body: String) {
        // смахнули это же напоминание — повтор с сервера перерыв не прерывает
        if (snoozed(ctx) && section in sections(ctx)) {
            prefs(ctx).edit().putString("body_$section", body).apply()
            return
        }
        alarm(ctx).cancel(broadcast(ctx, ACTION_WAKE))
        prefs(ctx).edit().remove(KEY_SNOOZE).putString("body_$section", body).putBoolean("buzz", true).apply()
        launch(ctx, alert = true)
    }

    private fun alarm(ctx: Context) = ctx.getSystemService(AlarmManager::class.java)

    /** Идёт ли перерыв. Больше 15 минут он длиться не может: часы могли перевести. */
    private fun snoozed(ctx: Context): Boolean =
        prefs(ctx).getLong(KEY_SNOOZE, 0) - System.currentTimeMillis() in 1..SNOOZE_MS

    /** Уведомление смахнули: убрать и вернуть через 15 минут. */
    fun snooze(ctx: Context) {
        if (sections(ctx).isEmpty()) return
        prefs(ctx).edit().putBoolean("buzz", false).putLong(KEY_SNOOZE, System.currentTimeMillis() + SNOOZE_MS).apply()
        finish(ctx)
        schedule(ctx, ACTION_WAKE, SNOOZE_MS)
    }

    /** Перерыв кончился. Вызывать не из главного потока: сначала спрашиваем сервер, не ответили ли уже. */
    fun wake(ctx: Context) {
        prefs(ctx).edit().remove(KEY_SNOOZE).apply()
        val waiting = fetchWaiting(ctx)
        val left = sections(ctx).filter { waiting?.optBoolean(it, true) ?: true }
        val e = prefs(ctx).edit()
        (sections(ctx) - left.toSet()).forEach { e.remove("body_$it") }
        e.putBoolean("buzz", left.isNotEmpty()).apply()
        if (left.isNotEmpty()) launch(ctx, alert = true)
    }

    /** {"water": ждёт ответа, "meal": …}; null — нет связи или входа. */
    fun fetchWaiting(ctx: Context): JSONObject? {
        val token = Session.get(ctx)?.accessToken ?: return null
        return runCatching {
            val c = URL("${BuildConfig.APP_URL}mari/nag").openConnection() as HttpURLConnection
            try {
                c.connectTimeout = 4000
                c.readTimeout = 4000
                c.setRequestProperty("Authorization", "Bearer $token")
                if (c.responseCode == 200) JSONObject(c.inputStream.bufferedReader().readText()) else null
            } finally {
                c.disconnect()
            }
        }.getOrNull()
    }

    private fun launch(ctx: Context, alert: Boolean) {
        schedule(ctx, ACTION_WATCHDOG, WATCHDOG_MS)
        try {
            ContextCompat.startForegroundService(ctx, Intent(ctx, ReminderService::class.java).putExtra(EXTRA_ALERT, alert))
        } catch (e: Exception) {
            // запуск из фона запретили — хотя бы покажем; будильник попробует снова
            Log.w(TAG, "служба вибрации не запустилась", e)
            post(ctx, alert)
        }
    }

    fun onWatchdog(ctx: Context) {
        if (buzzing(ctx)) launch(ctx, alert = false)
    }

    /** Замолчать, но напоминание оставить на виду. */
    fun silence(ctx: Context) {
        if (!buzzing(ctx)) return
        prefs(ctx).edit().putBoolean("buzz", false).apply()
        finish(ctx)
    }

    /** Ответ получен. Второе напоминание, если оно висит, продолжает вибрировать. */
    fun stop(ctx: Context, section: String) {
        if (body(ctx, section) == null) return
        prefs(ctx).edit().remove("body_$section").apply()
        if (buzzing(ctx)) post(ctx, alert = false) else finish(ctx)
    }

    fun stopAll(ctx: Context) {
        prefs(ctx).edit().clear().apply()
        alarm(ctx).cancel(broadcast(ctx, ACTION_WAKE))
        finish(ctx)
    }

    /** Кнопка «Выпил» не дошла до сервера: вернуть напоминание без вибрации. */
    fun failed(ctx: Context, section: String) {
        prefs(ctx).edit().putString("body_$section", "Не записалось: нет связи. Запиши воду ещё раз.").apply()
        post(ctx, alert = false)
    }

    private fun finish(ctx: Context) {
        alarm(ctx).cancel(broadcast(ctx, ACTION_WATCHDOG))
        // уведомление служба оставит или уберёт сама в onDestroy
        if (ReminderService.running) ctx.stopService(Intent(ctx, ReminderService::class.java)) else settle(ctx)
    }

    /** Привести уведомление в соответствие: висит, пока есть неотвеченное и не идёт перерыв. */
    fun settle(ctx: Context) {
        if (sections(ctx).isEmpty() || snoozed(ctx)) NotificationManagerCompat.from(ctx).cancel(NOTIF_ID) else post(ctx, alert = false)
    }

    private fun post(ctx: Context, alert: Boolean) {
        if (!Notifier.canPost(ctx)) return
        try {
            NotificationManagerCompat.from(ctx).notify(NOTIF_ID, notification(ctx, alert))
        } catch (_: SecurityException) {
        }
    }

    fun notification(ctx: Context, alert: Boolean): Notification {
        val active = sections(ctx)
        val text = active.mapNotNull { body(ctx, it) }.joinToString("\n").ifEmpty { "RedHead" }
        val meal = "meal" in active
        val route = if (meal) "/#/redhead/food" else "/#/redhead/water"
        val open = PendingIntent.getActivity(
            ctx, route.hashCode(), Notifier.openRouteIntent(ctx, route),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val b = NotificationCompat.Builder(ctx, CH_ID)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle("RedHead")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setDeleteIntent(broadcast(ctx, ACTION_SNOOZE))
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(!alert)
        if (buzzing(ctx)) b.addAction(R.drawable.ic_notification_icon, "Стоп", broadcast(ctx, ACTION_STOP))
        if ("water" in active) {
            b.addAction(R.drawable.ic_notification_icon, "Выпил 250 мл", PendingIntent.getBroadcast(
                ctx, RedHeadOwner.ACTION_WATER.hashCode(),
                Intent(ctx, RedHeadWaterReceiver::class.java).setAction(RedHeadOwner.ACTION_WATER),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            ))
        }
        if (meal) b.addAction(R.drawable.ic_notification_icon, "Внести еду", open)
        return b.build()
    }

    private fun schedule(ctx: Context, action: String, delay: Long) {
        val am = alarm(ctx)
        val at = SystemClock.elapsedRealtime() + delay
        val pending = broadcast(ctx, action)
        if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
            am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pending)
        } else {
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pending)
        }
    }

    private fun broadcast(ctx: Context, action: String): PendingIntent = PendingIntent.getBroadcast(
        ctx, action.hashCode(), Intent(ctx, ReminderRepeatReceiver::class.java).setAction(action),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
}

class ReminderRepeatReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ReminderRepeat.ACTION_STOP -> ReminderRepeat.silence(context)
            ReminderRepeat.ACTION_SNOOZE -> ReminderRepeat.snooze(context)
            ReminderRepeat.ACTION_WATCHDOG -> ReminderRepeat.onWatchdog(context)
            ReminderRepeat.ACTION_WAKE -> {
                val result = goAsync()
                Thread {
                    try {
                        ReminderRepeat.wake(context.applicationContext)
                    } finally {
                        result.finish()
                    }
                }.start()
            }
        }
    }
}

/** Держит вибрацию, пока напоминание не отвечено, и раз в 15 секунд сверяется с сервером. */
class ReminderService : Service() {
    companion object {
        private const val TAG = "ReminderService"
        private const val TICK_MS = 15_000L
        /** Столько вибрируем без связи с сервером: дальше узнать об ответе не от кого, бережём батарею. */
        private const val OFFLINE_LIMIT_MS = 2 * 60 * 60 * 1000L
        private val PATTERN = longArrayOf(0, 1500, 250)
        /** Звук повторяем с паузой: сплошной мешал бы дослушать и ответить. */
        private const val SOUND_MS = 5_000L

        @Volatile
        var running = false
            private set
    }

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private var lastAnswer = 0L
    private var wake: PowerManager.WakeLock? = null
    private var player: MediaPlayer? = null
    private val sound = object : Runnable {
        override fun run() {
            if (!ReminderRepeat.buzzing(this@ReminderService)) return
            play()
            main.postDelayed(this, SOUND_MS)
        }
    }
    private val tick = object : Runnable {
        override fun run() {
            if (!ReminderRepeat.buzzing(this@ReminderService)) return stopSelf()
            if (SystemClock.elapsedRealtime() - lastAnswer > OFFLINE_LIMIT_MS) return ReminderRepeat.silence(this@ReminderService)
            wake?.acquire(4 * TICK_MS)
            buzz()
            io.execute(::ask)
            main.postDelayed(this, TICK_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        lastAnswer = SystemClock.elapsedRealtime()
        wake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "redline:reminder").apply { setReferenceCounted(false) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val alert = intent?.getBooleanExtra(ReminderRepeat.EXTRA_ALERT, false) == true
        try {
            ServiceCompat.startForeground(
                this, ReminderRepeat.NOTIF_ID, ReminderRepeat.notification(this, alert),
                if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
            )
        } catch (e: Exception) {
            Log.w(TAG, "startForeground не удался", e)
            stopSelf()
            return START_NOT_STICKY
        }
        main.removeCallbacks(tick)
        if (!ReminderRepeat.buzzing(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (alert) lastAnswer = SystemClock.elapsedRealtime()
        wake?.acquire(4 * TICK_MS)
        buzz()
        main.postDelayed(tick, TICK_MS)
        // первый раз звучит само уведомление; в режиме вибрации оно молчит, поэтому начинаем сами сразу
        val heard = alert && getSystemService(AudioManager::class.java).ringerMode == AudioManager.RINGER_MODE_NORMAL
        main.removeCallbacks(sound)
        main.postDelayed(sound, if (heard) SOUND_MS else 0)
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        main.removeCallbacks(tick)
        main.removeCallbacks(sound)
        io.shutdownNow()
        vibrator().cancel()
        player?.release()
        player = null
        wake?.let { if (it.isHeld) it.release() }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        ReminderRepeat.settle(this)
        super.onDestroy()
    }

    private fun vibrator(): Vibrator = if (Build.VERSION.SDK_INT >= 31) {
        getSystemService(VibratorManager::class.java).defaultVibrator
    } else {
        @Suppress("DEPRECATION")
        getSystemService(Vibrator::class.java)
    }

    private fun buzz() {
        // во время звонка не мешаем: следующая проверка через 15 секунд
        if (getSystemService(AudioManager::class.java).mode != AudioManager.MODE_NORMAL) {
            vibrator().cancel()
            return
        }
        // как будильник: только такую вибрацию система не глушит в фоне и в беззвучном режиме
        vibrator().vibrate(
            VibrationEffect.createWaveform(PATTERN, 0),
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build(),
        )
    }

    /**
     * Звук уведомлений RedHead, выбранный в настройках. В режиме вибрации владелец тоже ждёт звук (02.01.2027):
     * громкость уведомлений там нулевая, поэтому играем на громкости будильника. В беззвучном режиме и в звонке молчим.
     */
    private fun play() {
        val audio = getSystemService(AudioManager::class.java)
        if (audio.mode != AudioManager.MODE_NORMAL || audio.ringerMode == AudioManager.RINGER_MODE_SILENT) return
        if (runCatching { player?.isPlaying }.getOrNull() == true) return // свой звук длиннее паузы — дослушиваем
        val uri = Sounds.uri(this, Sounds.MARI) ?: return
        player?.release()
        player = null
        val usage = if (audio.ringerMode == AudioManager.RINGER_MODE_VIBRATE) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_NOTIFICATION
        val p = MediaPlayer()
        try {
            p.setAudioAttributes(AudioAttributes.Builder()
                .setUsage(usage)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            p.setDataSource(this, uri)
            p.prepare()
            p.start()
            player = p
        } catch (e: Exception) {
            Log.w(TAG, "звук не проигрался", e)
            p.release()
        }
    }

    /** Ответил ли владелец в другом месте. Нет связи — вибрируем дальше. */
    private fun ask() {
        if (Session.get(this) == null) {
            main.post { ReminderRepeat.stopAll(this) }
            return
        }
        val waiting = ReminderRepeat.fetchWaiting(this) ?: return
        main.post {
            if (!running) return@post
            lastAnswer = SystemClock.elapsedRealtime()
            for (s in ReminderRepeat.sections(this)) if (!waiting.optBoolean(s, true)) ReminderRepeat.stop(this, s)
        }
    }
}
