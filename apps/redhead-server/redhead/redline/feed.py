"""Лента и устройства Redline (SPEC 0.36).

Лента хранит сообщения раздела «Мари»: что написал владелец (in) и что ответила/прислала
Мари (out). Устройства — push-подписки клиента Redline (те же поля, что отдаёт setPusher).
"""
from __future__ import annotations

import asyncio
import json
from typing import Any, Callable

import aiosqlite

from redhead.timeutil import record_now, to_iso, utcnow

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


MAX_ACTIONS = 10  # больше кнопок на одном сообщении не бывает
MAX_LABEL = 64


def _actions_json(actions: list[dict[str, str]] | None) -> str | None:
    """Проверить и сериализовать кнопки [{label, action}]. Пустой список — как None."""
    if not actions:
        return None
    if not isinstance(actions, list) or len(actions) > MAX_ACTIONS:
        raise ValueError(f"actions: нужно не больше {MAX_ACTIONS} кнопок")
    clean: list[dict[str, str]] = []
    for item in actions:
        if not isinstance(item, dict):
            raise ValueError("actions: каждая кнопка — объект {label, action}")
        label, action = item.get("label"), item.get("action")
        if not isinstance(label, str) or not label.strip() or len(label) > MAX_LABEL:
            raise ValueError(f"actions: label — строка 1..{MAX_LABEL} символов")
        if not isinstance(action, str) or not action or len(action) > 200:
            raise ValueError("actions: action — строка 1..200 символов")
        clean.append({"label": label, "action": action})
    return json.dumps(clean, ensure_ascii=False, separators=(",", ":"))


def _item_actions(raw: Any) -> list[dict[str, str]] | None:
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return data if isinstance(data, list) and data else None


def _media_url(name: str | None) -> str | None:
    return f"/mari/media/{name}" if name else None


def _row_to_item(r: Any) -> dict[str, Any]:
    return {"id": r["id"], "at": r["created_at"], "direction": r["direction"],
            "kind": r["kind"], "text": r["text"], "actions": _item_actions(r["actions"]),
            "image": _media_url(r["image"])}


class RedlineFeed:
    """Хранилище ленты и устройств Redline поверх SQLite."""

    def __init__(self, db: aiosqlite.Connection, lock: asyncio.Lock,
                 clock: Callable[[], Any] = utcnow) -> None:
        self.db = db
        self.lock = lock
        self.clock = clock

    async def add(self, direction: str, kind: str, text: str,
                  actions: list[dict[str, str]] | None = None,
                  image: str | None = None) -> dict[str, Any]:
        """Добавить запись в ленту и вернуть её как словарь {id, at, direction, kind, text, actions, image}."""
        created_at = to_iso(record_now(self.clock))
        text = _clip(text)
        raw_actions = _actions_json(actions)
        async with self.lock:
            cur = await self.db.execute(
                "INSERT INTO redline_messages(created_at, direction, kind, text, actions, image) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (created_at, direction, kind, text, raw_actions, image),
            )
            await self.db.commit()
            item_id = int(cur.lastrowid)
        return {"id": item_id, "at": created_at, "direction": direction, "kind": kind, "text": text,
                "actions": _item_actions(raw_actions), "image": _media_url(image)}

    async def clear_actions(self, item_id: int) -> bool:
        """Убрать кнопки у записи (нажатие обработано или устарело). False — записи нет."""
        async with self.lock:
            cur = await self.db.execute(
                "UPDATE redline_messages SET actions = NULL WHERE id = ? AND actions IS NOT NULL", (item_id,))
            await self.db.commit()
            return bool(cur.rowcount)

    async def find_action(self, action: str) -> int | None:
        """id последней записи ленты, в кнопках которой есть это действие. None — нет такой."""
        needle = '"action":' + json.dumps(action, ensure_ascii=False, separators=(",", ":"))
        cur = await self.db.execute(
            "SELECT id FROM redline_messages WHERE actions IS NOT NULL AND instr(actions, ?) > 0 "
            "ORDER BY id DESC LIMIT 1",
            (needle,),
        )
        row = await cur.fetchone()
        return int(row["id"]) if row else None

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
                "SELECT id, created_at, direction, kind, text, actions, image FROM redline_messages "
                f"WHERE 1=1{skip} ORDER BY id DESC LIMIT ?",
                (*skip_args, limit),
            )
            rows = list(await cur.fetchall())
            rows.reverse()
        else:
            cur = await self.db.execute(
                "SELECT id, created_at, direction, kind, text, actions, image FROM redline_messages "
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
        sql = "SELECT id, created_at, direction, kind, text, actions, image FROM redline_messages WHERE kind = ?"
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
