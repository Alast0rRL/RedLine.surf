package surf.redline.chat

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONArray
import org.json.JSONObject

/** Событие из push (FCM data) или из веб-части — поля как в buildPayloadObject шлюза. */
data class Incoming(
    val eventId: String?,
    val roomId: String?,
    val type: String?,
    val sender: String?,
    val senderName: String?,
    val roomName: String?,
    val msgtype: String?,
    val voice: Boolean,
    val call: Boolean,
    /** идентификатор звонка (call_id) — по нему отличаем повторный invite от нового */
    val callId: String?,
    val action: String?,
    val video: Boolean,
    /** срок жизни приглашения, с: 45 для invite, 30 для остальных */
    val lifetimeSec: Int?,
    val mari: Boolean,
    /** раздел RedHead, который открыть по нажатию: water, food, monitor (или null — главный экран) */
    val section: String?,
    val body: String?,
    val unread: Int?,
    val isDirect: Boolean?,
    /** поездки RedHead — JSON-массив (push с section = trip) */
    val trips: String? = null,
) {
    companion object {
        /** Разделы, которые умеет открыть веб-часть (#/redhead/<раздел>). */
        val REDHEAD_SECTIONS = setOf("water", "food", "monitor", "meal", "trip", "login")

        fun from(get: (String) -> String?) = Incoming(
            eventId = get("event_id"),
            roomId = get("room_id"),
            type = get("type"),
            sender = get("sender"),
            senderName = get("sender_display_name"),
            roomName = get("room_name"),
            msgtype = get("msgtype"),
            voice = get("voice") == "true",
            call = get("call") == "true",
            callId = get("call_id"),
            action = get("action"),
            video = get("video") == "true",
            lifetimeSec = get("lifetime")?.toIntOrNull(),
            // старые сборки шлюза/сервера могли не ставить флаг — узнаём Мари и по типу/служебной комнате
            mari = get("mari") == "true" || get("type") == "surf.redline.mari" || get("room_id") == "!mari:redline",
            section = get("section")?.takeIf { it in REDHEAD_SECTIONS },
            body = get("body"),
            unread = get("unread")?.toIntOrNull(),
            isDirect = get("is_direct")?.let { it == "true" },
            trips = get("trips"),
        )

        fun fromJson(o: JSONObject) = from { k -> if (o.has(k) && !o.isNull(k)) o.get(k).toString() else null }
    }
}

object Notifier {
    // id каналов сообщений, звонков и Мари меняются вместе со звуком — см. Sounds.channel
    const val CH_ONGOING = "ongoing_call"
    const val CH_OTHER = "other"
    private const val CH_MARI_WATER = "mari_water_v1"
    private const val CH_MARI_MEAL = "mari_meal_v1"
    private const val CH_LOGIN = "redline_id_v1"
    private const val LOGIN_TAG = "redline-id"
    private const val LOGIN_ID = 0
    private const val GROUP = "surf.redline.chat.MESSAGES"
    private const val SUMMARY_ID = 1
    const val ONGOING_CALL_ID = 2
    private const val HISTORY = "notif_history"
    private const val MAX_LINES = 8
    const val KEY_REPLY = "reply"
    private const val MARI_WATER_TAG = "mari-water"
    private const val MARI_WATER_ID = 0
    private const val MARI_MEAL_TAG = "mari-meal"
    private const val MARI_MEAL_ID = 0

    /** Сигналы звонка, которыми приглашение отменяется или принимается. */
    private val CALL_END_ACTIONS = setOf("accept", "reject", "hangup", "busy")

