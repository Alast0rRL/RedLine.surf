"""Лента и устройства Redline (SPEC 0.36).

Лента хранит сообщения раздела «Мари»: что написал владелец (in) и что ответила/прислала
Мари (out). Устройства — push-подписки клиента Redline (те же поля, что отдаёт setPusher).
"""
from __future__ import annotations

import asyncio
import json
from typing import Any, Callable

import aiosqlite

from redhead.timeutil import to_iso, utcnow

# Пределы, чтобы один огромный текст не раздул базу и ответы API
MAX_TEXT = 8000
MAX_LIMIT = 200


def _clip(text: str) -> str:
    """Обрезать текст до разумного размера (лента показывает его как есть)."""
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT]


def _exclude_sql(kinds: tuple[str, ...]) -> tuple[str, tuple[str, ...]]:
    """Кусок SQL «AND kind NOT IN (...)» и его параметры для исключаемых видов записей."""
    if not kinds:
        return "", ()
    return f" AND kind NOT IN ({','.join('?' for _ in kinds)})", tuple(kinds)


def _row_to_item(r: Any) -> dict[str, Any]:
    return {"id": r["id"], "at": r["created_at"], "direction": r["direction"],
            "kind": r["kind"], "text": r["text"]}


class RedlineFeed:
    """Хранилище ленты и устройств Redline поверх SQLite."""

    def __init__(self, db: aiosqlite.Connection, lock: asyncio.Lock,
                 clock: Callable[[], Any] = utcnow) -> None:
        self.db = db
        self.lock = lock
        self.clock = clock

    async def add(self, direction: str, kind: str, text: str) -> dict[str, Any]:
        """Добавить запись в ленту и вернуть её как словарь {id, at, direction, kind, text}."""
        created_at = to_iso(self.clock())
        text = _clip(text)
        async with self.lock:
            cur = await self.db.execute(
                "INSERT INTO redline_messages(created_at, direction, kind, text) VALUES (?, ?, ?, ?)",
                (created_at, direction, kind, text),
            )
            await self.db.commit()
            item_id = int(cur.lastrowid)
        return {"id": item_id, "at": created_at, "direction": direction, "kind": kind, "text": text}

    async def list(self, after_id: int = 0, limit: int = 50,
                   exclude_kinds: tuple[str, ...] = ()) -> list[dict[str, Any]]:
        """Прочитать ленту.

        after_id == 0 — вернуть ПОСЛЕДНИЕ `limit` записей по возрастанию id (хвост ленты).
        after_id > 0 — вернуть записи с id > after_id по возрастанию id, не больше `limit`.
        exclude_kinds — виды записей, которые в выдачу не попадают (например "monitor").
        """
        limit = max(1, min(int(limit), MAX_LIMIT))
        after_id = max(0, int(after_id))
        skip, skip_args = _exclude_sql(exclude_kinds)
        if after_id == 0:
            # Берём хвост (последние limit) и разворачиваем в порядок по возрастанию id
            cur = await self.db.execute(
                "SELECT id, created_at, direction, kind, text FROM redline_messages "
                f"WHERE 1=1{skip} ORDER BY id DESC LIMIT ?",
                (*skip_args, limit),
            )
            rows = list(await cur.fetchall())
            rows.reverse()
        else:
            cur = await self.db.execute(
                "SELECT id, created_at, direction, kind, text FROM redline_messages "
                f"WHERE id > ?{skip} ORDER BY id ASC LIMIT ?",
                (after_id, *skip_args, limit),
            )
            rows = await cur.fetchall()
        return [_row_to_item(r) for r in rows]

    async def list_kind(self, kind: str, before_id: int = 0, limit: int = 50) -> list[dict[str, Any]]:
        """Записи одного вида, НОВЫЕ ПЕРВЫМИ (id по убыванию).

        before_id > 0 — только записи с id < before_id (листание в прошлое); limit — 1..200.
        """
        limit = max(1, min(int(limit), MAX_LIMIT))
        before_id = max(0, int(before_id))
        sql = "SELECT id, created_at, direction, kind, text FROM redline_messages WHERE kind = ?"
        args: list[Any] = [kind]
        if before_id > 0:
            sql += " AND id < ?"
            args.append(before_id)
        cur = await self.db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit))
        return [_row_to_item(r) for r in await cur.fetchall()]

    async def last_id(self, exclude_kinds: tuple[str, ...] = ()) -> int:
        """id последней записи ленты (без exclude_kinds) или 0, если лента пуста."""
        skip, skip_args = _exclude_sql(exclude_kinds)
        cur = await self.db.execute(
            f"SELECT COALESCE(MAX(id), 0) FROM redline_messages WHERE 1=1{skip}", skip_args)
        row = await cur.fetchone()
        return int(row[0]) if row else 0

    async def save_device(self, app_id: str, pushkey: str, data: dict[str, Any]) -> None:
        """Сохранить/обновить устройство для push (upsert по pushkey)."""
        now = to_iso(self.clock())
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        async with self.lock:
            await self.db.execute(
                "INSERT INTO redline_devices(pushkey, app_id, data, updated_at) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(pushkey) DO UPDATE SET app_id = excluded.app_id, data = excluded.data, "
                "updated_at = excluded.updated_at",
                (pushkey, app_id, payload, now),
            )
            await self.db.commit()

    async def delete_devices(self, pushkeys: list[str]) -> None:
        """Удалить устройства по списку pushkey (неизвестные ключи просто игнорируются)."""
        if not pushkeys:
            return
        marks = ",".join("?" for _ in pushkeys)
        async with self.lock:
            await self.db.execute(f"DELETE FROM redline_devices WHERE pushkey IN ({marks})", pushkeys)
            await self.db.commit()

    async def devices(self) -> list[dict[str, Any]]:
        """Список устройств для push: [{app_id, pushkey, data(dict)}]."""
        cur = await self.db.execute("SELECT app_id, pushkey, data FROM redline_devices ORDER BY pushkey")
        out: list[dict[str, Any]] = []
        for row in await cur.fetchall():
            try:
                data = json.loads(row["data"])
            except Exception:
                data = {}
            if not isinstance(data, dict):
                data = {}
            out.append({"app_id": row["app_id"], "pushkey": row["pushkey"], "data": data})
        return out
