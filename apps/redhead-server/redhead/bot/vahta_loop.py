"""Фоновая проверка еды на вахте (SPEC 0.17): раз в 30 секунд спрашивает у VahtaService, что пора сделать.

* send — уведомление в Redline через outbox.redline("vahta", text);
* eaten / expire — проверка закрывается молча (итог виден в экране RedHead).

Redline не умеет inline-кнопок: действия приходят текстом или кнопками экрана.
"""
from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from redhead.mute import is_muted
from redhead.vahta.service import CHECKS_BY_KEY, WATER_ML, Meal, VahtaService

if TYPE_CHECKING:
    from redhead.gcal import GoogleCalendarClient
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

TICK_SEC = 30  # как у напоминаний
CALENDAR_EVERY = 30  # раз в 15 минут


def nag_text(meal: Meal, sends: int) -> str:
    """Текст напоминания. sends — сколько уже отправлено: с каждым разом Мари строже
    (владелец просил «ругаться и повторять, чтобы внёс еду»; вода повторяется так же).
    Цинк — спокойнее: это не учёт, а таблетка."""
    if meal.kind == "water":
        # Вода: 4 уровня — от спокойной просьбы до короткого «Сейчас.», как у напоминаний еды.
        if sends == 0:
            return f"💧 {meal.deadline:%H:%M} — Мари ждёт: стакан воды {WATER_ML} мл."
        if sends == 1:
            return f"💧 Всё ещё жду стакан воды ({WATER_ML} мл)."
        if sends == 2:
            return f"😤 Вода! Стакан {WATER_ML} мл — выпей, я жду."
        return "😤 Вода! Сейчас."
    if meal.kind == "start":
        return f"🍽 {meal.name} — приятного аппетита! Внеси, что ешь."
    if meal.kind == "zinc":
        if sends == 0:
            return "💊 Обед внесён — выпей цинк (Цинк Хелат, 1 таблетка) прямо во время еды."
        return f"💊 Цинк ещё не принят — выпей таблетку. (напоминание №{sends + 1})"
    name = meal.name.lower()
    deadline = meal.deadline.strftime("%H:%M")
    if sends == 0:
        return f"🍽 {meal.name} должен быть внесён до {deadline}, а в учёте пусто. Внеси, что съел."
    if sends == 1:
        return f"🍽 Всё ещё жду {name}. Что ты съел? Внеси еду."
    if sends == 2:
        return f"😠 {meal.name} так и не внесён! Без учёта я не вижу, сколько ты съел. Внеси еду."
    return f"😡 Внеси еду. Внеси еду. Внеси еду. ({meal.name}, напоминание №{sends + 1})"


def nag_actions(check) -> list[dict[str, str]]:
    """Кнопки под напоминанием вахты (префикс vn: как в Telegram)."""
    meal = CHECKS_BY_KEY.get(check.meal)
    kind = meal.kind if meal else "meal"
    if kind == "water":
        return [{"label": f"✅ Выпил {WATER_ML} мл", "action": f"vn:drink:{check.id}"},
                {"label": "🙅 Пропустить", "action": f"vn:skip:{check.id}"},
                {"label": "🔕 Тише до конца дня", "action": "mu:day"}]
    if kind == "start":  # «Не ел» здесь рано — он есть у проверки после дедлайна
        return [{"label": "🍽 Внести", "action": f"vn:eat:{check.id}"},
                {"label": "🔕 Тише до конца дня", "action": "mu:day"}]
    if kind == "zinc":
        return [{"label": f"✅ Принял (+{WATER_ML} мл воды)", "action": f"vn:took:{check.id}"},
                {"label": "🙅 Пропустить", "action": f"vn:skip:{check.id}"},
                {"label": "🔕 Тише до конца дня", "action": "mu:day"}]
    return [{"label": "🍽 Внести", "action": f"vn:eat:{check.id}"},
            {"label": "🙅 Не ел", "action": f"vn:skip:{check.id}"},
            {"label": "🔕 Тише до конца дня", "action": "mu:day"}]