    /** Последний показанный call_id по комнате — чтобы не звонить повторно на тот же invite. */
    private const val CALL_ID_PREFS = "shown_calls"

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannelGroup(NotificationChannelGroup("chat", "Чат"))
        val messages = NotificationChannel(Sounds.channel(ctx, Sounds.MESSAGE), "Сообщения", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Новые сообщения в чатах"
            group = "chat"
            setSound(
                Sounds.uri(ctx, Sounds.MESSAGE),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 60, 80, 60)
            enableLights(true)
            lightColor = ContextCompat.getColor(ctx, R.color.accent)
            setShowBadge(true)
        }
        val calls = NotificationChannel(Sounds.channel(ctx, Sounds.CALL), "Входящие звонки", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Звонок на весь экран с мелодией"
            group = "chat"
            setSound(
                Sounds.uri(ctx, Sounds.CALL),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 800, 600, 800, 600)
            lockscreenVisibility = NotificationCompat.VISIBILITY_PUBLIC
        }
        val ongoing = NotificationChannel(CH_ONGOING, "Идёт звонок", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Звонок продолжается, пока приложение свёрнуто"
            group = "chat"
            setSound(null, null)
        }
        val mari = NotificationChannel(Sounds.channel(ctx, Sounds.MARI), "Мари", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Напоминания и сообщения от Мари"
            group = "chat"
            setSound(
                Sounds.uri(ctx, Sounds.MARI),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 300, 150, 300)
            enableLights(true)
            lightColor = ContextCompat.getColor(ctx, R.color.accent)
            setShowBadge(true)
        }
        val mariWater = NotificationChannel(CH_MARI_WATER, "Мари — вода", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Напоминания о воде, пока не ответите"
            group = "chat"
            setSound(
                Sounds.uri(ctx, Sounds.MARI),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            // «капли» — узнаваемый паттерн, отличается от обычного напоминания Мари
            vibrationPattern = longArrayOf(0, 120, 90, 120, 90, 120, 90, 600)
            enableLights(true)
            lightColor = ContextCompat.getColor(ctx, R.color.accent)
            setShowBadge(true)
        }
        // «пора внести еду» — висит до ответа, как вода, но со своей вибрацией: три длинных
        val mariMeal = NotificationChannel(CH_MARI_MEAL, "Мари — еда", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Напоминание внести еду, пока не ответите"
            group = "chat"
            setSound(
                Sounds.uri(ctx, Sounds.MARI),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 400)
            enableLights(true)
            lightColor = ContextCompat.getColor(ctx, R.color.accent)
            setShowBadge(true)
        }
        // подтверждение входа в Redline ID — не сообщение Мари, свой канал
        val login = NotificationChannel(CH_LOGIN, "Вход в Redline ID", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Подтверждение входа в Redline ID"
            group = "chat"
            enableVibration(true)
        }
        val other = NotificationChannel(CH_OTHER, "Прочее", NotificationManager.IMPORTANCE_DEFAULT).apply {
            group = "chat"
        }
        nm.createNotificationChannels(listOf(messages, calls, ongoing, mari, mariWater, mariMeal, login, other))
        // постоянное уведомление RedHead — отдельный канал (не трогаем при чистке «mari*»)
        RedHeadPin.createChannel(ctx)
        // прежние поколения каналов (звук сменили) и старый «messages» без капли — убрать
        val keep = setOf(messages.id, calls.id, mari.id, mariWater.id, mariMeal.id, login.id, CH_ONGOING, CH_OTHER, RedHeadPin.CH_ID)
        nm.notificationChannels.map { it.id }
            .filter { it !in keep && (it.startsWith("messages") || it.startsWith("calls") || it.startsWith("mari")) }
            .forEach { nm.deleteNotificationChannel(it) }
    }

