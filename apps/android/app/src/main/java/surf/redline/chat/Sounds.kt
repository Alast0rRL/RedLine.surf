package surf.redline.chat

import android.content.Context
import android.content.Intent
import android.media.RingtoneManager
import android.net.Uri
import android.util.Base64
import androidx.core.content.FileProvider
import java.io.File

/**
 * Звуки уведомлений, выбранные в настройках Redline («Колокольчик», «RedLine», свой файл…).
 *
 * Android не даёт поменять звук у уже созданного канала, поэтому при смене звука канал
 * пересоздаётся с новым id (поколение gen); старый удаляется. Встроенные звуки — те же мелодии,
 * что в веб-версии (src/lib/sounds.ts), записанные в res/raw.
 */
object Sounds {
    const val MESSAGE = "message"
    const val MARI = "mari"
    const val CALL = "call"
    private const val PREFS = "sounds"

    /** Встроенные звуки по id из веба. Ссылки на R.raw явные — иначе shrinkResources их выбросит. */
    private fun raw(id: String): Int? = when (id) {
        "drop" -> R.raw.drop
        "redline" -> R.raw.notify_redline
        "quiet" -> R.raw.notify_quiet
        "mari" -> R.raw.mari
        "ring-redline" -> R.raw.ring_redline
        "ring-classic" -> R.raw.ring_classic
        "ring-soft" -> R.raw.ring_soft
        "ring-retro" -> R.raw.ring_retro
        else -> null
    }

    private fun default(kind: String) = when (kind) {
        MARI -> "mari"
        CALL -> "system"
        else -> "drop"
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun id(ctx: Context, kind: String): String = prefs(ctx).getString("$kind.id", null) ?: default(kind)

    /** id канала: поколение 0 — прежние id (у тех, кто ничего не менял, канал не трогаем). */
    fun channel(ctx: Context, kind: String): String {
        val gen = prefs(ctx).getInt("$kind.gen", 0)
        return when (kind) {
            MARI -> if (gen == 0) "mari_v1" else "mari_s$gen"
            CALL -> if (gen == 0) "calls" else "calls_s$gen"
            else -> if (gen == 0) "messages_drop_v2" else "messages_s${gen}_v2"
        }
    }

    /** Звук канала; null — без звука. */
    fun uri(ctx: Context, kind: String): Uri? {
        val id = id(ctx, kind)
        if (id == "none") return null
        if (id == "system") return RingtoneManager.getDefaultUri(
            if (kind == CALL) RingtoneManager.TYPE_RINGTONE else RingtoneManager.TYPE_NOTIFICATION)
        if (id == "custom") {
            val f = customFile(ctx, kind)
            if (f != null) return FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", f).also { grant(ctx, it) }
            return raw(default(kind))?.let { res(ctx, it) }
        }
        return (raw(id) ?: raw(default(kind)))?.let { res(ctx, it) }
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
    }

    private fun res(ctx: Context, id: Int) = Uri.parse("android.resource://${ctx.packageName}/$id")

    private fun dir(ctx: Context) = File(ctx.filesDir, "sounds").apply { mkdirs() }
    private fun customFile(ctx: Context, kind: String): File? =
        prefs(ctx).getString("$kind.file", null)?.let { File(dir(ctx), it) }?.takeIf { it.exists() }

    /** Свой файл звука проигрывает системный процесс уведомлений — даём ему право читать. */
    private fun grant(ctx: Context, uri: Uri) {
        for (pkg in listOf("com.android.systemui", "android")) {
            runCatching { ctx.grantUriPermission(pkg, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        }
    }

    /**
     * Выбрать звук. id: drop | redline | quiet | mari | none | system | ring-* | custom.
     * Для custom — base64 содержимого файла и его имя (для расширения).
     */
    fun set(ctx: Context, kind: String, id: String, base64: String?, name: String?): Boolean {
        if (kind !in listOf(MESSAGE, MARI, CALL)) return false
        val p = prefs(ctx)
        val e = p.edit()
        if (id == "custom") {
            if (base64.isNullOrEmpty()) return false
            val bytes = runCatching { Base64.decode(base64, Base64.DEFAULT) }.getOrNull() ?: return false
            if (bytes.isEmpty() || bytes.size > 5 * 1024 * 1024) return false
            val ext = name?.substringAfterLast('.', "")?.lowercase()?.takeIf { it.matches(Regex("[a-z0-9]{1,5}")) } ?: "mp3"
            // новое имя каждый раз: иначе система может взять из кэша прежний звук
            p.getString("$kind.file", null)?.let { File(dir(ctx), it).delete() }
            val file = "$kind-${System.currentTimeMillis()}.$ext"
            File(dir(ctx), file).writeBytes(bytes)
            e.putString("$kind.file", file)
        } else if (id != "none" && id != "system" && raw(id) == null) {
            return false
        }
        e.putString("$kind.id", id)
        e.putInt("$kind.gen", p.getInt("$kind.gen", 0) + 1)
        e.apply()
        Notifier.createChannels(ctx)
        return true
    }
}
