"""Удаление из чата сообщений, чьи заметки уже на ноутбуке.

redhead помечает заметку delivered, когда ноутбук её сохранил; ginger замечает это по БД.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import timedelta

import aiosqlite

from ginger.notify import TelegramNotifier
from ginger.timeutil import to_iso, utcnow

log = logging.getLogger(__name__)

INTERVAL_SEC = 10.0
# Telegram даёт удалять сообщения только первые 48 часов
WINDOW = timedelta(hours=47)


async def cleanup_once(db: aiosqlite.Connection, notifier: TelegramNotifier, handled: set[int]) -> None:
    """handled — уже обработанные за этот запуск id (дополняется)."""
    cur = await db.execute(
        "SELECT id FROM inbox_messages m WHERE status = 'delivered' AND delivered_at >= ? "
        # старше 48 часов Telegram удалить не даст, а один такой id срывает удаление всей пачки
        "AND EXISTS (SELECT 1 FROM tg_updates u WHERE u.inbox_id = m.id "
        "AND CAST(json_extract(u.raw_json, '$.date') AS INTEGER) > ?) "
        # файл не скачался — оригинал остаётся только в Telegram, такое сообщение не удаляем
        "AND NOT EXISTS (SELECT 1 FROM inbox_attachments a WHERE a.inbox_id = m.id AND a.status != 'ok') "
        "ORDER BY id",
        (to_iso(utcnow() - WINDOW), int((utcnow() - WINDOW).timestamp())),
    )
    ids = [r[0] for r in await cur.fetchall() if r[0] not in handled]
    if ids:
        await notifier.delivered(ids)
        handled.update(ids)


async def run_cleanup_loop(db: aiosqlite.Connection, notifier: TelegramNotifier,
                           interval: float = INTERVAL_SEC) -> None:
    handled: set[int] = set()
    while True:
        try:
            await cleanup_once(db, notifier, handled)
        except Exception as exc:  # noqa: BLE001
            log.error("Ошибка в цикле очистки чата: %s", type(exc).__name__)
        await asyncio.sleep(interval)
