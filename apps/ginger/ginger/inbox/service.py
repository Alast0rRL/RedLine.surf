"""Inbox-сервис: приём сообщений, сборка альбомов, скачивание, постановка в очередь.

Путь сообщения (принцип SPEC 4.3 «ничего не теряется»):
1. accept(): сырое сообщение сразу пишется в tg_updates (UNIQUE не даёт дублей при
   повторной доставке от Telegram). С этого момента сообщение «принято».
2. Одиночное сообщение сразу получает строку в inbox_messages (status=processing);
   альбом ждёт таймер AlbumCollector и потом получает одну строку на все элементы.
3. process(): скачиваем файлы, собираем Markdown, присваиваем имя → status=pending.
   При сетевой ошибке строка остаётся processing и повторяется по таймеру (retry_due).
4. При запуске recover() дособирает всё, что не успело пройти шаги 2–3.
"""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import Protocol
from zoneinfo import ZoneInfo

import aiosqlite
from aiogram.types import Message

from ginger.inbox.album import AlbumCollector
from ginger.inbox.media import Downloader, FileTooBig, PermanentError, TransientError, download_to
from ginger.inbox.naming import attachment_file_name, note_file_name, note_title, subfolder_for, with_counter
from ginger.inbox.note import MAX_DOWNLOAD_BYTES, AttachmentView, build_note, file_ref, message_kind, plain_text
from ginger.settings_repo import Settings
from ginger.timeutil import from_iso, to_iso, utcnow

log = logging.getLogger(__name__)

# Сколько раз повторять скачивание при сетевых ошибках, прежде чем сдаться и
# доставить заметку с пометкой «не удалось скачать». Пауза растёт: 10 с, 20 с, 40 с … до 10 мин,
# итого около 4–5 часов попыток — переживает долгий обрыв интернета на сервере.
MAX_ATTEMPTS = 30
RETRY_BASE_SEC = 10
RETRY_MAX_SEC = 600


class Notifier(Protocol):
    """Ответы владельцу. Реализуется в слое бота; в тестах — заглушка."""

    async def accepted(self, chat_id: int, message_id: int) -> None: ...
    async def too_large(self, chat_id: int, message_id: int, names: list[str], limit_bytes: int) -> None: ...
    async def download_failed(self, chat_id: int, message_id: int, names: list[str]) -> None: ...


@dataclass
class ServiceConfig:
    media_dir: Path
    inbox_rel: str
    max_download_bytes: int = MAX_DOWNLOAD_BYTES  # 20 МБ у облачного Bot API, больше — с локальным


def message_to_json(msg: Message) -> str:
    """Сериализация сообщения для хранения. exclude_none — чтобы не хранить сотни пустых полей."""
    return msg.model_dump_json(exclude_none=True)


def message_from_json(raw: str) -> Message:
    return Message.model_validate_json(raw)


