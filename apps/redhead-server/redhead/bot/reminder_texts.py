"""Тексты напоминаний (SPEC 7.4). Только форматирование — данные не меняет.

Redline не умеет inline-кнопок, поэтому здесь остались только тексты уведомлений.
"""
from __future__ import annotations

from zoneinfo import ZoneInfo

from redhead.reminders.service import ALL_DAYS, WEEKDAYS, WEEKEND, Event, Reminder

DAY_RU = {"1": "пн", "2": "вт", "3": "ср", "4": "чт", "5": "пт", "6": "сб", "7": "вс"}

STATUS_ICON = {"done": "✅", "skipped": "⏭", "missed": "❌", "pending": "⏳", "snoozed": "⏰",
               "not_needed": "💧"}
STATUS_RU = {"done": "выполнено", "skipped": "пропущено", "missed": "без ответа",
             "pending": "ждёт ответа", "snoozed": "отложено", "not_needed": "не понадобилось, недавно пили"}


def title(rem: Reminder) -> str:
    return f"{rem.icon} {rem.text}"


def event_text(rem: Reminder, ev: Event) -> str:
    """Текст сообщения-напоминания. Повтор помечен номером: «повтор 2 из 3»."""
    text = title(rem)
    repeat_no = ev.sends  # сколько уже было отправлено до этого сообщения
    if ev.status != "snoozed" and 0 < repeat_no < rem.allowed_sends:
        text += f"\n(повтор {repeat_no} из {rem.allowed_sends - 1})"
    return text


def days_text(days: str) -> str:
    if days == ALL_DAYS:
        return "каждый день"
    if days == WEEKDAYS:
        return "будни"
    if days == WEEKEND:
        return "выходные"
    return ", ".join(DAY_RU[d] for d in days)


def repeat_text(every: int, count: int) -> str:
    if not every or not count:
        return "без повторов"
    return f"каждые {every} мин, до {count} раз"


def list_text(items: list[Reminder], paused: bool = False) -> str:
    """Список напоминаний. paused — включена вахта (SPEC 0.17): обычные на паузе."""
    head = ["⛑ Идёт вахта — эти напоминания на паузе до её выключения (/vahta).", ""] if paused else []
    if not items:
        return "\n".join(head) + ("⏰ Напоминаний пока нет.\n\n"
                                  "Напишите «напомни 9:00 вода 250 каждый день» — добавлю.")
    lines = head + ["⏰ Напоминания:"]
    for i, r in enumerate(items, 1):
        state = "" if r.enabled else " (выключено)"
        lines.append(f"{i}. {title(r)} — {', '.join(r.times)}, {days_text(r.days)}{state}")
    lines += ["", "Кнопки под сообщением: выключить/включить или удалить."]
    return "\n".join(lines)


def card_text(rem: Reminder) -> str:
    lines = [title(rem), "",
             f"Время: {', '.join(rem.times)}",
             f"Дни: {days_text(rem.days)}",
             f"Если не ответить: {repeat_text(rem.repeat_every_min, rem.repeat_max)}",
             f"«⏰ Отложить» — на {rem.snooze_min} мин"]
    if rem.kind == "water":
        lines.append(f"«✅ Выполнено» записывает {rem.water_ml or 0} мл воды")
    elif rem.kind == "food":
        lines.append("«✅ Выполнено» — спрошу, что съели")
    lines.append("Включено ✅" if rem.enabled else "Выключено ⏸")
    return "\n".join(lines)


def card_actions(rem: Reminder) -> list[dict[str, str]]:
    return [{"label": "⏸ Выключить" if rem.enabled else "▶️ Включить", "action": f"rm:on:{rem.id}"},
            {"label": "🗑 Удалить", "action": f"rm:del:{rem.id}"}]


def list_actions(items: list[Reminder]) -> list[dict[str, str]]:
    """Две кнопки на напоминание, но не больше 10 кнопок на сообщение (предел ленты)."""
    actions: list[dict[str, str]] = []
    for i, r in enumerate(items[:5], 1):
        actions.append({"label": f"{i}. {'⏸' if r.enabled else '▶️'} {r.text}"[:64],
                        "action": f"rm:on:{r.id}"})
        actions.append({"label": f"{i}. 🗑 {r.text}"[:64], "action": f"rm:del:{r.id}"})
    return actions


def event_actions(rem: Reminder, ev: Event) -> list[dict[str, str]]:
    """Кнопки под напоминанием: выполнено, отложить, пропустить, мут (префикс rv: как в Telegram)."""
    return [
        {"label": "✅ Выполнено", "action": f"rv:d:{ev.id}"},
        {"label": f"⏰ Отложить на {rem.snooze_min} мин", "action": f"rv:z:{ev.id}"},
        {"label": "⏭ Пропустить", "action": f"rv:s:{ev.id}"},
        {"label": "🔕 Тише до конца дня", "action": "mu:day"},
    ]


def answered_text(rem: Reminder, ev: Event, tz: str) -> str:
    """Текст после ответа или закрытия: без кнопок, с итогом."""
    if ev.status == "snoozed" and ev.next_at is not None:
        at = ev.next_at.astimezone(ZoneInfo(tz)).strftime("%H:%M")
        return f"{title(rem)}\n⏰ Отложено до {at}"
    if ev.status == "missed":
        return f"{title(rem)}\n❌ Без ответа"
    return f"{title(rem)}\n{STATUS_ICON[ev.status]} {STATUS_RU[ev.status].capitalize()}"
