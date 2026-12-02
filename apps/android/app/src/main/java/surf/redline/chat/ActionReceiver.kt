package surf.redline.chat

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.RemoteInput
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/** Кнопки в уведомлениях: ответить, прочитано, отклонить/завершить звонок. */
class ActionReceiver : BroadcastReceiver() {
    companion object {
        const val REPLY = "surf.redline.chat.REPLY"
        const val MARK_READ = "surf.redline.chat.MARK_READ"
        const val DISMISSED = "surf.redline.chat.DISMISSED"
        const val DECLINE_CALL = "surf.redline.chat.DECLINE_CALL"
        const val HANGUP = "surf.redline.chat.HANGUP"
        private val io = Executors.newSingleThreadExecutor()

        fun pending(ctx: Context, action: String, roomId: String, mutable: Boolean = false): PendingIntent {
            val i = Intent(ctx, ActionReceiver::class.java).setAction(action)
                .putExtra(MainActivity.EXTRA_ROOM, roomId)
                .setData(Uri.parse("redline://action/" + Uri.encode(roomId)))
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                (if (mutable) PendingIntent.FLAG_MUTABLE else PendingIntent.FLAG_IMMUTABLE)
            return PendingIntent.getBroadcast(ctx, (action + roomId).hashCode(), i, flags)
        }
    }

    override fun onReceive(ctx: Context, intent: Intent) {
        val roomId = intent.getStringExtra(MainActivity.EXTRA_ROOM) ?: return
        when (intent.action) {
            REPLY -> {
                val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(Notifier.KEY_REPLY)
                    ?.toString()?.trim().orEmpty()
                if (text.isEmpty()) return
                if (Web.alive) {
                    // сообщения шифруются — отправляет веб-часть, у неё ключи
                    Web.send("reply", "roomId" to roomId, "text" to text, dedupe = false)
                    Notifier.appendOwn(ctx, roomId, text, pending = false)
                } else {
                    // приложение выгружено: отправим при следующем открытии, видно «⏳»
                    PendingReplies.add(ctx, roomId, text)
                    Notifier.appendOwn(ctx, roomId, text, pending = true)
                }
            }
            MARK_READ -> {
                Notifier.clearRoom(ctx, roomId)
                if (Web.alive) Web.send("mark-read", "roomId" to roomId)
                else markReadOverHttp(ctx, roomId, goAsync())
            }
            DISMISSED -> Notifier.forget(ctx, roomId)
            DECLINE_CALL -> {
                Notifier.cancelCall(ctx, roomId)
                Web.send("call-decline", "roomId" to roomId)
            }
            HANGUP -> {
                Web.send("call-hangup", "roomId" to roomId)
                CallService.stop(ctx)
            }
        }
    }

    /** Отметка о прочтении не шифруется — её можно послать напрямую в Matrix. */
    private fun markReadOverHttp(ctx: Context, roomId: String, result: PendingResult) {
        val s = Session.get(ctx) ?: return result.finish()
        io.execute {
            try {
                val c = URL("${s.baseUrl}/_matrix/client/v3/rooms/${Uri.encode(roomId)}/read_markers")
                    .openConnection() as HttpURLConnection
                // без event_id сервер не примет read_markers, поэтому берём последнее событие комнаты
                val last = lastEventId(s, roomId)
                if (last != null) {
                    c.requestMethod = "POST"
                    c.connectTimeout = 5000
                    c.readTimeout = 5000
                    c.doOutput = true
                    c.setRequestProperty("Authorization", "Bearer ${s.accessToken}")
                    c.setRequestProperty("Content-Type", "application/json")
                    c.outputStream.use {
                        it.write("""{"m.fully_read":"$last","m.read":"$last"}""".toByteArray())
                    }
                    c.responseCode
                }
                c.disconnect()
            } catch (_: Exception) {
            } finally {
                result.finish()
            }
        }
    }

    private fun lastEventId(s: Session.Data, roomId: String): String? {
        val c = URL("${s.baseUrl}/_matrix/client/v3/rooms/${Uri.encode(roomId)}/messages?dir=b&limit=1")
            .openConnection() as HttpURLConnection
        c.connectTimeout = 5000
        c.readTimeout = 5000
        c.setRequestProperty("Authorization", "Bearer ${s.accessToken}")
        return try {
            if (c.responseCode !in 200..299) null
            else org.json.JSONObject(c.inputStream.bufferedReader().readText())
                .optJSONArray("chunk")?.optJSONObject(0)?.optString("event_id")?.takeIf { it.startsWith("$") }
        } finally {
            c.disconnect()
        }
    }
}

/** Ответы из шторки, которые ждут открытия приложения. */
object PendingReplies {
    private const val PREFS = "pending_replies"

    fun add(ctx: Context, roomId: String, text: String) {
        val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val arr = org.json.JSONArray(p.getString("list", "[]"))
        arr.put(org.json.JSONObject().put("roomId", roomId).put("text", text))
        p.edit().putString("list", arr.toString()).apply()
    }

    /** Отдать всё в веб-часть (после ready) и очистить. */
    fun flush(ctx: Context) {
        val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val arr = org.json.JSONArray(p.getString("list", "[]"))
        if (arr.length() == 0) return
        p.edit().remove("list").apply()
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            Web.send("reply", "roomId" to o.optString("roomId"), "text" to o.optString("text"), dedupe = false)
        }
    }
}
