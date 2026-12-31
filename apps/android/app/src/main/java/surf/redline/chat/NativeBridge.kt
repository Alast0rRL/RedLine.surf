package surf.redline.chat

import android.webkit.JavascriptInterface
import org.json.JSONObject

/**
 * window.RedlineNative в веб-части. Доступен только странице с нашего домена
 * (MainActivity не пускает в WebView чужие адреса).
 * Все методы вызываются из потока WebView — тяжёлое и UI уходит в activity.
 */
class NativeBridge(private val activity: MainActivity) {
    private val ctx = activity.applicationContext

    @JavascriptInterface
    fun info(): String = JSONObject()
        .put("platform", "android")
        .put("version", BuildConfig.VERSION_NAME)
        .put("build", BuildConfig.VERSION_CODE)
        .put("push", if (Push.available(ctx)) "fcm" else "none")
        .put("pushToken", Push.token(ctx) ?: JSONObject.NULL)
        .put("notifications", Notifier.canPost(ctx))
        .toString()

    /** Страница загрузилась и слушает 'redline-native'. */
    @JavascriptInterface
    fun ready() {
        Web.markReady()
        PendingReplies.flush(ctx)
        Trips.flush(ctx)
        Push.refresh(ctx)
    }

    /** Кнопка «Проверить обновления» в настройках: проверить и сразу поставить. */
    @JavascriptInterface
    fun checkUpdate() = Updater.checkNow(ctx)

    /** Состояние ручного обновления: idle, checking, downloading, installing, confirm, need_permission, latest, done, error. */
    @JavascriptInterface
    fun updateStatus(): String = Updater.status

    // Дополнения (только владелец: список и пакеты отдаёт сервер после Redline ID)
    @JavascriptInterface
    fun addonsState(): String = Addons.stateJson(ctx)

    @JavascriptInterface
    fun addonsRefresh() = Addons.refresh(ctx)

    @JavascriptInterface
    fun addonInstall(id: String) = Addons.install(ctx, id)

    @JavascriptInterface
    fun addonRemove(id: String) = Addons.remove(ctx, id)

    @JavascriptInterface
    fun addonOpen(id: String) = activity.runOnUiThread { Addons.open(activity, id) }

    @JavascriptInterface
    fun addonLogin() = activity.runOnUiThread { Addons.login(activity) }

    @JavascriptInterface
    fun requestNotifications() = activity.runOnUiThread { activity.requestNotificationPermission() }

    /** Встроенная галерея: granted | partial | denied. */
    @JavascriptInterface
    fun galleryState(): String = Gallery.state(ctx)

    /** Последние фото/видео (JSON-массив), новые сверху. */
    @JavascriptInterface
    fun galleryList(offset: Int, limit: Int): String = runCatching { Gallery.list(ctx, offset, limit) }.getOrDefault("[]")

    @JavascriptInterface
    fun requestGallery() = activity.runOnUiThread { activity.requestGallery() }

    @JavascriptInterface
    fun openAppSettings() = activity.runOnUiThread { activity.openAppSettings() }

    @JavascriptInterface
    fun openNotificationSettings() = activity.runOnUiThread { activity.openNotificationSettings() }

    /** Данные входа для аватарок и «прочитано» из шторки. */
    @JavascriptInterface
    fun setSession(json: String) = runCatching { Session.save(ctx, JSONObject(json)) }.let {
        // владелец ли это RedHead — ему подсказка про настройки напоминаний
        RedHeadOwner.refresh(ctx)
    }

    @JavascriptInterface
    fun clearSession() {
        Session.clear(ctx)
        Notifier.clearAll(ctx)
        Trips.clear(ctx)
        RedHeadOwner.onLogout(ctx)
        activity.runOnUiThread { if (Web.foreground) Trips.syncAlarms(activity) }
    }

    /** Уведомление, нарисованное по событию из веб-части (поля как в push). */
    @JavascriptInterface
    fun notify(json: String) {
        val m = runCatching { Incoming.fromJson(JSONObject(json)) }.getOrNull() ?: return
        Thread { Notifier.showMessage(ctx, m, network = true) }.start()
    }

