package surf.redline.chat

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Автообновление нативной оболочки без Google Play.
 *
 * Сервер: chat.redline.surf/download/android/latest.json =
 *   { "versionCode": 7, "versionName": "2.0.5", "apk": "redline-7.apk", "sha256": "…", "notes": "…" }
 * (кладёт scripts/publish-apk.ps1). Приложение раз в несколько часов (и при открытии) смотрит его,
 * в фоне качает APK, сверяет SHA-256 и ставит обновление через PackageInstaller, когда приложение свёрнуто —
 * чтобы не закрыть его посреди переписки.
 *
 * Первый раз Android спросит «Разрешить установку из этого источника» и «Обновить?» — это требование системы.
 * Дальше (Android 12+) Redline сам «установщик» себя, и обновления ставятся без вопросов.
 * Подпись проверяет Android: APK с чужим ключом поверх не встанет.
 */
object Updater {
    private const val TAG = "Updater"
    private const val BASE = "https://chat.redline.surf/download/android/"
    private const val PREFS = "updater"
    private const val CHECK_EVERY_MS = 3 * 60 * 60 * 1000L
    private const val NOTIFY_ID = 0x0D
    const val ACTION_STATUS = "surf.redline.chat.UPDATE_STATUS"

    private val io = Executors.newSingleThreadExecutor()
    @Volatile private var ready: File? = null
    @Volatile private var readyCode = 0
    @Volatile private var installing = false

    private fun dir(ctx: Context) = File(ctx.cacheDir, "updates").apply { mkdirs() }

    /** Приложение открыто: проверить (не чаще раза в 3 ч), скачать, если есть новее. */
    fun check(ctx: Context, force: Boolean = false, installNow: Boolean = false) {
        val app = ctx.applicationContext
        val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        if (!force && ready == null && now - prefs.getLong("checked", 0) < CHECK_EVERY_MS) return
        io.execute {
            try {
                val info = fetchInfo() ?: return@execute
                prefs.edit().putLong("checked", now).apply()
                val code = info.optInt("versionCode")
                if (code <= BuildConfig.VERSION_CODE) {
                    dir(app).listFiles()?.forEach { it.delete() } // старые скачанные версии не нужны
                    return@execute
                }
                if (readyCode == code && ready?.exists() == true) {
                    if (installNow) installIfReady(app, manual = true)
                    return@execute
                }
                val name = info.optString("apk").takeIf { it.matches(Regex("[\\w.\\-]+\\.apk")) } ?: return@execute
                val sha = info.optString("sha256").lowercase()
                if (sha.length != 64) return@execute
                val file = File(dir(app), name)
                if (!file.exists() || sha256(file) != sha) {
                    download(BASE + name, file)
                    if (sha256(file) != sha) {
                        Log.w(TAG, "контрольная сумма не совпала — удаляю")
                        file.delete()
                        return@execute
                    }
                }
                ready = file
                readyCode = code
                Log.i(TAG, "обновление $code скачано")
                if (installNow) installIfReady(app, manual = true)
            } catch (e: Exception) {
                Log.w(TAG, "проверка обновления не удалась: ${e.message}")
            }
        }
    }

    /** Кнопка «Проверить обновления»: проверить сразу и, как только APK готов, поставить. */
    fun checkNow(ctx: Context) = check(ctx, force = true, installNow = true)

    /** Приложение свернули: если обновление скачано — ставим. manual — запрос пользователя, без суточного ограничения. */
    fun installIfReady(ctx: Context, manual: Boolean = false) {
        val file = ready ?: return
        if (installing || readyCode <= BuildConfig.VERSION_CODE) return
        val app = ctx.applicationContext
        if (!app.packageManager.canRequestPackageInstalls()) {
            // без разрешения «Установка неизвестных приложений» система не даст — просим уведомлением, не чаще раза в сутки
            val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val now = System.currentTimeMillis()
            if (!manual && now - prefs.getLong("asked", 0) < 24 * 60 * 60 * 1000L) return
            prefs.edit().putLong("asked", now).apply()
            notify(app, "Обновление Redline готово", "Нажмите и разрешите Redline устанавливать обновления",
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}")))
            return
        }
        installing = true
        io.execute {
            try {
                val pi = app.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(app.packageName)
                    if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                val id = pi.createSession(params)
                pi.openSession(id).use { s ->
                    s.openWrite("redline.apk", 0, file.length()).use { out ->
                        file.inputStream().use { it.copyTo(out) }
                        s.fsync(out)
                    }
                    val status = PendingIntent.getBroadcast(
                        app, id,
                        Intent(app, UpdateReceiver::class.java).setAction(ACTION_STATUS),
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
                    )
                    s.commit(status.intentSender)
                }
            } catch (e: Exception) {
                Log.w(TAG, "установка не удалась: ${e.message}")
                installing = false
            }
        }
    }

    internal fun onStatus(ctx: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                // приложение свёрнуто — окно системы из фона не открыть, показываем уведомление
                notify(ctx, "Обновление Redline готово", "Нажмите, чтобы установить новую версию", confirm)
                installing = false
            }
            PackageInstaller.STATUS_SUCCESS -> Log.i(TAG, "обновлено")
            else -> {
                Log.w(TAG, "установка: статус $status ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
                installing = false
            }
        }
    }

    private fun notify(ctx: Context, title: String, text: String, target: Intent) {
        if (!Notifier.canPost(ctx)) return
        val pi = PendingIntent.getActivity(ctx, NOTIFY_ID, target.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(ctx, Notifier.CH_OTHER)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(pi)
            .setAutoCancel(true)
            .build()
        try {
            NotificationManagerCompat.from(ctx).notify("update", NOTIFY_ID, n)
        } catch (_: SecurityException) {
        }
    }

    /** Убрать уведомление «обновление готово» (приложение уже новое). */
    fun clearNotice(ctx: Context) {
        ctx.getSystemService(NotificationManager::class.java)?.cancel("update", NOTIFY_ID)
    }

    private fun fetchInfo(): JSONObject? {
        val c = URL(BASE + "latest.json?t=" + System.currentTimeMillis()).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000
        c.readTimeout = 15_000
        c.setRequestProperty("Cache-Control", "no-cache")
        return try {
            if (c.responseCode != 200) return null
            val body = c.inputStream.bufferedReader().use { it.readText() }
            // nginx отдаёт index.html на несуществующий путь — это не json
            runCatching { JSONObject(body) }.getOrNull()
        } finally {
            c.disconnect()
        }
    }

    private fun download(url: String, file: File) {
        val tmp = File(file.path + ".part")
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000
        c.readTimeout = 60_000
        try {
            if (c.responseCode != 200) throw IllegalStateException("HTTP ${c.responseCode}")
            c.inputStream.use { input -> tmp.outputStream().use { input.copyTo(it) } }
            if (!tmp.renameTo(file)) throw IllegalStateException("не переименовать")
        } finally {
            c.disconnect()
            tmp.delete()
        }
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }
}

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Updater.ACTION_STATUS) Updater.onStatus(context, intent)
    }
}
