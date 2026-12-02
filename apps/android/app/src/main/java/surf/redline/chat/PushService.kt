package surf.redline.chat

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/** Push от нашего шлюза через FCM: только data, уведомление рисуем сами. */
class PushService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        Notifier.handle(this, Incoming.from { data[it] }, network = true)
    }

    override fun onNewToken(token: String) {
        Push.saveToken(this, token)
        Web.send("push-token", "token" to token)
    }
}

object Push {
    private const val PREFS = "push"

    fun available(ctx: Context): Boolean =
        BuildConfig.HAS_FIREBASE && FirebaseApp.getApps(ctx).isNotEmpty()

    fun token(ctx: Context): String? = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("token", null)

    fun saveToken(ctx: Context, token: String) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("token", token).apply()
    }

    /** Запросить токен у FCM; когда придёт — веб-часть получит событие push-token. */
    fun refresh(ctx: Context) {
        if (!available(ctx)) return
        val app = ctx.applicationContext
        runCatching {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { t ->
                if (t != null && t != token(app)) saveToken(app, t)
                if (t != null) Web.send("push-token", "token" to t)
            }
        }
    }
}
