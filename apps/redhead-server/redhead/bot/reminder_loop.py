"""Фоновая отправка напоминаний (SPEC 7.4): раз в 30 секунд спрашивает у сервиса, что пора сделать.

* send — уведомление в Redline через outbox.redline("reminder", ...). Отметка об отправке
  (message_id=None) ставится только после успешной попытки, иначе повтор придёт позже;
* expire — пришло следующее такое же, наступила ночь или день кончился: срабатывание закрывается без отдельного сообщения.

Redline не умеет inline-кнопок: ответ приходит текстом из раздела RedHead.
"""
from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from redhead.bot import reminder_texts as T
from redhead.mute import is_muted
from redhead.reminders.service import ReminderService

if TYPE_CHECKING:
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

TICK_SEC = 30  # точность срабатывания — до 30 секунд (SPEC 7.4: цикл 20–30 с)


async def reminder_tick(reminders: ReminderService, outbox: "Outbox | None" = None) -> int:
    """Один проход. Возвращает, сколько сообщений отправлено (для тестов и журнала)."""
    sent = 0
    tz = await reminders.settings.tz()
    for out in await reminders.due():
        # Ошибка на одном срабатывании не мешает остальным
        try:
            sent += await _handle(reminders, out, tz, outbox)
        except Exception:  # noqa: BLE001
            log.exception("Ошибка напоминания %s (срабатывание %s)", out.reminder.id, out.event.id)
    return sent


async def _handle(reminders: ReminderService, out, tz: str, outbox: "Outbox | None") -> int:
    ev, rem = out.event, out.reminder
    if out.action == "expire":
        await reminders.expire(ev.id)
        log.info("Напоминание %s (%s %s) — без ответа", rem.id, ev.local_date, ev.slot)
        return 0
    if outbox is None:
        return 0
    # Мут: напоминание не отправляем, но срабатывание закрываем как без ответа.
    if await is_muted(reminders.settings):
        await reminders.expire(ev.id)
        return 0
    text = T.event_text(rem, ev)
    # Канал только Redline: кнопки — действиями ленты, message_id не нужен.
    # Запись в БД — только после успешной отправки.
    if not await outbox.redline("reminder", text, {"water": "water", "food": "meal"}.get(rem.kind),
                                actions=T.event_actions(rem, ev)):
        return 0
    await reminders.mark_sent(ev.id, None)
    return 1


async def close_water_reminders(reminders: ReminderService | None) -> int:
    """Вода записана: закрыть ждущие напоминания о воде (SPEC 0.10).
    Ошибки не мешают записи воды — она уже сохранена. Возвращает, сколько закрыто."""
    if reminders is None:
        return 0
    try:
        closed = await reminders.water_logged()
    except Exception:  # noqa: BLE001
        log.exception("Не удалось закрыть напоминания о воде")
        return 0
    return len(closed)


async def reminder_loop(reminders: ReminderService, outbox: "Outbox | None" = None) -> None:
    while True:
        try:
            await reminder_tick(reminders, outbox)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — цикл не должен умирать из-за одной ошибки
            log.exception("Ошибка фоновой задачи напоминаний")
        await asyncio.sleep(TICK_SEC)
