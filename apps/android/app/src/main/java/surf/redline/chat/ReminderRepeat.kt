package surf.redline.chat

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.os.Build
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/**
 * Свои повторы напоминаний Мари (вода/еда): многие прошивки игнорируют FLAG_INSISTENT,
 * поэтому раз в 2 минуты заново публикуем уведомление, пока оно не закрыто (максимум 15 раз).
 */
object ReminderRepeat {
    const val INTERVAL_MS = 2 * 60 * 1000L
    const val MAX = 15
    private const val PREFS = "mari_repeat"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun start(ctx: Context, section: String, body: String) {
        prefs(ctx).edit().putString("body_$section", body).putInt("count_$section", 0).apply()
        schedule(ctx, section)
    }

    fun schedule(ctx: Context, section: String) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        val triggerAt = SystemClock.elapsedRealtime() + INTERVAL_MS
        val pending = pi(ctx, section)
        if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
            am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pending)
        } else {
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pending)
        }
    }

    fun stop(ctx: Context, section: String) {
        ctx.getSystemService(AlarmManager::class.java).cancel(pi(ctx, section))
        prefs(ctx).edit().remove("body_$section").remove("count_$section").apply()
    }

    private fun pi(ctx: Context, section: String): PendingIntent = PendingIntent.getBroadcast(
        ctx,
        section.hashCode(),
        Intent(ctx, ReminderRepeatReceiver::class.java)
            .setAction("surf.redline.chat.MARI_REPEAT")
            .putExtra("section", section),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    fun fire(ctx: Context, section: String) {
        if (!Notifier.isMariActive(ctx, section)) {
            stop(ctx, section)
            return
        }
        val p = prefs(ctx)
        val count = p.getInt("count_$section", 0) + 1
        val body = p.getString("body_$section", null)
        if (count > MAX || body == null) {
            stop(ctx, section)
            return
        }
        p.edit().putInt("count_$section", count).apply()
        Notifier.cancelMari(ctx, section)
        Notifier.postMari(ctx, body, section)
        buzz(ctx, section)
        schedule(ctx, section)
    }

    private fun buzz(ctx: Context, section: String) {
        val pattern = if (section == "water") {
            longArrayOf(0, 120, 90, 120, 90, 120, 90, 600)
        } else {
            longArrayOf(0, 400, 200, 400, 200, 400)
        }
        try {
            val vibrator = if (Build.VERSION.SDK_INT >= 31) {
                ctx.getSystemService(VibratorManager::class.java).defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                ctx.getSystemService(Vibrator::class.java)
            }
            vibrator.vibrate(
                VibrationEffect.createWaveform(pattern, -1),
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build(),
            )
        } catch (_: Exception) {
        }
    }
}

class ReminderRepeatReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val section = intent.getStringExtra("section") ?: return
        ReminderRepeat.fire(context, section)
    }
}
