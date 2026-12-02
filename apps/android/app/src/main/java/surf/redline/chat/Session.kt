package surf.redline.chat

import android.content.Context
import org.json.JSONObject

/**
 * Данные входа, которые веб-часть передаёт натив-части: нужны, чтобы без открытого
 * приложения подгрузить аватарку в уведомление и отметить сообщения прочитанными.
 * Хранятся в приватных настройках приложения (недоступны другим приложениям).
 */
object Session {
    private const val PREFS = "session"

    data class Data(val baseUrl: String, val userId: String, val accessToken: String)

    fun save(ctx: Context, json: JSONObject) {
        val baseUrl = json.optString("baseUrl").trimEnd('/')
        val userId = json.optString("userId")
        val token = json.optString("accessToken")
        if (!baseUrl.startsWith("https://") || userId.isEmpty() || token.isEmpty()) return
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("baseUrl", baseUrl)
            .putString("userId", userId)
            .putString("accessToken", token)
            .apply()
    }

    fun get(ctx: Context): Data? {
        val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val baseUrl = p.getString("baseUrl", null) ?: return null
        val userId = p.getString("userId", null) ?: return null
        val token = p.getString("accessToken", null) ?: return null
        return Data(baseUrl, userId, token)
    }

    fun clear(ctx: Context) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
    }
}
