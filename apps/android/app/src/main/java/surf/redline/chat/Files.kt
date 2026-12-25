package surf.redline.chat

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import androidx.core.content.FileProvider
import java.io.File

object Files {
    /** Открыть файл системным просмотрщиком; false — нечем открыть. */
    fun open(ctx: Context, base64: String, name: String, mime: String): Boolean {
        val bytes = Base64.decode(base64.substringAfter("base64,"), Base64.DEFAULT)
        val safe = name.replace(Regex("""[\\/:*?"<>|]"""), "_").ifBlank { "file" }
        val dir = File(ctx.cacheDir, "tickets").apply { mkdirs() }
        val file = File(dir, safe).apply { writeBytes(bytes) }
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", file)
        ctx.startActivity(
            Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        return true
    }

    /** Кладёт файл в общую папку «Загрузки» (картинки — в «Изображения/Redline»). */
    fun saveToDownloads(ctx: Context, base64: String, name: String, mime: String): Boolean {
        val bytes = Base64.decode(base64.substringAfter("base64,"), Base64.DEFAULT)
        val safe = name.replace(Regex("""[\\/:*?"<>|]"""), "_").ifBlank { "file" }
        val image = mime.startsWith("image/")
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, safe)
                put(MediaStore.MediaColumns.MIME_TYPE, mime.ifBlank { "application/octet-stream" })
                put(MediaStore.MediaColumns.RELATIVE_PATH,
                    if (image) Environment.DIRECTORY_PICTURES + "/Redline" else Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val collection = if (image) MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            else MediaStore.Downloads.EXTERNAL_CONTENT_URI
            val uri = ctx.contentResolver.insert(collection, values) ?: return false
            ctx.contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: return false
            values.clear()
            values.put(MediaStore.MediaColumns.IS_PENDING, 0)
            ctx.contentResolver.update(uri, values, null, null)
            return true
        }
        @Suppress("DEPRECATION")
        val dir = Environment.getExternalStoragePublicDirectory(
            if (image) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS)
        dir.mkdirs()
        File(dir, safe).writeBytes(bytes)
        return true
    }
}
