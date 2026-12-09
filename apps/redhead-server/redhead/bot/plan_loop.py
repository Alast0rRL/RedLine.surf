"""Фоновая отправка плана на день и напоминаний о кайдзене (SPEC «Изменения 0.13»).

Раз в 30 секунд спрашивает у PlanService, что пора прислать, и отправляет в Redline.
Текст плана уходит как есть, без разметки. Длинный план делится на части по 4096 символов —
это разумный предел для одного уведомления.

Если Redline недоступен, отправка не отмечается и повторится на следующем проходе.
"""
from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from redhead.plans.service import PlanService

if TYPE_CHECKING:
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

TICK_SEC = 30          # точность срабатывания — до 30 секунд, как у напоминаний
MAX_CHARS = 4096       # предел текста одного уведомления


def split_text(text: str, limit: int = MAX_CHARS) -> list[str]:
    """Разбить текст на части не длиннее limit: по переводам строк, а строку длиннее limit — как есть по limit."""
    parts: list[str] = []
    current = ""
    for line in text.split("\n"):
        # Строку длиннее предела режем на куски
        while len(line) > limit:
            if current:
                parts.append(current)
                current = ""
            parts.append(line[:limit])
            line = line[limit:]
        candidate = f"{current}\n{line}" if current else line
        if len(candidate) > limit:
            parts.append(current)
            current = line
        else:
            current = candidate
    if current.strip():
        parts.append(current)
    return parts or [text[:limit]]


async def plan_tick(plans: PlanService, outbox: "Outbox | None" = None) -> int:
    """Один проход. Возвращает, сколько сообщений-событий отправлено (для тестов).

    Отметка в БД ставится только после успешной отправки в Redline: при сбое план
    придёт целиком ещё раз на следующем проходе (лучше дубль, чем потеря).
    """
    if outbox is None:
        return 0
    sent = 0
    for item in await plans.due():
        try:
            for part in split_text(item.text):
                if not await outbox.redline("plan", part):
                    raise ConnectionError("Redline не настроен")
            await plans.mark_sent(item)
            sent += 1
            log.info("Отправлено: %s за %s", item.kind, item.day)
        except Exception as exc:  # noqa: BLE001 — Redline/БД недоступны: следующий проход
            log.warning("План/напоминание о кайдзене (%s, %s) не отправлено: %s",
                        item.kind, item.day, type(exc).__name__)
    return sent


async def plan_loop(plans: PlanService, outbox: "Outbox | None" = None) -> None:
    while True:
        try:
            await plan_tick(plans, outbox)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — цикл не должен умирать из-за одной ошибки
            log.exception("Ошибка фоновой задачи плана")
        await asyncio.sleep(TICK_SEC)
