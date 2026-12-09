"""«Грязные» даты: для них нужно перерисовать блок «# Мари» в ежедневной заметке (SPEC 7.7).

Каждая пометка увеличивает version. Забиралка подтверждает (ack) дату вместе с версией,
которую получила; если за это время дату пометили снова, версия не совпадёт и пометка
останется — блок перерисуется при следующем запуске.
"""
from __future__ import annotations

from datetime import date

import aiosqlite

from redhead.timeutil import to_iso, utcnow


async def mark_dirty(db: aiosqlite.Connection, day: date) -> int:
    """Пометить дату. Возвращает новую версию."""
    now = to_iso(utcnow())
    await db.execute(
        "INSERT INTO daily_notes_dirty(date, status, version, changed_at) VALUES (?, 'dirty', 1, ?) "
        "ON CONFLICT(date) DO UPDATE SET status = 'dirty', version = version + 1, changed_at = excluded.changed_at",
        (day.isoformat(), now),
    )
    await db.commit()
    cur = await db.execute("SELECT version FROM daily_notes_dirty WHERE date = ?", (day.isoformat(),))
    return (await cur.fetchone())[0]


async def list_dirty(db: aiosqlite.Connection, limit: int = 31) -> list[tuple[date, int]]:
    cur = await db.execute(
        "SELECT date, version FROM daily_notes_dirty WHERE status = 'dirty' ORDER BY date LIMIT ?", (limit,)
    )
    return [(date.fromisoformat(r[0]), r[1]) for r in await cur.fetchall()]


async def ack_dirty(db: aiosqlite.Connection, items: list[tuple[str, int]]) -> list[str]:
    """Снять пометку, если версия совпала. Возвращает подтверждённые даты."""
    acked = []
    now = to_iso(utcnow())
    for day, version in items:
        cur = await db.execute(
            "UPDATE daily_notes_dirty SET status = 'synced', delivered_at = ? "
            "WHERE date = ? AND version = ? AND status = 'dirty'",
            (now, day, version),
        )
        if cur.rowcount:
            acked.append(day)
    await db.commit()
    return acked
