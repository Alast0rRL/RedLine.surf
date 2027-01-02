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
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorManager
import android.hardware.TriggerEvent
import android.hardware.TriggerEventListener
import android.media.AudioManager
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.app.KeyguardManager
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
 * Утреннее сообщение RedHead на весь экран, когда владелец проснулся (01.01.2027). Сон от часов приходит, только когда открыт
 * Mi Fitness, поэтому смотрим на телефон: экран погас, долго никто не разблокировал — и вот разблокировали.
 * Признаки собирает телефон, решает сервер (GET /mari/wake, правила в redline/wake.py): простой от 4 часов достаточен сам,
 * от 2 часов нужен ещё один признак. Нет связи — показываем только после 4 часов. Уснул снова — покажем снова.
 *
 * Перед экраном на секунду открываем Mi Fitness: в фоне он данные в облако не отдаёт, а открытый отдаёт за полминуты,
 * даже если его сразу закрыть другим окном. Закрыть чужое приложение Android не даёт.
 *
 * Пока экран погашен, процесс держит WakeService: иначе система его заморозит и разблокировку мы не увидим.
 * При разблокировке служба уходит, поэтому её уведомления почти не видно. Службу убили — будильник вернёт в течение 20 минут.
 */
object WakeWatch {
    private const val TAG = "WakeWatch"
    private const val PREFS = "redhead_wake"
    private const val KEY_SINCE = "since"     // elapsedRealtime, когда погас экран
    private const val KEY_ALARM = "alarm_at"  // ближайший будильник на тот момент, обычное время
    private const val KEY_CHARGED = "charged"
    private const val KEY_MOVES = "moves"     // когда телефон куда-то несли, elapsedRealtime через запятую
    private const val POLL_MS = 20 * 60 * 1000L
    private const val MIN_IDLE_MS = 2 * 60 * 60 * 1000L
    private const val OFFLINE_IDLE_MS = 4 * 60 * 60 * 1000L
    private const val EDGE_MS = 15 * 60 * 1000L
    private const val FITNESS = "com.xiaomi.wearable"
    private const val FITNESS_MS = 1500L      // столько Mi Fitness на виду, пока его не закроет утренний экран
    const val CH_ID = "redhead_wake_v1"
    const val CH_SHOW = "redhead_morning_v1"
    const val NOTIF_ID = 4
    const val NOTIF_SHOW = 5
    const val ACTION_POLL = "surf.redline.chat.WAKE_POLL"

    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var screen: BroadcastReceiver? = null
    private var motion: TriggerEventListener? = null

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun idle(ctx: Context): Boolean = !ctx.getSystemService(PowerManager::class.java).isInteractive

    /** Включить у владельца. Вызывается при каждом запуске процесса и после ответа сервера. Повтор безвреден. */
    @Synchronized
    fun sync(context: Context) {
        val ctx = context.applicationContext
        if (!RedHeadOwner.isOwner(ctx)) return
        if (screen == null) {
            createChannels(ctx)
            screen = object : BroadcastReceiver() {
                override fun onReceive(c: Context, intent: Intent) = onScreen(ctx, intent.action)
            }.also {
                ContextCompat.registerReceiver(ctx, it, IntentFilter().apply {
                    addAction(Intent.ACTION_SCREEN_OFF)
                    addAction(Intent.ACTION_SCREEN_ON)
                    addAction(Intent.ACTION_USER_PRESENT)
                    addAction(Intent.ACTION_POWER_CONNECTED)
                }, ContextCompat.RECEIVER_NOT_EXPORTED)
            }
        }
        poll(ctx)
    }

    @Synchronized
    fun stop(context: Context) {
        val ctx = context.applicationContext
        screen?.let { runCatching { ctx.unregisterReceiver(it) } }
        screen = null
        ctx.getSystemService(AlarmManager::class.java).cancel(pollIntent(ctx))
        finish(ctx)
        NotificationManagerCompat.from(ctx).cancel(NOTIF_SHOW)
    }

