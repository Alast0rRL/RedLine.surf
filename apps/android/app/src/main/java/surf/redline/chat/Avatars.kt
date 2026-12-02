package surf.redline.chat

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Shader
import android.graphics.Typeface
import android.net.Uri
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** Круглые аватарки для уведомлений: настоящая (с сервера, с кэшем) или буквы на цветном круге. */
object Avatars {
    private const val SIZE = 192
    private const val TTL_MS = 24L * 60 * 60 * 1000
    private val palette = intArrayOf(
        0xFFE0242B.toInt(), 0xFFF2994A.toInt(), 0xFF27AE60.toInt(), 0xFF2D9CDB.toInt(),
        0xFF9B51E0.toInt(), 0xFFEB5757.toInt(), 0xFF219653.toInt(), 0xFF56CCF2.toInt(),
    )

    /** Только кэш и буквы — без сети; можно звать с главного потока. */
    fun cached(ctx: Context, userId: String, name: String): Bitmap {
        val f = file(ctx, userId)
        if (f.exists()) BitmapFactory.decodeFile(f.path)?.let { return it }
        return initials(userId, name)
    }

    /** С сетью (если кэш устарел): только из фонового потока. */
    fun load(ctx: Context, userId: String, name: String): Bitmap {
        val f = file(ctx, userId)
        val fresh = f.exists() && System.currentTimeMillis() - f.lastModified() < TTL_MS
        if (!fresh) runCatching { download(ctx, userId, f) }
        if (f.exists()) BitmapFactory.decodeFile(f.path)?.let { return it }
        return initials(userId, name)
    }

    private fun file(ctx: Context, userId: String): File {
        val dir = File(ctx.cacheDir, "avatars").apply { mkdirs() }
        val hash = MessageDigest.getInstance("SHA-1").digest(userId.toByteArray())
            .joinToString("") { "%02x".format(it) }
        return File(dir, "$hash.png")
    }

    private fun download(ctx: Context, userId: String, target: File) {
        val s = Session.get(ctx) ?: return
        val profile = get("${s.baseUrl}/_matrix/client/v3/profile/${Uri.encode(userId)}/avatar_url", s.accessToken)
            ?: return
        val mxc = JSONObject(String(profile)).optString("avatar_url")
        if (!mxc.startsWith("mxc://")) {
            target.delete()
            return
        }
        val (server, media) = mxc.removePrefix("mxc://").split('/', limit = 2).let { it[0] to it.getOrElse(1) { "" } }
        val bytes = get(
            "${s.baseUrl}/_matrix/client/v1/media/thumbnail/${Uri.encode(server)}/${Uri.encode(media)}" +
                "?width=$SIZE&height=$SIZE&method=crop",
            s.accessToken,
        ) ?: return
        val src = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return
        val round = circle(src)
        target.outputStream().use { round.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun get(url: String, token: String): ByteArray? {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 4000
        c.readTimeout = 4000
        c.setRequestProperty("Authorization", "Bearer $token")
        return try {
            if (c.responseCode in 200..299) c.inputStream.use { it.readBytes() } else null
        } finally {
            c.disconnect()
        }
    }

    private fun circle(src: Bitmap): Bitmap {
        val out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val scaled = Bitmap.createScaledBitmap(src, SIZE, SIZE, true)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = BitmapShader(scaled, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        }
        Canvas(out).drawCircle(SIZE / 2f, SIZE / 2f, SIZE / 2f, paint)
        return out
    }

    fun initials(key: String, name: String): Bitmap {
        val out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        val bg = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = palette[Math.floorMod(key.hashCode(), palette.size)] }
        c.drawCircle(SIZE / 2f, SIZE / 2f, SIZE / 2f, bg)
        val letters = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
            .take(2).joinToString("") { it.substring(0, it.offsetByCodePoints(0, 1)).uppercase() }
            .ifEmpty { "?" }
        val text = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textSize = SIZE * 0.4f
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            textAlign = Paint.Align.CENTER
        }
        val bounds = Rect()
        text.getTextBounds(letters, 0, letters.length, bounds)
        c.drawText(letters, SIZE / 2f, SIZE / 2f - bounds.exactCenterY(), text)
        return out
    }
}
