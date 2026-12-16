package surf.redline.chat

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock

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
        am.setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP,
            SystemClock.elapsedRealtime() + INTERVAL_MS,
            pi(ctx, section),
        )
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
        Notifier.postMari(ctx, body, section)
        schedule(ctx, section)
    }
}

class ReminderRepeatReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val section = intent.getStringExtra("section") ?: return
        ReminderRepeat.fire(context, section)
    }
}
