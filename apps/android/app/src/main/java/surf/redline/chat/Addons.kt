package surf.redline.chat

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.webkit.CookieManager
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import surf.redline.chat.addons.AddonVerifier
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Дополнения владельца. Пакет подписан и несёт только описание (адрес, разрешённые хосты)
 * и значок — скачанный код не выполняется. Список и пакеты сервер отдаёт после Redline ID.
 */
object Addons {
    private const val STORE = "https://home.redline.surf/addons/"
    val KNOWN = setOf("home")
    private const val PUBLIC_KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE8gh9ne5LxUQZ6meguAAWfvhmUwtjTPI0Sr4LFvbECv24RCC3fOsn9C5B/0gEsIe6Ynd4fmWe9fc16entMl2mvg=="
    private val key by lazy { AddonVerifier.publicKey(PUBLIC_KEY) }

    private const val MAX_INDEX = 64 * 1024
    private const val MAX_PACKAGE = 20 * 1024 * 1024

    private data class Avail(
        val id: String,
        val name: String,
        val description: String,
        val version: Int,
        val pkg: String,
        val sha256: String,
    )

    private val executor = Executors.newSingleThreadExecutor()
    @Volatile private var store = "idle"
    @Volatile private var error: String? = null
    @Volatile private var busy: String? = null
    @Volatile private var available: List<Avail> = emptyList()

    private fun dir(ctx: Context) = File(ctx.filesDir, "addons")
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("addons", Context.MODE_PRIVATE)
    private fun changed() = Web.send("addons-changed", dedupe = true)

    fun stateJson(ctx: Context): String {
        val avail = JSONArray()
        available.forEach {
            avail.put(JSONObject().put("id", it.id).put("name", it.name)
                .put("description", it.description).put("version", it.version))
        }
        val installed = JSONArray()
        KNOWN.filter { File(dir(ctx), it).exists() }.forEach { id ->
            val m = verified(ctx, id)
            installed.put(JSONObject().put("id", id).put("name", m?.name ?: id)
                .put("version", m?.version ?: 0).put("valid", m != null))
        }
        return JSONObject()
            .put("store", store)
            .put("error", error ?: JSONObject.NULL)
            .put("busy", busy ?: JSONObject.NULL)
            .put("available", avail)
            .put("installed", installed)
            .toString()
    }

    /** Переходы не выполняем: вместо 302 на вход пришла бы HTML-страница с кодом 200. */
    private fun get(url: String, maxBytes: Int): Pair<Int, ByteArray?> {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.instanceFollowRedirects = false
            c.connectTimeout = 15_000
            c.readTimeout = 60_000
            CookieManager.getInstance().getCookie(url)?.let { c.setRequestProperty("Cookie", it) }
            c.setRequestProperty("Cache-Control", "no-cache")
            c.setRequestProperty("Accept", "application/json, application/zip")
            val code = c.responseCode
            if (code != 200) return code to null
            val out = ByteArrayOutputStream()
            c.inputStream.use { input ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (out.size() + n > maxBytes) throw IOException("слишком большой ответ")
                    out.write(buf, 0, n)
                }
            }
            return code to out.toByteArray()
        } finally {
            c.disconnect()
        }
    }

    fun refresh(ctx: Context) {
        store = "loading"
        changed()
        executor.execute {
            try {
                val (code, body) = get(STORE + "index.json", MAX_INDEX)
                when {
                    code in setOf(301, 302, 303, 307, 308, 401, 403) -> {
                        error = null
                        store = "auth"
                    }
                    code == 200 && body != null -> {
                        available = parseIndex(String(body, Charsets.UTF_8))
                        error = null
                        store = "ok"
                    }
                    else -> {
                        error = "Сервер ответил $code"
                        store = "error"
                    }
                }
            } catch (e: Exception) {
                error = "Нет связи с магазином: " + short(e)
                store = "error"
            }
            changed()
        }
    }

    private fun parseIndex(text: String): List<Avail> {
        val list = JSONObject(text).getJSONArray("addons")
        val pkgName = Regex("[a-z0-9][a-z0-9._-]*\\.zip")
        val hash = Regex("[0-9a-fA-F]{64}")
        return (0 until list.length()).mapNotNull { i ->
            val o = list.optJSONObject(i) ?: return@mapNotNull null
            val a = Avail(
                o.optString("id"), o.optString("name"), o.optString("description"),
                o.optInt("version"), o.optString("package"), o.optString("sha256"),
            )
            a.takeIf { it.id in KNOWN && pkgName.matches(it.pkg) && hash.matches(it.sha256) && it.version > 0 }
        }
    }

    @Synchronized
    fun install(ctx: Context, id: String) {
        if (busy != null) return
        val a = available.firstOrNull { it.id == id } ?: return
        busy = id
        changed()
        executor.execute {
            val download = File(ctx.cacheDir, "addons-dl.zip")
            val staging = File(dir(ctx), ".staging-$id")
            try {
                val (code, body) = get(STORE + a.pkg, MAX_PACKAGE)
                if (code != 200 || body == null) throw IOException("сервер ответил $code")
                download.writeBytes(body)
                if (!AddonVerifier.sha256Hex(download).equals(a.sha256, ignoreCase = true)) {
                    throw SecurityException("контрольная сумма не совпала")
                }
                dir(ctx).mkdirs()
                staging.deleteRecursively()
                download.inputStream().use { AddonVerifier.unzip(it, staging) }
                val m = AddonVerifier.verify(staging, key, KNOWN)
                if (m.id != id) throw SecurityException("в пакете другое дополнение")
                val max = prefs(ctx).getInt("max_$id", 0)
                if (m.version < max) throw SecurityException("Отказ: версия старее установленной")
                val target = File(dir(ctx), id)
                target.deleteRecursively()
                if (!staging.renameTo(target)) throw IOException("не удалось переместить файлы")
                prefs(ctx).edit().putInt("max_$id", maxOf(max, m.version)).apply()
                error = null
            } catch (e: Exception) {
                error = "Не удалось установить: " + short(e)
                staging.deleteRecursively()
            } finally {
                busy = null
                download.delete()
                changed()
            }
        }
    }

    private fun short(e: Exception) = (e.message ?: e.javaClass.simpleName).take(120)

    /** max_<id> не трогаем: после удаления старую версию поставить всё равно нельзя. */
    fun remove(ctx: Context, id: String) {
        if (id !in KNOWN) return
        executor.execute {
            File(dir(ctx), id).deleteRecursively()
            changed()
        }
    }

    fun verified(ctx: Context, id: String): AddonVerifier.Manifest? =
        if (id !in KNOWN) null
        else runCatching { AddonVerifier.verify(File(dir(ctx), id), key, KNOWN) }.getOrNull()?.takeIf { it.id == id }

    fun open(activity: Activity, id: String) {
        if (verified(activity, id) == null) {
            Toast.makeText(activity, "Дополнение повреждено — переустановите в настройках", Toast.LENGTH_LONG).show()
            return
        }
        activity.startActivity(Intent(activity, AddonActivity::class.java)
            .putExtra("id", id)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** CLEAR_TASK — иначе уже открытое окно дополнения просто всплыло бы вместо страницы входа. */
    fun login(activity: Activity) {
        activity.startActivity(Intent(activity, AddonActivity::class.java)
            .putExtra("login", true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    }
}
