package surf.redline.chat

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Size
import android.webkit.WebResourceResponse
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

/**
 * Встроенная галерея, как в Telegram: веб-часть сама рисует сетку последних фото и видео,
 * без системного окна выбора. Список — через мост (Gallery.list), картинки и файлы страница
 * берёт по адресу https://<наш домен>/__rl_gallery/<thumb|file>/<image|video>/<id> —
 * его отдаёт оболочка из памяти телефона (shouldInterceptRequest), в сеть он не уходит.
 */
object Gallery {
    const val PREFIX = "/__rl_gallery/"

    /** Разрешения на чтение фото/видео для текущей версии Android. */
    fun permissions(): Array<String> = when {
        Build.VERSION.SDK_INT >= 34 -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
        )
        Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    private fun has(ctx: Context, p: String) = ContextCompat.checkSelfPermission(ctx, p) == PackageManager.PERMISSION_GRANTED

    /** granted — все фото; partial — только выбранные человеком (Android 14+); denied — нет доступа. */
    fun state(ctx: Context): String = when {
        Build.VERSION.SDK_INT >= 33 && has(ctx, Manifest.permission.READ_MEDIA_IMAGES) -> "granted"
        Build.VERSION.SDK_INT < 33 && has(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) -> "granted"
        Build.VERSION.SDK_INT >= 34 && has(ctx, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) -> "partial"
        else -> "denied"
    }

    /** Последние фото и видео, новые сверху. */
    fun list(ctx: Context, offset: Int, limit: Int): String {
        val out = JSONArray()
        if (state(ctx) == "denied") return out.toString()
        val collection = MediaStore.Files.getContentUri("external")
        val projection = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.Files.FileColumns.MIME_TYPE,
            MediaStore.Files.FileColumns.DISPLAY_NAME,
            MediaStore.Files.FileColumns.SIZE,
            MediaStore.Files.FileColumns.DATE_ADDED,
            MediaStore.Video.VideoColumns.DURATION,
        )
        val selection = "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (" +
            "${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE},${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO})"
        val order = "${MediaStore.Files.FileColumns.DATE_ADDED} DESC"
        val cursor = if (Build.VERSION.SDK_INT >= 30) {
            val args = android.os.Bundle().apply {
                putString(android.content.ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
                putString(android.content.ContentResolver.QUERY_ARG_SQL_SORT_ORDER, order)
                putInt(android.content.ContentResolver.QUERY_ARG_LIMIT, limit.coerceIn(1, 200))
                putInt(android.content.ContentResolver.QUERY_ARG_OFFSET, offset.coerceAtLeast(0))
            }
            ctx.contentResolver.query(collection, projection, args, null)
        } else {
            ctx.contentResolver.query(collection, projection, selection, null, "$order LIMIT ${limit.coerceIn(1, 200)} OFFSET ${offset.coerceAtLeast(0)}")
        }
        cursor?.use { c ->
            val iId = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
            val iType = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
            val iMime = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MIME_TYPE)
            val iName = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DISPLAY_NAME)
            val iSize = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.SIZE)
            val iDur = c.getColumnIndex(MediaStore.Video.VideoColumns.DURATION)
            while (c.moveToNext()) {
                val video = c.getInt(iType) == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO
                out.put(JSONObject()
                    .put("id", c.getLong(iId))
                    .put("kind", if (video) "video" else "image")
                    .put("mime", c.getString(iMime) ?: if (video) "video/mp4" else "image/jpeg")
                    .put("name", c.getString(iName) ?: "file")
                    .put("size", c.getLong(iSize))
                    .put("duration", if (video && iDur >= 0) c.getLong(iDur) else 0))
            }
        }
        return out.toString()
    }

    private fun uriOf(kind: String, id: Long): Uri = ContentUris.withAppendedId(
        if (kind == "video") MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)

    /** Ответ на запрос страницы к /__rl_gallery/…; null — адрес не наш. */
    fun respond(ctx: Context, path: String): WebResourceResponse? {
        if (!path.startsWith(PREFIX)) return null
        val parts = path.removePrefix(PREFIX).split('/')
        if (parts.size != 3 || state(ctx) == "denied") return notFound()
        val (what, kind, idStr) = parts
        val id = idStr.toLongOrNull() ?: return notFound()
        if (kind != "image" && kind != "video") return notFound()
        val uri = uriOf(kind, id)
        return runCatching {
            if (what == "thumb") {
                val bmp = if (Build.VERSION.SDK_INT >= 29) {
                    ctx.contentResolver.loadThumbnail(uri, Size(320, 320), null)
                } else {
                    @Suppress("DEPRECATION")
                    if (kind == "video") MediaStore.Video.Thumbnails.getThumbnail(ctx.contentResolver, id, MediaStore.Video.Thumbnails.MINI_KIND, null)
                    else MediaStore.Images.Thumbnails.getThumbnail(ctx.contentResolver, id, MediaStore.Images.Thumbnails.MINI_KIND, null)
                }
                val buf = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, 82, buf)
                ok("image/jpeg", ByteArrayInputStream(buf.toByteArray()))
            } else {
                val mime = ctx.contentResolver.getType(uri) ?: if (kind == "video") "video/mp4" else "image/jpeg"
                val stream = ctx.contentResolver.openInputStream(uri) ?: return notFound()
                ok(mime, stream)
            }
        }.getOrElse { notFound() }
    }

    private fun ok(mime: String, data: java.io.InputStream) = WebResourceResponse(mime, null, 200, "OK",
        mapOf("Cache-Control" to "private, max-age=3600"), data)

    private fun notFound() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
}
