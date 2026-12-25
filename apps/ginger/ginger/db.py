"""Подключение к БД redhead. Схему создаёт и обновляет redhead, здесь миграций нет."""
from __future__ import annotations

from pathlib import Path

import aiosqlite


class DatabaseMissing(RuntimeError):
    pass


async def connect(path: Path) -> aiosqlite.Connection:
    """Открыть существующую БД. Файл никогда не создаётся."""
    if not path.is_file():
        raise DatabaseMissing(f"нет файла БД {path}: сначала запустите redhead-server")
    # mode=rw — даже если файл исчезнет между проверкой и открытием, пустой не появится
    db = await aiosqlite.connect(path.resolve().as_uri() + "?mode=rw", uri=True)
    try:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA journal_mode=WAL")
        await db.execute("PRAGMA foreign_keys=ON")
        await db.execute("PRAGMA busy_timeout=5000")
        cur = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'")
        if await cur.fetchone() is None:
            raise DatabaseMissing(f"в БД {path} нет таблицы inbox_messages: это не БД redhead-server")
    except BaseException:
        await db.close()
        raise
    return db
