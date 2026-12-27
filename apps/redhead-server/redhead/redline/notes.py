"""Заметки Obsidian из Redline: кладём в очередь доставки (inbox) как раньше делал Telegram-бот.

Текст «заметка: …», «в заметки: …» или /note, а также файлы из multipart-запроса попадают в
таблицы inbox_messages/inbox_attachments. Забиралка на ноутбуке (picker) сама переносит их в
Obsidian через существующие /api/v1/inbox/pending, /wait, /attachments, /ack.
"""
from __future__ import annotations

import asyncio
import hashlib
import re
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import aiosqlite

from redhead.inbox.naming import (attachment_file_name, note_file_name, note_title, subfolder_for,
                                  with_counter)
from redhead.inbox.note import MAX_DOWNLOAD_BYTES, AttachmentView, build_note
from redhead.settings_repo import Settings
from redhead.timeutil import record_now, to_iso, utcnow

INBOX_REL = "0. Inbox/Telegram"  # та же папка Obsidian, что у старого Telegram-плагина
MEDIA_SUBDIR = "inbox"           # файлы лежат в media/inbox/<подпапка>/<имя>
MAX_NOTE_TEXT = 10000
MAX_FILES = 10

_EXT_RE = re.compile(r"\.([A-Za-z0-9]{1,10})$")


@dataclass
class IncomingFile:
    """Файл из multipart: имя от клиента, MIME и содержимое."""
    name: str
    content_type: str
    data: bytes


def file_kind(content_type: str) -> str:
    """Вид вложения по MIME — как у Telegram: фото, видео, голос, аудио, документ."""
    if content_type.startswith("image/"):
        return "photo"
    if content_type.startswith("video/"):
        return "video"
    if content_type.startswith("audio/"):
        return "audio"
    return "document"


class NoteService:
    """Сборка заметки и постановка её в очередь Obsidian (pick)."""

    def __init__(self, db: aiosqlite.Connection, lock: asyncio.Lock, settings: Settings,
                 media_dir: Path, chat_id: int, clock=utcnow) -> None:
        self.db = db
        self.lock = lock
        self.settings = settings
        self.media_dir = Path(media_dir)
        self.chat_id = chat_id
        self.clock = clock

    async def add(self, text: str, files: list[IncomingFile] | None = None) -> str:
        """Сохранить заметку (текст и/или файлы) и вернуть имя файла заметки.

        ValueError — пустая заметка или слишком много файлов.
        """
        text = (text or "").strip()
        files = files or []
        if not text and not files:
            raise ValueError("пустая заметка")
        if len(text) > MAX_NOTE_TEXT:
            raise ValueError(f"текст длиннее {MAX_NOTE_TEXT} символов")
        if len(files) > MAX_FILES:
            raise ValueError(f"не больше {MAX_FILES} файлов в заметке")

        local = record_now(self.clock).astimezone(ZoneInfo(await self.settings.tz()))
        views, saved = await self._save_files(files, local)
        kind = "album" if len(files) > 1 else (file_kind(files[0].content_type) if files else "text")
        title = note_title(text, kind)
        note_name = await self._unique_note_name(note_file_name(title, local))
        markdown = build_note([text], views, inbox_rel=INBOX_REL, limit_bytes=MAX_DOWNLOAD_BYTES)

        async with self.lock:
            cur = await self.db.execute(
                "SELECT COALESCE(MIN(first_tg_message_id), 0) - 1 FROM inbox_messages WHERE chat_id = ?",
                (self.chat_id,))
            first_id = int((await cur.fetchone())[0])
            cur = await self.db.execute(
                "INSERT INTO inbox_messages(chat_id, first_tg_message_id, kind, received_at, note_name, "
                "markdown, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
                (self.chat_id, first_id, kind, to_iso(record_now(self.clock)), note_name, markdown))
            inbox_id = int(cur.lastrowid)
            for position, (view, info) in enumerate(zip(views, saved), 1):
                await self.db.execute(
                    "INSERT INTO inbox_attachments(inbox_id, position, kind, subfolder, file_name, "
                    "size_bytes, sha256, local_path, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (inbox_id, position, view.kind, view.subfolder, view.file_name, view.size,
                     info["sha256"], info["local_path"], view.status))
            await self.db.commit()
        return note_name

    async def _save_files(self, files: list[IncomingFile],
                          local: datetime) -> tuple[list[AttachmentView], list[dict]]:
        """Записать файлы в media/inbox/<подпапка>. Возвращает описания для заметки и БД."""
        views: list[AttachmentView] = []
        saved: list[dict] = []
        used: set[tuple[str, str]] = set()
        for f in files:
            kind = file_kind(f.content_type)
            subfolder = subfolder_for(kind)
            ext = (_EXT_RE.search(f.name or "") or [None, "bin"])[1]
            base = (f.name or "file").rsplit(".", 1)[0] if "." in (f.name or "") else (f.name or "file")
            file_name = attachment_file_name(base, ext, local)
            n = 1
            while (subfolder, file_name) in used or await self._attachment_exists(subfolder, file_name):
                n += 1
                file_name = with_counter(attachment_file_name(base, ext, local), n)
            used.add((subfolder, file_name))
            size = len(f.data)
            if size > MAX_DOWNLOAD_BYTES:
                views.append(AttachmentView(kind, subfolder, file_name, "too_large", size,
                                            original_name=f.name))
                saved.append({"sha256": None, "local_path": None})
                continue
            folder = self.media_dir / MEDIA_SUBDIR / subfolder
            folder.mkdir(parents=True, exist_ok=True)
            (folder / file_name).write_bytes(f.data)
            rel = f"{MEDIA_SUBDIR}/{subfolder}/{file_name}"
            views.append(AttachmentView(kind, subfolder, file_name, "ok", size))
            saved.append({"sha256": hashlib.sha256(f.data).hexdigest(), "local_path": rel})
        return views, saved

    async def _attachment_exists(self, subfolder: str, file_name: str) -> bool:
        cur = await self.db.execute(
            "SELECT 1 FROM inbox_attachments WHERE subfolder = ? AND file_name = ?", (subfolder, file_name))
        return await cur.fetchone() is not None

    async def _unique_note_name(self, name: str) -> str:
        candidate, n = name, 1
        while True:
            cur = await self.db.execute("SELECT 1 FROM inbox_messages WHERE note_name = ?", (candidate,))
            if await cur.fetchone() is None:
                return candidate
            n += 1
            candidate = with_counter(name, n)