class InboxService:
    def __init__(
        self,
        db: aiosqlite.Connection,
        settings: Settings,
        cfg: ServiceConfig,
        downloader: Downloader,
        notifier: Notifier,
    ) -> None:
        self.db = db
        self.settings = settings
        self.cfg = cfg
        self.downloader = downloader
        self.notifier = notifier
        # Один поток записей в БД: aiosqlite держит одно соединение, и транзакции
        # разных задач не должны перемешиваться
        self.db_lock = settings.lock
        # Обработка заметок — по одной: проще гарантировать уникальность имён файлов
        self.process_lock = asyncio.Lock()
        self.albums = AlbumCollector(self._album_ready)

    # ------------------------------------------------------------------ приём
    async def accept(self, msg: Message) -> bool:
        """Сохранить входящее сообщение. False — дубль (уже принимали), ничего не делаем."""
        chat_id = msg.chat.id
        async with self.db_lock:
            cur = await self.db.execute(
                "INSERT OR IGNORE INTO tg_updates(chat_id, tg_message_id, media_group_id, raw_json, received_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (chat_id, msg.message_id, msg.media_group_id, message_to_json(msg), to_iso(utcnow())),
            )
            await self.db.commit()
        if cur.rowcount == 0:
            log.info("Повтор сообщения %s — пропущено", msg.message_id)
            return False
        log.info("Принято сообщение %s (тип %s)", msg.message_id, message_kind(msg))

        if msg.media_group_id:
            self.albums.touch(chat_id, msg.media_group_id, await self.settings.album_wait_sec())
            return True
        inbox_id = await self._create_inbox(chat_id, None)
        await self._safe_notify_accepted(chat_id, msg.message_id)
        if inbox_id is not None:
            await self.process(inbox_id)
        return True

    async def _album_ready(self, chat_id: int, media_group_id: str) -> None:
        inbox_id = await self._create_inbox(chat_id, media_group_id)
        if inbox_id is None:
            return
        cur = await self.db.execute(
            "SELECT first_tg_message_id FROM inbox_messages WHERE id = ?", (inbox_id,)
        )
        first_id = (await cur.fetchone())[0]
        await self._safe_notify_accepted(chat_id, first_id)
        await self.process(inbox_id)

    async def _create_inbox(self, chat_id: int, media_group_id: str | None) -> int | None:
        """Создать строку очереди для ещё не привязанных сообщений.

        media_group_id=None — берётся одно (самое раннее) непривязанное одиночное сообщение
        чата; иначе — все непривязанные элементы альбома.
        """
        async with self.db_lock:
            if media_group_id is None:
                cur = await self.db.execute(
                    "SELECT id, tg_message_id FROM tg_updates WHERE chat_id = ? AND inbox_id IS NULL "
                    "AND media_group_id IS NULL ORDER BY tg_message_id LIMIT 1",
                    (chat_id,),
                )
            else:
                cur = await self.db.execute(
                    "SELECT id, tg_message_id FROM tg_updates WHERE chat_id = ? AND inbox_id IS NULL "
                    "AND media_group_id = ? ORDER BY tg_message_id",
                    (chat_id, media_group_id),
                )
            rows = await cur.fetchall()
            if not rows:
                return None
            first_tg = rows[0]["tg_message_id"]
            now = to_iso(utcnow())
            cur = await self.db.execute(
                "INSERT INTO inbox_messages(chat_id, first_tg_message_id, media_group_id, kind, received_at, "
                "status, next_attempt_at) VALUES (?, ?, ?, ?, ?, 'processing', ?)",
                (chat_id, first_tg, media_group_id, "album" if media_group_id else "pending", now, now),
            )
            inbox_id = cur.lastrowid
            await self.db.executemany(
                "UPDATE tg_updates SET inbox_id = ? WHERE id = ?", [(inbox_id, r["id"]) for r in rows]
            )
            await self.db.commit()
            return inbox_id

    async def _safe_notify_accepted(self, chat_id: int, message_id: int) -> None:
        # Ошибка ответа (нет сети) не должна мешать сохранению — сообщение уже в БД
        try:
            await self.notifier.accepted(chat_id, message_id)
        except Exception as exc:  # noqa: BLE001
            log.warning("Не удалось подтвердить приём сообщения %s: %s", message_id, type(exc).__name__)

    # ------------------------------------------------------------- обработка
    async def process(self, inbox_id: int) -> str:
        """Довести заметку до pending. Возвращает итоговый статус строки."""
        async with self.process_lock:
            return await self._process_locked(inbox_id)

    async def _process_locked(self, inbox_id: int) -> str:
        cur = await self.db.execute("SELECT * FROM inbox_messages WHERE id = ?", (inbox_id,))
        row = await cur.fetchone()
        if row is None or row["status"] != "processing":
            return row["status"] if row else "missing"
        cur = await self.db.execute(
            "SELECT raw_json FROM tg_updates WHERE inbox_id = ? ORDER BY tg_message_id", (inbox_id,)
        )
        msgs = [message_from_json(r["raw_json"]) for r in await cur.fetchall()]
        if not msgs:
            return "processing"
        tz = ZoneInfo(await self.settings.tz())
        first = msgs[0]
        local_dt = first.date.astimezone(tz)

        # Уже обработанные вложения (с прошлой попытки) не скачиваем повторно
        cur = await self.db.execute("SELECT * FROM inbox_attachments WHERE inbox_id = ?", (inbox_id,))
        done = {r["position"]: r for r in await cur.fetchall()}

        views: list[AttachmentView] = []
        too_large: list[str] = []
        failed: list[str] = []
        transient_error: str | None = None
        give_up = row["attempts"] + 1 >= MAX_ATTEMPTS
        for position, m in enumerate(msgs):
            ref = file_ref(m)
            if ref is None:
                continue
            if position in done:
                r = done[position]
                views.append(AttachmentView(r["kind"], r["subfolder"], r["file_name"], r["status"],
                                            r["size_bytes"], ref.original_name))
                if r["status"] == "too_large":
                    too_large.append(ref.original_name or r["file_name"])
                continue
            subfolder = subfolder_for(ref.kind)
            file_name = await self._unique_attachment_name(subfolder, ref.base_name, ref.ext, local_dt)
            status, size, digest, local_path = "ok", ref.size, None, None
            if ref.size and ref.size > self.cfg.max_download_bytes:
                status = "too_large"
            else:
                dest = self.cfg.media_dir / str(inbox_id) / file_name
                try:
                    size, digest = await download_to(self.downloader, ref.file_id, dest, self.cfg.max_download_bytes)
                    local_path = f"{inbox_id}/{file_name}"
                except FileTooBig:
                    status = "too_large"
                except PermanentError as exc:
                    log.warning("Файл сообщения %s не скачан: %s", m.message_id, exc)
                    status = "download_failed"
                except TransientError as exc:
                    if not give_up:
                        transient_error = str(exc)
                        break
                    log.warning("Файл сообщения %s не скачан после %s попыток", m.message_id, MAX_ATTEMPTS)
                    status = "download_failed"
            if status == "too_large":
                too_large.append(ref.original_name or file_name)
            elif status == "download_failed":
                failed.append(ref.original_name or file_name)
            async with self.db_lock:
                await self.db.execute(
                    "INSERT INTO inbox_attachments(inbox_id, position, kind, subfolder, file_name, size_bytes, "
                    "sha256, local_path, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (inbox_id, position, ref.kind, subfolder, file_name, size, digest, local_path, status),
                )
                await self.db.commit()
            views.append(AttachmentView(ref.kind, subfolder, file_name, status, size, ref.original_name))

        if transient_error is not None:
            attempts = row["attempts"] + 1
            delay = min(RETRY_BASE_SEC * 2 ** (attempts - 1), RETRY_MAX_SEC)
            async with self.db_lock:
                await self.db.execute(
                    "UPDATE inbox_messages SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?",
                    (attempts, transient_error, to_iso(utcnow() + timedelta(seconds=delay)), inbox_id),
                )
                await self.db.commit()
            log.warning("Заметка %s: сетевая ошибка (%s), повтор через %s с", inbox_id, transient_error, delay)
            return "processing"

        kind = "album" if len(msgs) > 1 else message_kind(first)
        markdown = build_note(msgs, views, inbox_rel=self.cfg.inbox_rel,
                              limit_bytes=self.cfg.max_download_bytes)
        title = note_title(plain_text(msgs), kind)
        note_name = await self._unique_note_name(note_file_name(title, local_dt))
        async with self.db_lock:
            await self.db.execute(
                "UPDATE inbox_messages SET status = 'pending', kind = ?, note_name = ?, markdown = ?, "
                "last_error = NULL, next_attempt_at = NULL WHERE id = ?",
                (kind, note_name, markdown, inbox_id),
            )
            await self.db.commit()
        log.info("Заметка %s готова к доставке (вложений: %s)", inbox_id, len(views))
        try:
            if too_large:
                await self.notifier.too_large(row["chat_id"], row["first_tg_message_id"], too_large,
                                              self.cfg.max_download_bytes)
            if failed:
                await self.notifier.download_failed(row["chat_id"], row["first_tg_message_id"], failed)
        except Exception as exc:  # noqa: BLE001
            log.warning("Не удалось сообщить о проблеме с файлом: %s", type(exc).__name__)
        return "pending"

    async def _unique_attachment_name(self, subfolder: str, base: str, ext: str, local_dt) -> str:
        """Имя вложения, которого ещё нет в очереди (в той же подпапке)."""
        for n in range(1, 1000):
            name = attachment_file_name(base if n == 1 else f"{base}_{n}", ext, local_dt)
            cur = await self.db.execute(
                "SELECT 1 FROM inbox_attachments WHERE subfolder = ? AND file_name = ?", (subfolder, name)
            )
            if await cur.fetchone() is None:
                return name
        raise RuntimeError("не удалось подобрать уникальное имя вложения")

    async def _unique_note_name(self, name: str) -> str:
        for n in range(1, 1000):
            candidate = with_counter(name, n)
            cur = await self.db.execute("SELECT 1 FROM inbox_messages WHERE note_name = ?", (candidate,))
            if await cur.fetchone() is None:
                return candidate
        raise RuntimeError("не удалось подобрать уникальное имя заметки")

    # ----------------------------------------------------- восстановление
    async def recover(self) -> None:
        """При запуске: дособрать непривязанные сообщения и обработать незавершённые заметки."""
        cur = await self.db.execute(
            "SELECT DISTINCT chat_id, media_group_id FROM tg_updates WHERE inbox_id IS NULL"
        )
        groups = await cur.fetchall()
        wait = await self.settings.album_wait_sec()
        for g in groups:
            if g["media_group_id"] is None:
                # Все одиночные сообщения этого чата — по одной заметке
                while (inbox_id := await self._create_inbox(g["chat_id"], None)) is not None:
                    log.info("Восстановлено одиночное сообщение → заметка %s", inbox_id)
            else:
                # Альбом: ждём таймер — вдруг остальные элементы ещё придут из очереди Telegram
                self.albums.touch(g["chat_id"], g["media_group_id"], wait)
        await self.retry_due(force=True)

    async def retry_due(self, force: bool = False) -> int:
        """Обработать заметки в processing, у которых подошло время повтора. Возвращает их число."""
        now = to_iso(utcnow())
        cur = await self.db.execute(
            "SELECT id, next_attempt_at FROM inbox_messages WHERE status = 'processing' ORDER BY id"
        )
        count = 0
        for r in await cur.fetchall():
            due = r["next_attempt_at"]
            if force or due is None or from_iso(due) <= from_iso(now):
                await self.process(r["id"])
                count += 1
        return count

    async def run_retry_loop(self, interval: float = 15.0) -> None:
        """Фоновый цикл повторов (запускается вместе с ботом)."""
        while True:
            await asyncio.sleep(interval)
            try:
                await self.retry_due()
            except Exception as exc:  # noqa: BLE001
                # Только тип ошибки: полная трассировка может содержать фрагменты текста сообщений
                log.error("Ошибка в цикле повторов: %s", type(exc).__name__)
                log.debug("Подробности", exc_info=True)
