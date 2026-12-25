"""Настройки в БД (таблица settings, общая с redhead). Ginger их только читает."""
from __future__ import annotations

import asyncio

import aiosqlite

DEFAULTS: dict[str, str] = {
    "album_wait_sec": "2.5",   # сколько ждать после последнего элемента альбома, сек
    "ack_mode": "reaction",    # как подтверждать приём: reaction | off
}
ACK_MODES = ("reaction", "off")


class Settings:
    def __init__(self, db: aiosqlite.Connection, default_tz: str) -> None:
        self.db = db
        self.default_tz = default_tz
        # Одна блокировка на все записи в БД: соединение aiosqlite одно, и commit одной задачи
        # не должен разрезать транзакцию другой. Её же использует InboxService.
        self.lock = asyncio.Lock()

    async def get(self, key: str) -> str | None:
        cur = await self.db.execute("SELECT value FROM settings WHERE key = ?", (key,))
        row = await cur.fetchone()
        if row is not None:
            return row["value"]
        if key == "tz":
            return self.default_tz
        return DEFAULTS.get(key)

    async def tz(self) -> str:
        return await self.get("tz") or self.default_tz

    async def album_wait_sec(self) -> float:
        try:
            return max(0.5, min(30.0, float(await self.get("album_wait_sec") or "2.5")))
        except ValueError:
            return 2.5

    async def ack_mode(self) -> str:
        mode = await self.get("ack_mode") or "reaction"
        return mode if mode in ACK_MODES else "reaction"