    @JavascriptInterface
    fun simpleNotification(title: String, body: String, roomId: String?) =
        Notifier.simple(ctx, title, body, roomId?.takeIf { it.isNotEmpty() })

    /** Комнату открыли/прочитали — убрать её уведомление. */
    @JavascriptInterface
    fun clearRoom(roomId: String) = Notifier.clearRoom(ctx, roomId)

    /** Напоминание о воде отвечено/записано — снять висящее уведомление. */
    @JavascriptInterface
    fun clearWaterReminder() = Notifier.clearWater(ctx)

    /** Еда внесена или напоминание отвечено — снять висящее уведомление «пора внести еду». */
    @JavascriptInterface
    fun clearMealReminder() = Notifier.clearMeal(ctx)

    /** Поездки из веб-части: уведомление с отсчётом, а пока приложение на экране — ещё и будильник. */
    @JavascriptInterface
    fun setTrips(json: String) {
        Trips.apply(ctx, json)
        Trips.flush(ctx)
        activity.runOnUiThread { if (Web.foreground) Trips.syncAlarms(activity) }
    }

    /** Сохранить PDF билета поездки, чтобы он открывался без сети; data — base64 или data URL. */
    @JavascriptInterface
    fun saveTicket(tripId: Int, base64: String): Boolean =
        runCatching { Trips.saveTicket(ctx, tripId, base64) }.getOrDefault(false)

    /** Открыть сохранённый билет; false — копии нет или нечем открыть PDF. */
    @JavascriptInterface
    fun openTicket(tripId: Int): Boolean = Trips.openTicket(activity, tripId)

    /** Цвет шапки страницы → цвет статус-бара; dark = тёмный фон (светлые значки). */
    @JavascriptInterface
    fun setTheme(color: String, dark: Boolean) = activity.runOnUiThread { activity.applyTheme(color, dark) }

    /**
     * Состояние звонка: idle | incoming | outgoing | connecting | active.
     * Во время звонка держим плашку и не даём системе усыпить приложение.
     */
    @JavascriptInterface
    fun callState(phase: String, roomId: String?, peer: String?, video: Boolean) {
        val room = roomId?.takeIf { it.isNotEmpty() }
        when (phase) {
            "idle" -> {
                Notifier.cancelCall(ctx, room)
                CallService.stop(ctx)
                activity.runOnUiThread { activity.setCallMode(false) }
            }
            "incoming" -> activity.runOnUiThread { activity.setCallMode(true) }
            else -> {
                if (room != null) Notifier.cancelCall(ctx, room)
                if (room != null) CallService.start(ctx, room, peer ?: "Звонок", video)
                activity.runOnUiThread { activity.setCallMode(true) }
            }
        }
    }

    /** Сохранить файл (картинку, документ) в «Загрузки»; data — base64. */
    @JavascriptInterface
    fun saveFile(base64: String, name: String, mime: String): Boolean =
        runCatching { Files.saveToDownloads(ctx, base64, name, mime) }.getOrDefault(false)

    @JavascriptInterface
    fun share(text: String) = activity.runOnUiThread { activity.shareText(text) }

    @JavascriptInterface
    fun openExternal(url: String) = activity.runOnUiThread { activity.openExternal(url) }

    /** Звук уведомлений из настроек Redline: kind = message | mari | call (см. Sounds.set). */
    @JavascriptInterface
    fun setSound(kind: String, id: String, base64: String?, name: String?): Boolean =
        runCatching { Sounds.set(ctx, kind, id, base64, name) }.getOrDefault(false)

    @JavascriptInterface
    fun soundId(kind: String): String = Sounds.id(ctx, kind)

    @JavascriptInterface
    fun vibrate(ms: Int) = activity.runOnUiThread { activity.vibrate(ms.toLong().coerceIn(1, 1000)) }
}
