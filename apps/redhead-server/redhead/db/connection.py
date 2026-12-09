"""Подключение к SQLite."""
from __future__ import annotations

from pathlib import Path

import aiosqlite

from redhead.db.migrate import apply_migrations


async def open_db(path: Path) -> aiosqlite.Connection:
    """Открыть БД, включить WAL и внешние ключи, применить миграции.

    WAL — чтобы чтение (API) не блокировалось записью (бот).
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    db = await aiosqlite.connect(path)
    db.row_factory = aiosqlite.Row
    await db.execute("PRAGMA journal_mode=WAL")
    await db.execute("PRAGMA foreign_keys=ON")
    await db.execute("PRAGMA busy_timeout=5000")
    await apply_migrations(db)
    return db
