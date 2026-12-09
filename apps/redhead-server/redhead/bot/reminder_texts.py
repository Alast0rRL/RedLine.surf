"""Тексты напоминаний (SPEC 7.4). Только форматирование — данные не меняет.

Redline не умеет inline-кнопок, поэтому здесь остались только тексты уведомлений.
"""
from __future__ import annotations

from zoneinfo import ZoneInfo

from redhead.reminders.service import Event, Reminder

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


def answered_text(rem: Reminder, ev: Event, tz: str) -> str:
    """Текст после ответа или закрытия: без кнопок, с итогом."""
    if ev.status == "snoozed" and ev.next_at is not None:
        at = ev.next_at.astimezone(ZoneInfo(tz)).strftime("%H:%M")
        return f"{title(rem)}\n⏰ Отложено до {at}"
    if ev.status == "missed":
        return f"{title(rem)}\n❌ Без ответа"
    return f"{title(rem)}\n{STATUS_ICON[ev.status]} {STATUS_RU[ev.status].capitalize()}"
