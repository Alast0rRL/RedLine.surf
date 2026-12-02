package surf.redline.chat

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * Канал «натив → веб». События уходят в страницу как
 * window.dispatchEvent(new CustomEvent('redline-native', { detail })).
 * Пока страница не сказала RedlineNative.ready(), события копятся в очереди.
 */
object Web {
    private val main = Handler(Looper.getMainLooper())
    private var view: WeakReference<WebView>? = null
    private var ready = false
    private val queue = ArrayList<JSONObject>()

    /** Активность на экране (не свёрнута). */
    @Volatile var foreground = false

    /** Страница загружена и слушает события — можно отдавать действия без открытия приложения. */
    val alive: Boolean get() = ready && view?.get() != null

    fun attach(webView: WebView) = main.post {
        view = WeakReference(webView)
        ready = false
    }

    fun detach(webView: WebView) = main.post {
        if (view?.get() === webView) {
            view = null
            ready = false
        }
    }

    /** Страница перезагружается — ждём нового ready(). */
    fun pageStarted() = main.post { ready = false }

    fun markReady() = main.post {
        ready = true
        val pending = ArrayList(queue)
        queue.clear()
        pending.forEach { deliver(it) }
    }

    fun send(type: String, vararg fields: Pair<String, Any?>, dedupe: Boolean = true) {
        val detail = JSONObject().put("type", type)
        fields.forEach { (k, v) -> detail.put(k, v ?: JSONObject.NULL) }
        main.post {
            if (ready && view?.get() != null) deliver(detail) else {
                // одно ожидающее событие каждого типа на комнату, без лавины повторов
                if (dedupe) queue.removeAll { it.optString("type") == type && it.optString("roomId") == detail.optString("roomId") }
                queue.add(detail)
            }
        }
    }

    private fun deliver(detail: JSONObject) {
        val js = "window.dispatchEvent(new CustomEvent('redline-native',{detail:$detail}))"
        view?.get()?.evaluateJavascript(js, null)
    }
}
