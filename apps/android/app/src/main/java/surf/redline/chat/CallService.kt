package surf.redline.chat

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Пока идёт звонок, держим приложение «на переднем плане» с плашкой в шторке —
 * система не усыпит WebView и микрофон, когда экран погашен или приложение свёрнуто.
 */
class CallService : Service() {
    companion object {
        private const val EXTRA_PEER = "peer"
        private const val EXTRA_VIDEO = "video"

        fun start(ctx: Context, roomId: String, peer: String, video: Boolean) {
            val i = Intent(ctx, CallService::class.java)
                .putExtra(MainActivity.EXTRA_ROOM, roomId)
                .putExtra(EXTRA_PEER, peer)
                .putExtra(EXTRA_VIDEO, video)
            runCatching { ContextCompat.startForegroundService(ctx, i) }
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, CallService::class.java))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val roomId = intent?.getStringExtra(MainActivity.EXTRA_ROOM) ?: return stopAndForget()
        val peer = intent.getStringExtra(EXTRA_PEER) ?: "Звонок"
        val video = intent.getBooleanExtra(EXTRA_VIDEO, false)
        val n = Notifier.ongoingCall(this, roomId, peer, video)
        try {
            ServiceCompat.startForeground(this, Notifier.ONGOING_CALL_ID, n,
                if (android.os.Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        } catch (_: Exception) {
            // нет разрешения на микрофон или запуск из фона — звонок идёт и без плашки
            return stopAndForget()
        }
        return START_NOT_STICKY
    }

    private fun stopAndForget(): Int {
        stopSelf()
        return START_NOT_STICKY
    }
}
