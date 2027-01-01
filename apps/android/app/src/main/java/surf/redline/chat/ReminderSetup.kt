package surf.redline.chat

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.AppOpsManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.os.Process
import android.provider.Settings

/**
 * Подсказка владельцу RedHead: что мешает напоминаниям приходить — уведомления, экономия батареи, автозапуск Xiaomi.
 * Одна кнопка сразу открывает системный запрос или нужный экран. «Позже» — не раньше чем через сутки;
 * когда всё включено, подсказки нет. Остальным людям не показывается.
 */
object ReminderSetup {
    private const val PREFS = "reminder_setup"
    private const val LATER_MS = 24 * 60 * 60 * 1000L
    /** Номер разрешения «Автозапуск» в MIUI/HyperOS: в открытом API Android его нет. */
    private const val OP_AUTO_START = 10008
    /** «Открывать новые окна, работая в фоне» — тоже только MIUI/HyperOS. */
    private const val OP_BACKGROUND_WINDOWS = 10021

    private enum class Problem(val text: String) {
        NOTIFICATIONS("Уведомления Redline выключены, поэтому RedHead не может напоминать о воде и еде."),
        BATTERY("Экономия батареи может задерживать напоминания RedHead. Разреши Redline работать в фоне."),
        AUTOSTART("Автозапуск выключен: после перезагрузки телефона напоминания могут не приходить. " +
            "Найди в списке Redline и включи переключатель."),
        OVERLAY("Чтобы утреннее сообщение само открывалось на весь экран, разреши Redline показ поверх других приложений."),
        WINDOWS("Xiaomi не даёт открывать экран из фона. В списке разрешений Redline включи «Открывать новые окна, работая в фоне»."),
    }

    private var dialog: AlertDialog? = null
    private var asked = false

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Вызывается при каждом возвращении в приложение, в том числе из настроек. */
    fun check(activity: MainActivity) {
        dialog?.takeIf { it.isShowing }?.let { return }
        if (!RedHeadOwner.isOwner(activity) || activity.isFinishing) return
        val problem = find(activity) ?: return
        val p = prefs(activity)
        if (System.currentTimeMillis() - p.getLong("later_${problem.name}", 0) < LATER_MS) return
        dialog = AlertDialog.Builder(activity)
            .setTitle("Напоминания RedHead")
            .setMessage(problem.text)
            .setPositiveButton("Включить") { _, _ ->
                // не включил с первого раза — напомним завтра, а не сразу по возвращении
                later(activity, problem)
                open(activity, problem)
            }
            .setNegativeButton("Позже") { _, _ -> later(activity, problem) }
            .setOnCancelListener { later(activity, problem) }
            .show()
    }

    /** Запрещали раньше — Android отвечает отказом без вопроса; тогда открываем настройки уведомлений. */
    fun onNotificationAnswer(activity: MainActivity) {
        if (asked && !Notifier.canPost(activity)) activity.openNotificationSettings()
        asked = false
    }

    fun dismiss() {
        dialog?.dismiss()
        dialog = null
    }

    private fun later(ctx: Context, problem: Problem) =
        prefs(ctx).edit().putLong("later_${problem.name}", System.currentTimeMillis()).apply()

    private fun find(ctx: Context): Problem? = when {
        !Notifier.canPost(ctx) -> Problem.NOTIFICATIONS
        !ctx.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(ctx.packageName) -> Problem.BATTERY
        autoStart(ctx) == false -> Problem.AUTOSTART
        !Settings.canDrawOverlays(ctx) -> Problem.OVERLAY
        xiaomiOp(ctx, OP_BACKGROUND_WINDOWS) == false -> Problem.WINDOWS
        else -> null
    }

    private fun autoStart(ctx: Context): Boolean? = xiaomiOp(ctx, OP_AUTO_START)

    /** Включено ли разрешение Xiaomi; null — не Xiaomi или прошивка не отвечает, тогда не спрашиваем. */
    @SuppressLint("DiscouragedPrivateApi")
    private fun xiaomiOp(ctx: Context, op: Int): Boolean? = runCatching {
        if (autoStartScreen().resolveActivity(ctx.packageManager) == null) return null
        val check = AppOpsManager::class.java.getMethod(
            "checkOpNoThrow", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType, String::class.java)
        val mode = check.invoke(ctx.getSystemService(AppOpsManager::class.java), op, Process.myUid(), ctx.packageName)
        mode == AppOpsManager.MODE_ALLOWED
    }.getOrNull()

    private fun autoStartScreen() = Intent().setClassName(
        "com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")

    @SuppressLint("BatteryLife")
    private fun open(activity: MainActivity, problem: Problem) {
        when (problem) {
            Problem.NOTIFICATIONS -> {
                asked = true
                activity.requestNotificationPermission()
            }
            Problem.BATTERY -> start(activity, Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${activity.packageName}")))
            Problem.AUTOSTART -> start(activity, autoStartScreen())
            Problem.OVERLAY -> start(activity, Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${activity.packageName}")))
            Problem.WINDOWS -> start(activity, Intent("miui.intent.action.APP_PERM_EDITOR")
                .putExtra("extra_pkgname", activity.packageName))
        }
    }

    /** Экран не открылся — ведём на страницу приложения: там те же переключатели. */
    private fun start(activity: MainActivity, intent: Intent) {
        runCatching { activity.startActivity(intent) }.onFailure { activity.openAppSettings() }
    }
}