def nag_section(check) -> str | None:
    """Раздел экрана по нажатию на push: вода — вода, цинк — главный экран, приёмы еды — «meal»
    (как окно еды дома: телефон вибрирует до ответа)."""
    meal = CHECKS_BY_KEY.get(check.meal)
    kind = meal.kind if meal else "meal"
    return {"water": "water", "zinc": None}.get(kind, "meal")


def closed_text(meal: Meal, status: str) -> str:
    """Итог проверки после закрытия."""
    if meal.kind == "water":
        return {"taken": f"💧 Вода {meal.deadline:%H:%M}: ✅ выпил {WATER_ML} мл",
                "eaten": f"💧 Вода {meal.deadline:%H:%M}: ✅ записана",
                "skipped": f"💧 Вода {meal.deadline:%H:%M}: 🙅 пропущено",
                "expired": f"💧 Вода {meal.deadline:%H:%M}: ⌛ без ответа"}.get(status, "💧 Вода")
    if meal.kind == "zinc":
        return {"taken": "💊 Цинк: ✅ принят", "skipped": "💊 Цинк: 🙅 пропущен",
                "expired": "💊 Цинк: ⌛ так и не принят"}.get(status, "💊 Цинк")
    if meal.kind == "start" and status != "eaten":  # дедлайн приёма: дальше напоминает сама проверка
        return f"🍽 {meal.name} — приятного аппетита! Внеси, что ешь."
    return {
        "eaten": f"🍽 {meal.name}: ✅ внесено",
        "skipped": f"🍽 {meal.name}: 🙅 не ел",
        "expired": f"🍽 {meal.name}: ⌛ так и не внесено",
    }.get(status, f"🍽 {meal.name}")


async def vahta_tick(vahta: VahtaService, outbox: "Outbox | None" = None) -> int:
    """Один проход. Возвращает, сколько сообщений отправлено (для тестов)."""
    sent = 0
    for out in await vahta.due():
        try:
            sent += await _handle(vahta, out, outbox)
        except Exception:  # noqa: BLE001 — ошибка одной проверки не мешает остальным
            log.exception("Ошибка проверки еды на вахте %s", out.check.id)
    return sent


async def _handle(vahta: VahtaService, out, outbox: "Outbox | None") -> int:
    c, meal = out.check, out.meal
    if out.action in ("eaten", "expire"):
        status = "eaten" if out.action == "eaten" else "expired"
        await vahta.close(c.id, status)
        log.info("Вахта: %s %s — %s", c.local_date, c.meal, status)
        return 0
    if outbox is None:
        return 0
    # Мут: проверку не отправляем, а закрываем как без ответа.
    if await is_muted(vahta.settings):
        await vahta.close(c.id, "expired")
        return 0
    # Канал только Redline: кнопки — действиями ленты, message_id не нужен.
    # Запись в БД только после успешной отправки.
    if not await outbox.redline("vahta", nag_text(meal, c.sends), nag_section(c), actions=nag_actions(c)):
        return 0
    await vahta.mark_sent(c.id, None)
    return 1


async def calendar_tick(vahta: VahtaService, calendar: "GoogleCalendarClient", outbox: "Outbox | None" = None) -> bool:
    """Приехал домой по календарю, а режим остался вахтовым — вернуть «Дом» (31.12.2026: пять дней дома
    напоминания шли по ночной смене)."""
    if not await vahta.is_on() or not await vahta.home_by_calendar(await calendar.where(await vahta.settings.tz())):
        return False
    log.info("Вахта: по календарю «ДОМ» — режим выключен")
    if outbox is not None:
        await outbox.redline("vahta", "🏠 По календарю ты дома — переключила режим на «Дом». Напоминания теперь по домашнему времени.")
    return True


async def vahta_loop(vahta: VahtaService, outbox: "Outbox | None" = None,
                     calendar: "GoogleCalendarClient | None" = None) -> None:
    tick = 0
    while True:
        try:
            if calendar is not None and tick % CALENDAR_EVERY == 0:
                await calendar_tick(vahta, calendar, outbox)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — без календаря проверки вахты идут как раньше
            log.exception("Вахта: не удалось свериться с календарём")
        tick += 1
        try:
            await vahta_tick(vahta, outbox)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — цикл не должен умирать из-за одной ошибки
            log.exception("Ошибка фоновой задачи вахты")
        await asyncio.sleep(TICK_SEC)
