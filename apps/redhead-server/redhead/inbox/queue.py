"""Чтение очереди для API доставки и подтверждение (ack)."""
from __future__ import annotations

import aiosqlite

from redhead.timeutil import to_iso, utcnow


async def list_pending(db: aiosqlite.Connection, limit: int, after_id: int = 0) -> list[dict]:
    """Пачка pending с id > after_id. Курсор нужен, чтобы «застрявшие» сообщения
    (стабильно не записываются на ноутбуке) не загораживали более новые."""
    cur = await db.execute(
        "SELECT id, note_name, markdown FROM inbox_messages WHERE status = 'pending' AND id > ? "
        "ORDER BY id LIMIT ?",
        (after_id, limit),
    )
    items = []
    for r in await cur.fetchall():
        acur = await db.execute(
            "SELECT id, subfolder, file_name, size_bytes, sha256, status FROM inbox_attachments "
            "WHERE inbox_id = ? ORDER BY position",
            (r["id"],),
        )
        atts = [
            {"id": a["id"], "subfolder": a["subfolder"], "file_name": a["file_name"],
             "size": a["size_bytes"], "sha256": a["sha256"], "status": a["status"]}
            for a in await acur.fetchall()
        ]
        items.append({"id": r["id"], "note_name": r["note_name"], "markdown": r["markdown"], "attachments": atts})
    return items


async def change_state(db: aiosqlite.Connection) -> str:
    """Короткий «отпечаток» того, что ждёт забиралку: очередь заметок и «грязные» даты.

    Строка меняется, когда появляется новая заметка (растёт максимальный id или число
    pending), когда заметку подтвердили (число pending падает) и когда дату ежедневной
    заметки пометили снова (меняется changed_at). Забиралка в режиме ожидания сравнивает
    отпечатки и запускает проход, только если что-то изменилось (SPEC 5.2, долгий опрос).
    """
    cur = await db.execute(
        "SELECT COALESCE(MAX(id), 0), COUNT(*) FROM inbox_messages WHERE status = 'pending'"
    )
    max_id, count = await cur.fetchone()
    cur = await db.execute(
        "SELECT COALESCE(MAX(changed_at), ''), COUNT(*) FROM daily_notes_dirty WHERE status = 'dirty'"
    )
    dirty_changed, dirty_count = await cur.fetchone()
    return f"{max_id}:{count}:{dirty_changed}:{dirty_count}"


async def tg_messages_of(db: aiosqlite.Connection, inbox_ids: list[int]) -> dict[int, list[int]]:
    """Сообщения Telegram, из которых собраны эти заметки: {chat_id: [message_id, …]}.

    У альбома это все его части. Нужно, чтобы после доставки удалить их из чата.
    """
    result: dict[int, list[int]] = {}
    for inbox_id in inbox_ids:
        cur = await db.execute(
            "SELECT chat_id, tg_message_id FROM tg_updates WHERE inbox_id = ? ORDER BY tg_message_id",
            (inbox_id,),
        )
        for chat_id, message_id in await cur.fetchall():
            result.setdefault(chat_id, []).append(message_id)
    return result


async def attachment_path(db: aiosqlite.Connection, attachment_id: int) -> str | None:
    """Относительный путь файла в папке медиа (только для скачанных вложений)."""
    cur = await db.execute(
        "SELECT local_path FROM inbox_attachments WHERE id = ? AND status = 'ok'", (attachment_id,)
    )
    row = await cur.fetchone()
    return row[0] if row else None


async def ack(db: aiosqlite.Connection, ids: list[int]) -> tuple[list[int], list[int]]:
    """pending → delivered. Повторный ack уже доставленного — не ошибка. Возвращает (acked, unknown)."""
    acked, unknown = [], []
    now = to_iso(utcnow())
    for i in ids:
        cur = await db.execute("SELECT status FROM inbox_messages WHERE id = ?", (i,))
        row = await cur.fetchone()
        if row is None or row[0] not in ("pending", "delivered"):
            unknown.append(i)
            continue
        if row[0] == "pending":
            await db.execute(
                "UPDATE inbox_messages SET status = 'delivered', delivered_at = ? WHERE id = ?", (now, i)
            )
        acked.append(i)
    await db.commit()
    return acked, unknown