    /** Экран погашен — служба должна работать; горит и разблокирован — простоя нет. */
    fun poll(ctx: Context) {
        if (!RedHeadOwner.isOwner(ctx)) return
        ctx.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + POLL_MS, pollIntent(ctx))
        if (idle(ctx)) begin(ctx)
        else if (!ctx.getSystemService(KeyguardManager::class.java).isKeyguardLocked && !WakeService.running) finish(ctx)
    }

    private fun onScreen(ctx: Context, action: String?) {
        when (action) {
            Intent.ACTION_SCREEN_OFF -> begin(ctx)
            Intent.ACTION_USER_PRESENT -> unlocked(ctx)
            // без экрана блокировки события разблокировки нет
            Intent.ACTION_SCREEN_ON -> if (!ctx.getSystemService(KeyguardManager::class.java).isKeyguardLocked) unlocked(ctx)
            Intent.ACTION_POWER_CONNECTED -> if (since(ctx) != null) prefs(ctx).edit().putBoolean(KEY_CHARGED, true).apply()
        }
    }

    /** Начало простоя; null — его нет или телефон с тех пор перезагружали. */
    private fun since(ctx: Context): Long? =
        prefs(ctx).getLong(KEY_SINCE, 0).takeIf { it in 1..SystemClock.elapsedRealtime() }

    private fun begin(ctx: Context) {
        // экран загорался сам (уведомление) и снова погас — простой продолжается
        if (since(ctx) == null) {
            prefs(ctx).edit().clear()
                .putLong(KEY_SINCE, SystemClock.elapsedRealtime())
                .putLong(KEY_ALARM, ctx.getSystemService(AlarmManager::class.java).nextAlarmClock?.triggerTime ?: 0)
                .putBoolean(KEY_CHARGED, plugged(ctx))
                .apply()
        }
        watchMotion(ctx)
        if (WakeService.running) return
        runCatching { ContextCompat.startForegroundService(ctx, Intent(ctx, WakeService::class.java)) }
            .onFailure { Log.w(TAG, "служба не запустилась", it) }
    }

    private fun finish(ctx: Context) {
        prefs(ctx).edit().clear().apply()
        motion?.let { l -> sensor(ctx)?.let { ctx.getSystemService(SensorManager::class.java).cancelTriggerSensor(l, it) } }
        motion = null
        ctx.stopService(Intent(ctx, WakeService::class.java))
    }

    private fun unlocked(ctx: Context) {
        val since = since(ctx) ?: return
        val now = SystemClock.elapsedRealtime()
        val idleMs = now - since
        val p = prefs(ctx)
        val wall = System.currentTimeMillis()
        val alarm = p.getLong(KEY_ALARM, 0).let { it > wall - idleMs && it in (wall - 60 * 60 * 1000L)..wall }
        val charged = p.getBoolean(KEY_CHARGED, false) || plugged(ctx)
        // взял телефон и пошёл, или донёс до кровати — не в счёт
        val moves = moves(ctx).filter { it > since + EDGE_MS && it < now - EDGE_MS }
            .fold(listOf<Long>()) { acc, t -> if (acc.isEmpty() || t - acc.last() > EDGE_MS) acc + t else acc }.size
        val test = BuildConfig.WAKE_TEST_MIN
        val least = if (test > 0) test * 60_000L else MIN_IDLE_MS
        if (idleMs < least) return finish(ctx)
        io.execute {
            val show = if (test > 0) true else
                ask(ctx, idleMs / 60_000, moves, charged, alarm) ?: (idleMs >= OFFLINE_IDLE_MS && moves < 2)
            main.post {
                if (show) show(ctx, idleMs / 60_000)
                // показ окна из фона разрешён, пока служба жива
                main.postDelayed({ if (!idle(ctx)) finish(ctx) }, 3000 + FITNESS_MS)
            }
        }
        // ответа ждём уже без этого простоя: повторная разблокировка второй раз не покажет
        p.edit().clear().apply()
    }

    private fun show(ctx: Context, idleMin: Long) {
        if (ctx.getSystemService(AudioManager::class.java).mode != AudioManager.MODE_NORMAL) return // разговор
        MorningActivity.prepare(ctx) // сводка успеет собраться, пока на виду Mi Fitness
        val fitness = openFitness(ctx)
        main.postDelayed({
            MorningActivity.shown = false
            runCatching { ctx.startActivity(MorningActivity.intent(ctx, idleMin, fitness)) }
                .onFailure { Log.w(TAG, "экран не открылся", it) }
            // прошивка запретила окно из фона и промолчала — оставим уведомление
            main.postDelayed({ if (!MorningActivity.shown) notifyMorning(ctx, idleMin) }, 2000)
        }, if (fitness) FITNESS_MS else 0)
    }

    /** false — Mi Fitness не установлен или прошивка не дала его открыть. */
    private fun openFitness(ctx: Context): Boolean = runCatching {
        ctx.startActivity(ctx.packageManager.getLaunchIntentForPackage(FITNESS)!!
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
    }.onFailure { Log.w(TAG, "Mi Fitness не открылся", it) }.isSuccess

    private fun notifyMorning(ctx: Context, idleMin: Long) {
        if (!Notifier.canPost(ctx)) return
        val open = PendingIntent.getActivity(ctx, NOTIF_SHOW, MorningActivity.intent(ctx, idleMin, false),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        try {
            NotificationManagerCompat.from(ctx).notify(NOTIF_SHOW, NotificationCompat.Builder(ctx, CH_SHOW)
                .setSmallIcon(R.drawable.ic_notification_icon)
                .setColor(ContextCompat.getColor(ctx, R.color.accent))
                .setContentTitle("RedHead")
                .setContentText("Доброе утро. Открыть утреннее сообщение")
                .setContentIntent(open)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .build())
        } catch (_: SecurityException) {
        }
    }

    /** Решение сервера; null — нет связи. */
    private fun ask(ctx: Context, idleMin: Long, moves: Int, charged: Boolean, alarm: Boolean): Boolean? =
        fetch(ctx, "wake?idle_min=$idleMin&moves=$moves&charged=${if (charged) 1 else 0}&alarm=${if (alarm) 1 else 0}", 5000)
            ?.optBoolean("show", false)

    fun fetch(ctx: Context, path: String, timeout: Int): JSONObject? {
        val token = Session.get(ctx)?.accessToken ?: return null
        return runCatching {
            val c = URL("${BuildConfig.APP_URL}mari/$path").openConnection() as HttpURLConnection
            try {
                c.connectTimeout = 5000
                c.readTimeout = timeout
                c.setRequestProperty("Authorization", "Bearer $token")
                if (c.responseCode == 200) JSONObject(c.inputStream.bufferedReader().readText()) else null
            } finally {
                c.disconnect()
            }
        }.getOrNull()
    }

    private fun plugged(ctx: Context): Boolean =
        (ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0

    private fun moves(ctx: Context): List<Long> =
        prefs(ctx).getString(KEY_MOVES, "").orEmpty().split(',').mapNotNull { it.toLongOrNull() }

    private fun sensor(ctx: Context): Sensor? =
        ctx.getSystemService(SensorManager::class.java).getDefaultSensor(Sensor.TYPE_SIGNIFICANT_MOTION)

    /** Аппаратный датчик «телефон понесли»: срабатывает один раз и почти не тратит батарею. */
    private fun watchMotion(ctx: Context) {
        if (motion != null) return
        val s = sensor(ctx) ?: return
        val l = object : TriggerEventListener() {
            override fun onTrigger(event: TriggerEvent?) {
                motion = null
                if (since(ctx) == null) return
                prefs(ctx).edit().putString(KEY_MOVES, (moves(ctx) + SystemClock.elapsedRealtime()).takeLast(50).joinToString(",")).apply()
                main.postDelayed({ if (since(ctx) != null) watchMotion(ctx) }, 60_000)
            }
        }
        if (ctx.getSystemService(SensorManager::class.java).requestTriggerSensor(l, s)) motion = l
    }

    private fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_ID, "RedHead — ждёт пробуждения", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Работает, пока экран погашен. Можно выключить: утреннее сообщение всё равно откроется"
            group = "chat"
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CH_SHOW, "RedHead — утреннее сообщение", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Если экран не смог открыться сам"
            group = "chat"
            setSound(null, null)
        })
    }

    fun notification(ctx: Context): Notification = NotificationCompat.Builder(ctx, CH_ID)
        .setSmallIcon(R.drawable.ic_notification_icon)
        .setColor(ContextCompat.getColor(ctx, R.color.accent))
        .setContentTitle("RedHead ждёт, когда ты проснёшься")
        .setPriority(NotificationCompat.PRIORITY_MIN)
        .setVisibility(NotificationCompat.VISIBILITY_SECRET)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
        .setSilent(true)
        .build()

    private fun pollIntent(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
        ctx, ACTION_POLL.hashCode(), Intent(ctx, WakeReceiver::class.java).setAction(ACTION_POLL),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
}

class WakeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == WakeWatch.ACTION_POLL) WakeWatch.poll(context.applicationContext)
    }
}

/** Ничего не делает сама: держит процесс живым, чтобы WakeWatch увидел разблокировку. */
class WakeService : Service() {
    companion object {
        @Volatile
        var running = false
            private set
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            ServiceCompat.startForeground(this, WakeWatch.NOTIF_ID, WakeWatch.notification(this),
                if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
            running = true
        } catch (e: Exception) {
            Log.w("WakeService", "startForeground не удался", e)
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        super.onDestroy()
    }
}