    fun canPost(ctx: Context): Boolean =
        NotificationManagerCompat.from(ctx).areNotificationsEnabled() &&
            (android.os.Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    /** Главная точка: решает, что показать по событию из push. [network] — можно ли идти в сеть (фоновый поток). */
    fun handle(ctx: Context, m: Incoming, network: Boolean) {
        val roomId = m.roomId
        if (m.trips != null) {
            Trips.apply(ctx, m.trips, full = false)
            Trips.flush(ctx)
        }
        // push поездки без текста только обновляет отсчёт
        if (m.section == "trip" && m.body.isNullOrBlank()) {
            RedHeadPin.onRedHeadPush(ctx)
            return
        }
        if (m.mari || m.section == "trip") {
            // веб-часть Мари сама не звучит — показываем со своим звуком и при открытом приложении
            showMari(ctx, m)
            RedHeadPin.onRedHeadPush(ctx)
            return
        }
        // пуш без события = изменился счётчик (прочитано на другом устройстве)
        if (m.eventId == null || roomId == null) {
            if (m.unread == 0) clearAll(ctx)
            return
        }
        val type = m.type.orEmpty()
        val isCallEnd = type == "m.call.hangup" || type == "m.call.reject" ||
            (type == "surf.redline.call" && (!m.call || m.action in CALL_END_ACTIONS))
        if (isCallEnd) {
            cancelCall(ctx, roomId)
            return
        }
        if (m.call && (type == "surf.redline.call" || type == "m.call.invite")) {
            if (!Web.foreground) showIncomingCall(ctx, m, network)
            return
        }
        if (m.call) return // прочие m.call.* (кандидаты, answer) — не для глаз
        // приложение открыто — веб-часть сама показывает и озвучивает
        if (Web.foreground) return
        showMessage(ctx, m, network)
    }

    // ---------- Мари ----------

    private fun showMari(ctx: Context, m: Incoming) {
        if (!canPost(ctx)) return
        val text = m.body?.takeIf { it.isNotBlank() } ?: "Новое сообщение"
        if (m.section == "login") {
            postLogin(ctx, text)
            return
        }
        postMari(ctx, text, m.section)
        // Прошивки часто игнорируют FLAG_INSISTENT: повторяем оповещение сами, пока напоминание не закрыто
        if (m.section == "water" || m.section == "meal") ReminderRepeat.start(ctx, m.section, text)
    }

    /** Подтверждение входа: без кнопок — число выбирают только внутри приложения. */
    private fun postLogin(ctx: Context, text: String) {
        val route = "/#/redhead"
        val open = PendingIntent.getActivity(
            ctx,
            route.hashCode(),
            openRouteIntent(ctx, route),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = NotificationCompat.Builder(ctx, CH_LOGIN)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle("Вход в Redline ID")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            // на экране блокировки не показываем IP
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setTimeoutAfter(5 * 60_000L)
            .build()
        try {
            NotificationManagerCompat.from(ctx).notify(LOGIN_TAG, LOGIN_ID, n)
        } catch (_: SecurityException) {
        }
    }

    /** Публикует уведомление Мари; повторная публикация с тем же тегом/id заново подаёт звук и вибрацию. */
    internal fun postMari(ctx: Context, body: String, section: String?) {
        val text = body
        val water = section == "water"
        val meal = section == "meal"
        // веб-часть знает только food|water|monitor: «meal» открывает раздел еды
        // карточка поездки — на главном экране RedHead, отдельного раздела нет
        val route = if (meal) "/#/redhead/food" else section?.takeIf { it != "trip" }?.let { "/#/redhead/$it" } ?: "/#/redhead"
        val open = PendingIntent.getActivity(
            ctx,
            route.hashCode(),
            openRouteIntent(ctx, route),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val channel = if (water) CH_MARI_WATER else if (meal) CH_MARI_MEAL else Sounds.channel(ctx, Sounds.MARI)
        val builder = NotificationCompat.Builder(ctx, channel)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle("Мари")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
        if (water || meal) {
            // напоминание о воде и о еде висит, пока владелец не ответит
            builder.setOngoing(true).setAutoCancel(false)
        } else {
            builder.setAutoCancel(true)
        }
        // напоминание о поездке («пора выезжать» и другие) — билет в одно касание
        if (section == "trip") Trips.addTicketAction(ctx, builder, Trips.tripFor(ctx, text))
        try {
            val tag = if (water) MARI_WATER_TAG else if (meal) MARI_MEAL_TAG else "mari"
            val id = if (water) MARI_WATER_ID else if (meal) MARI_MEAL_ID else 0
            val n = builder.build()
            if (water || meal) {
                // Повторять звук и вибрацию, пока пользователь не откроет или не ответит.
                n.flags = n.flags or android.app.Notification.FLAG_INSISTENT
            }
            NotificationManagerCompat.from(ctx).notify(tag, id, n)
        } catch (_: SecurityException) {
        }
    }

    internal fun cancelMari(ctx: Context, section: String) {
        val (tag, id) = when (section) {
            "water" -> MARI_WATER_TAG to MARI_WATER_ID
            "meal" -> MARI_MEAL_TAG to MARI_MEAL_ID
            else -> return
        }
        NotificationManagerCompat.from(ctx).cancel(tag, id)
    }

    fun clearWater(ctx: Context) {
        NotificationManagerCompat.from(ctx).cancel(MARI_WATER_TAG, MARI_WATER_ID)
        ReminderRepeat.stop(ctx, "water")
    }

    fun clearMeal(ctx: Context) {
        NotificationManagerCompat.from(ctx).cancel(MARI_MEAL_TAG, MARI_MEAL_ID)
        ReminderRepeat.stop(ctx, "meal")
    }

    /** Висит ли сейчас уведомление-напоминание раздела (water/meal). */
    internal fun isMariActive(ctx: Context, section: String): Boolean {
        val tag = if (section == "water") MARI_WATER_TAG else MARI_MEAL_TAG
        val id = if (section == "water") MARI_WATER_ID else MARI_MEAL_ID
        return ctx.getSystemService(NotificationManager::class.java)
            .activeNotifications.any { it.tag == tag && it.id == id }
    }

    fun openRouteIntent(ctx: Context, route: String) = Intent(ctx, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_ROUTE, route)
        .setData(Uri.parse("redline://route/" + Uri.encode(route)))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    // ---------- сообщения ----------

    private fun describe(m: Incoming): String {
        if (m.voice) return "🎤 Голосовое сообщение"
        return when (m.msgtype) {
            "m.image" -> "📷 Фото" + (m.body?.takeIf { !looksLikeFileName(it) }?.let { ": $it" } ?: "")
            "m.video" -> "🎬 Видео"
            "m.audio" -> "🎵 Аудио"
            "m.file" -> "📎 " + (m.body ?: "Файл")
            "m.location" -> "📍 Местоположение"
            "m.sticker" -> "Стикер"
            else -> when {
                !m.body.isNullOrBlank() -> m.body
                m.type == "m.room.encrypted" -> "Новое сообщение"
                m.type == "m.room.member" -> "Приглашение в чат"
                else -> "Новое сообщение"
            }
        }
    }

    private fun looksLikeFileName(s: String) = Regex("""^[\w\-. ]+\.(jpe?g|png|webp|gif|heic)$""", RegexOption.IGNORE_CASE).matches(s)

    fun showMessage(ctx: Context, m: Incoming, network: Boolean) {
        if (!canPost(ctx)) return
        val roomId = m.roomId ?: return
        val senderId = m.sender ?: roomId
        val senderName = m.senderName?.takeIf { it.isNotBlank() } ?: senderId.removePrefix("@").substringBefore(':')
        val text = describe(m)
        val history = loadHistory(ctx, roomId)
        if (m.eventId != null && (0 until history.length()).any { history.getJSONObject(it).optString("id") == m.eventId }) return
        history.put(JSONObject().put("id", m.eventId).put("from", senderId).put("name", senderName)
            .put("text", text).put("ts", System.currentTimeMillis()))
        while (history.length() > MAX_LINES) history.remove(0)
        saveHistory(ctx, roomId, history)
        val direct = m.isDirect ?: (m.roomName.isNullOrBlank() || m.roomName == senderName)
        val title = if (direct) senderName else m.roomName!!
        post(ctx, roomId, title, direct, history, network, alert = true)
    }

    /** Свой ответ из шторки: дописываем в переписку и обновляем без звука. */
    fun appendOwn(ctx: Context, roomId: String, text: String, pending: Boolean) {
        val history = loadHistory(ctx, roomId)
        if (history.length() == 0) return
        history.put(JSONObject().put("from", "me").put("name", "Вы")
            .put("text", if (pending) "$text  ⏳" else text).put("ts", System.currentTimeMillis()))
        while (history.length() > MAX_LINES) history.remove(0)
        saveHistory(ctx, roomId, history)
        val meta = ctx.getSharedPreferences(HISTORY, Context.MODE_PRIVATE)
        post(ctx, roomId, meta.getString("title:$roomId", "Redline")!!, meta.getBoolean("direct:$roomId", true),
            history, network = false, alert = false)
    }

    private fun post(ctx: Context, roomId: String, title: String, direct: Boolean, history: JSONArray, network: Boolean, alert: Boolean) {
        ctx.getSharedPreferences(HISTORY, Context.MODE_PRIVATE).edit()
            .putString("title:$roomId", title).putBoolean("direct:$roomId", direct).apply()
        val avatars = HashMap<String, Bitmap>()
        fun avatar(id: String, name: String) = avatars.getOrPut(id) {
            if (network) Avatars.load(ctx, id, name) else Avatars.cached(ctx, id, name)
        }
        val me = Person.Builder().setName("Вы").setKey("me").build()
        val style = NotificationCompat.MessagingStyle(me)
        if (!direct) style.setConversationTitle(title).setGroupConversation(true)
        var lastSender: Person? = null
        for (i in 0 until history.length()) {
            val h = history.getJSONObject(i)
            val from = h.optString("from")
            val person = if (from == "me") null else Person.Builder()
                .setName(h.optString("name"))
                .setKey(from)
                .setIcon(IconCompat.createWithBitmap(avatar(from, h.optString("name"))))
                .build()
            if (person != null) lastSender = person
            style.addMessage(h.optString("text"), h.optLong("ts"), person)
        }

        val roomIcon = if (direct && lastSender != null) lastSender.icon!!
        else IconCompat.createWithBitmap(Avatars.initials(roomId, title))
        val shortcutId = "room:$roomId"
        runCatching {
            ShortcutManagerCompat.pushDynamicShortcut(
                ctx,
                ShortcutInfoCompat.Builder(ctx, shortcutId)
                    .setShortLabel(title)
                    .setLongLived(true)
                    .setIcon(roomIcon)
                    .setIntent(openRoomIntent(ctx, roomId).setAction(Intent.ACTION_VIEW))
                    .apply { lastSender?.let { if (direct) setPerson(it) } }
                    .build(),
            )
        }

        val reply = NotificationCompat.Action.Builder(
            R.drawable.ic_notification_icon, "Ответить",
            ActionReceiver.pending(ctx, ActionReceiver.REPLY, roomId, mutable = true),
        )
            .addRemoteInput(RemoteInput.Builder(KEY_REPLY).setLabel("Сообщение").build())
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            .setShowsUserInterface(false)
            .setAllowGeneratedReplies(true)
            .build()
        val read = NotificationCompat.Action.Builder(
            R.drawable.ic_notification_icon, "Прочитано",
            ActionReceiver.pending(ctx, ActionReceiver.MARK_READ, roomId),
        )
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
            .setShowsUserInterface(false)
            .build()

        val n = NotificationCompat.Builder(ctx, Sounds.channel(ctx, Sounds.MESSAGE))
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setStyle(style)
            .setShortcutId(shortcutId)
            .setLargeIcon(if (direct) null else Avatars.initials(roomId, title))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(PendingIntent.getActivity(ctx, roomId.hashCode(), openRoomIntent(ctx, roomId),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            .setDeleteIntent(ActionReceiver.pending(ctx, ActionReceiver.DISMISSED, roomId))
            .addAction(reply)
            .addAction(read)
            .setAutoCancel(true)
            .setOnlyAlertOnce(!alert)
            .setGroup(GROUP)
            .setNumber(history.length())
            .build()
        val nm = NotificationManagerCompat.from(ctx)
        try {
            nm.notify(roomTag(roomId), 0, n)
            nm.notify(SUMMARY_ID, summary(ctx))
        } catch (_: SecurityException) {
        }
    }

    private fun summary(ctx: Context) = NotificationCompat.Builder(ctx, Sounds.channel(ctx, Sounds.MESSAGE))
        .setSmallIcon(R.drawable.ic_notification_icon)
        .setColor(ContextCompat.getColor(ctx, R.color.accent))
        .setGroup(GROUP)
        .setGroupSummary(true)
        .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
        .setAutoCancel(true)
        .setContentIntent(PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
        .build()

    fun openRoomIntent(ctx: Context, roomId: String) = Intent(ctx, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_ROOM, roomId)
        .setData(Uri.parse("redline://room/" + Uri.encode(roomId)))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    private fun roomTag(roomId: String) = "room:$roomId"

    fun clearRoom(ctx: Context, roomId: String) {
        val nm = NotificationManagerCompat.from(ctx)
        nm.cancel(roomTag(roomId), 0)
        forget(ctx, roomId)
        val left = ctx.getSystemService(NotificationManager::class.java).activeNotifications
            .count { it.tag?.startsWith("room:") == true }
        if (left == 0) nm.cancel(SUMMARY_ID)
    }

    fun forget(ctx: Context, roomId: String) {
        ctx.getSharedPreferences(HISTORY, Context.MODE_PRIVATE).edit()
            .remove("h:$roomId").remove("title:$roomId").remove("direct:$roomId").apply()
    }

    fun clearAll(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.activeNotifications.filter { it.tag?.startsWith("room:") == true }.forEach { nm.cancel(it.tag, it.id) }
        nm.cancel(SUMMARY_ID)
        ctx.getSharedPreferences(HISTORY, Context.MODE_PRIVATE).edit().clear().apply()
    }

    private fun loadHistory(ctx: Context, roomId: String): JSONArray =
        runCatching { JSONArray(ctx.getSharedPreferences(HISTORY, Context.MODE_PRIVATE).getString("h:$roomId", "[]")) }
            .getOrDefault(JSONArray())

    private fun saveHistory(ctx: Context, roomId: String, h: JSONArray) {
        ctx.getSharedPreferences(HISTORY, Context.MODE_PRIVATE).edit().putString("h:$roomId", h.toString()).apply()
    }

    // ---------- звонки ----------

    private fun callTag(roomId: String) = "call:$roomId"

    private fun shownCallId(ctx: Context, roomId: String): String? =
        ctx.getSharedPreferences(CALL_ID_PREFS, Context.MODE_PRIVATE).getString(roomId, null)

    private fun rememberCallId(ctx: Context, roomId: String, callId: String?) {
        if (callId == null) return
        ctx.getSharedPreferences(CALL_ID_PREFS, Context.MODE_PRIVATE).edit().putString(roomId, callId).apply()
    }

    fun showIncomingCall(ctx: Context, m: Incoming, network: Boolean) {
        if (!canPost(ctx)) return
        val roomId = m.roomId ?: return
        // повторный пуш того же приглашения — не звеним и не пересоздаём уведомление
        if (m.callId != null && m.callId == shownCallId(ctx, roomId)) return
        val callerId = m.sender ?: roomId
        val name = m.senderName?.takeIf { it.isNotBlank() } ?: m.roomName ?: "Redline"
        val icon = if (network) Avatars.load(ctx, callerId, name) else Avatars.cached(ctx, callerId, name)
        val caller = Person.Builder().setName(name).setKey(callerId).setImportant(true)
            .setIcon(IconCompat.createWithBitmap(icon)).build()

        val full = PendingIntent.getActivity(ctx, ("full" + roomId).hashCode(),
            Intent(ctx, MainActivity::class.java)
                .setAction(MainActivity.ACTION_INCOMING_CALL)
                .putExtra(MainActivity.EXTRA_ROOM, roomId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val answer = PendingIntent.getActivity(ctx, ("answer" + roomId).hashCode(),
            Intent(ctx, MainActivity::class.java)
                .setAction(MainActivity.ACTION_ANSWER_CALL)
                .putExtra(MainActivity.EXTRA_ROOM, roomId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val decline = ActionReceiver.pending(ctx, ActionReceiver.DECLINE_CALL, roomId)

        // Android 14+ может запретить полноэкранный показ — тогда остаётся обычный heads-up
        val fullScreenAllowed = Build.VERSION.SDK_INT < 34 ||
            ctx.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

        val builder = NotificationCompat.Builder(ctx, Sounds.channel(ctx, Sounds.CALL))
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer))
            .setContentTitle(name)
            .setContentText(
                when {
                    m.video -> "Входящий видеозвонок"
                    m.roomName != null && m.roomName != name -> "Звонок в «${m.roomName}»"
                    else -> "Входящий звонок"
                },
            )
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(full)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter((m.lifetimeSec?.coerceAtLeast(1) ?: 45) * 1000L)
        if (fullScreenAllowed) builder.setFullScreenIntent(full, true)
        val n = builder.build()
        n.flags = n.flags or android.app.Notification.FLAG_INSISTENT
        try {
            NotificationManagerCompat.from(ctx).notify(callTag(roomId), 0, n)
            rememberCallId(ctx, roomId, m.callId)
        } catch (_: SecurityException) {
        }
    }

    fun cancelCall(ctx: Context, roomId: String?) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (roomId != null) nm.cancel(callTag(roomId), 0)
        else nm.activeNotifications.filter { it.tag?.startsWith("call:") == true }.forEach { nm.cancel(it.tag, it.id) }
    }

    fun ongoingCall(ctx: Context, roomId: String, peer: String, video: Boolean): android.app.Notification {
        val person = Person.Builder().setName(peer).setKey(roomId)
            .setIcon(IconCompat.createWithBitmap(Avatars.cached(ctx, roomId, peer))).build()
        val hangup = ActionReceiver.pending(ctx, ActionReceiver.HANGUP, roomId)
        return NotificationCompat.Builder(ctx, CH_ONGOING)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(person, hangup))
            .setContentTitle(peer)
            .setContentText(if (video) "Видеозвонок" else "Идёт звонок")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setWhen(System.currentTimeMillis())
            .setContentIntent(PendingIntent.getActivity(ctx, 3, Intent(ctx, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            .build()
    }

    // ---------- простое уведомление (для веб-части) ----------

    fun simple(ctx: Context, title: String, body: String, roomId: String?) {
        if (!canPost(ctx)) return
        val intent = if (roomId != null) openRoomIntent(ctx, roomId) else Intent(ctx, MainActivity::class.java)
        val n = NotificationCompat.Builder(ctx, CH_OTHER)
            .setSmallIcon(R.drawable.ic_notification_icon)
            .setColor(ContextCompat.getColor(ctx, R.color.accent))
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(ctx, (title + body).hashCode(), intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            .build()
        try {
            NotificationManagerCompat.from(ctx).notify((title + body).hashCode(), n)
        } catch (_: SecurityException) {
        }
    }
}
