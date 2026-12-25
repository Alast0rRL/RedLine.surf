"""Сборка заметки .md из сообщения Telegram (или альбома).

Формат согласован с владельцем: без frontmatter (решение 01.11.2026, SPEC 7.1), тело как у
старого плагина Telegram Sync (SPEC 3.3, исходники плагина: processors.ts →
applyNoteContentTemplate):

    **Forwarded from [Источник](https://t.me/...)**
    <пустая строка>
    ![[0. Inbox/Telegram/photos/...]]   ← по строке на вложение
    <пустая строка>
    текст сообщения в Markdown

Модуль не ходит в сеть и не пишет файлы: на вход — сообщения aiogram и описание
вложений, на выход — строки. Поэтому легко тестируется.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from aiogram.types import (
    Message,
    MessageOriginChannel,
    MessageOriginChat,
    MessageOriginHiddenUser,
    MessageOriginUser,
)

from ginger.inbox.formatting import entities_to_markdown, escape_plain

# Лимит скачивания файлов ботом через облачный Bot API — 20 МБ.
# Источник: Bot API, метод getFile («bots can download files of up to 20MB in size»),
# см. aiogram/methods/get_file.py; также core.telegram.org/bots/faq.
# С локальным сервером Bot API (--local) ограничения нет (README tdlib/telegram-bot-api:
# «Download files without a size limit») — тогда лимит задаётся в .env (MAX_DOWNLOAD_MB).
MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024

# Типы с файлом, в порядке проверки. animation проверяется раньше document:
# у GIF-сообщений Telegram заполняет оба поля.
FILE_KINDS = ("photo", "video", "animation", "voice", "audio", "video_note", "sticker", "document")

# Расширения по умолчанию, если у файла нет имени
DEFAULT_EXT = {
    "photo": "jpg",
    "video": "mp4",
    "animation": "mp4",
    "voice": "ogg",
    "audio": "mp3",
    "video_note": "mp4",
    "document": "bin",
}


@dataclass
class FileRef:
    """Файл из сообщения, который нужно скачать (ещё до скачивания)."""

    kind: str
    file_id: str
    file_unique_id: str
    size: int | None          # размер из сообщения (может отсутствовать)
    base_name: str            # имя без расширения, до санитизации
    ext: str                  # расширение без точки
    original_name: str | None # исходное имя файла (для документов) — для текста пометок


@dataclass
class AttachmentView:
    """Вложение, как оно попадёт в заметку (после попытки скачать)."""

    kind: str
    subfolder: str
    file_name: str
    status: str               # ok | too_large | download_failed
    size: int | None
    original_name: str | None = None


def message_kind(msg: Message) -> str:
    """Тип сообщения для frontmatter и заголовка заметки."""
    for kind in FILE_KINDS:
        if getattr(msg, kind, None):
            return kind
    if msg.venue:  # у venue есть и location — проверяем раньше
        return "venue"
    if msg.location:
        return "location"
    if msg.contact:
        return "contact"
    if msg.text:
        return "text"
    return "other"


# Расширения по MIME-типу. Свой словарь, а не mimetypes: его ответы зависят от ОС
# (например, audio/ogg на Linux даёт «.oga»), а имена файлов должны быть одинаковыми везде.
MIME_EXT = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
    "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
    "audio/wav": "wav", "audio/flac": "flac", "application/pdf": "pdf", "application/zip": "zip",
    "text/plain": "txt",
}


def _ext_from(name: str | None, mime: str | None, default: str) -> str:
    """Расширение из имени файла, иначе из MIME-типа, иначе по умолчанию для типа."""
    if name and "." in name:
        return name.rsplit(".", 1)[1]
    if mime and mime.lower() in MIME_EXT:
        return MIME_EXT[mime.lower()]
    return default


def _stem(name: str | None) -> str | None:
    if not name:
        return None
    return name.rsplit(".", 1)[0] if "." in name else name


def file_ref(msg: Message) -> FileRef | None:
    """Описание файла сообщения (если он есть). Для фото берётся самый большой размер."""
    kind = message_kind(msg)
    mid = msg.message_id
    if kind == "photo":
        p = msg.photo[-1]  # PhotoSize отсортированы по возрастанию размера
        return FileRef(kind, p.file_id, p.file_unique_id, p.file_size, f"photo_{mid}", "jpg", None)
    if kind == "sticker":
        s = msg.sticker
        # Формат стикера: .tgs — анимированный, .webm — видео, иначе .webp (поля is_animated/is_video, Bot API Sticker)
        ext = "tgs" if s.is_animated else "webm" if s.is_video else "webp"
        return FileRef(kind, s.file_id, s.file_unique_id, s.file_size, f"sticker_{mid}", ext, None)
    if kind in ("video", "animation", "voice", "audio", "video_note", "document"):
        obj = getattr(msg, kind)
        name = getattr(obj, "file_name", None)
        mime = getattr(obj, "mime_type", None)
        ext = _ext_from(name, mime, DEFAULT_EXT[kind])
        base = _stem(name) or f"{kind}_{mid}"
        return FileRef(kind, obj.file_id, obj.file_unique_id, obj.file_size, base, ext, name)
    return None


def _md_link_text(text: str) -> str:
    """Недоверенная строка в одну строку с экранированием Markdown (в т.ч. «[]» для ссылок,
    «<%» Templater, «#»/«>» не станут заголовком или цитатой)."""
    return escape_plain(_one_line(text))


def _one_line(text: str) -> str:
    """Имя источника — в одну строку: переводы строк и управляющие символы → пробел."""
    return " ".join("".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in text).split())


@dataclass
class ForwardInfo:
    name: str
    url: str | None
    date: datetime


def forward_info(msg: Message) -> ForwardInfo | None:
    """Источник пересылки по полю forward_origin (Bot API 7.0+, тип MessageOrigin).

    Ссылки — как у старого плагина (getters.ts → getForwardFromLink):
    канал с username → https://t.me/<username>/<номер поста>;
    приватный канал → https://t.me/c/<id без -100>/<номер поста>;
    пользователь с username → https://t.me/<username>; скрытый пользователь — без ссылки.
    """
    info = _forward_info_raw(msg)
    if info is not None:
        info.name = _one_line(info.name) or "Неизвестный источник"
    return info


def _forward_info_raw(msg: Message) -> ForwardInfo | None:
    origin = msg.forward_origin
    if origin is None:
        return None
    if isinstance(origin, MessageOriginChannel):
        chat = origin.chat
        name = chat.title or chat.username or "Канал"
        if origin.author_signature:
            name = f"{name} ({origin.author_signature})"
        if chat.username:
            url = f"https://t.me/{chat.username}/{origin.message_id}"
        else:
            # id каналов вида -1001234567890; в ссылке t.me/c/ используется часть без «-100»
            raw = str(chat.id)
            short = raw[4:] if raw.startswith("-100") else raw.lstrip("-")
            url = f"https://t.me/c/{short}/{origin.message_id}"
        return ForwardInfo(name, url, origin.date)
    if isinstance(origin, MessageOriginChat):
        chat = origin.sender_chat
        name = chat.title or chat.username or "Чат"
        url = f"https://t.me/{chat.username}" if chat.username else None
        return ForwardInfo(name, url, origin.date)
    if isinstance(origin, MessageOriginUser):
        user = origin.sender_user
        url = f"https://t.me/{user.username}" if user.username else None
        return ForwardInfo(user.full_name, url, origin.date)
    if isinstance(origin, MessageOriginHiddenUser):
        return ForwardInfo(origin.sender_user_name, None, origin.date)
    return None


def _special_content(msg: Message) -> str | None:
    """Текстовое представление сообщений без текста и файла: гео, место, контакт, прочее."""
    if msg.venue:
        v = msg.venue
        lat, lon = v.location.latitude, v.location.longitude
        return (
            f"📍 **{_md_link_text(v.title)}**, {_md_link_text(v.address)}\n"
            f"[{lat:.6f}, {lon:.6f}](https://maps.google.com/?q={lat:.6f},{lon:.6f})"
        )
    if msg.location:
        lat, lon = msg.location.latitude, msg.location.longitude
        return f"📍 [{lat:.6f}, {lon:.6f}](https://maps.google.com/?q={lat:.6f},{lon:.6f})"
    if msg.contact:
        c = msg.contact
        name = " ".join(x for x in (c.first_name, c.last_name) if x)
        return f"👤 {_md_link_text(name)}, {c.phone_number}"
    if msg.sticker and msg.sticker.emoji:
        return msg.sticker.emoji
    if msg.poll:
        lines = [f"📊 Опрос: {_md_link_text(msg.poll.question)}"]
        lines += [f"- {_md_link_text(o.text)}" for o in msg.poll.options]
        return "\n".join(lines)
    if msg.dice:
        return f"{msg.dice.emoji} {msg.dice.value}"
    return None


def message_text_md(msg: Message) -> str:
    """Текст или подпись сообщения с форматированием в Markdown."""
    if msg.text:
        return entities_to_markdown(msg.text, msg.entities)
    if msg.caption:
        return entities_to_markdown(msg.caption, msg.caption_entities)
    return ""


def plain_text(msgs: list[Message]) -> str | None:
    """Первый непустой текст/подпись — для заголовка (имени файла) заметки."""
    for m in msgs:
        t = m.text or m.caption
        if t and t.strip():
            return t
    return None


def _size_mb(size: int | None) -> str:
    if not size:
        return "размер неизвестен"
    return f"{size / 1024 / 1024:.1f} МБ".replace(".", ",")


def build_note(
    msgs: list[Message],
    attachments: list[AttachmentView],
    *,
    inbox_rel: str,
    limit_bytes: int = MAX_DOWNLOAD_BYTES,
) -> str:
    """Собрать полный текст заметки.

    msgs — сообщения одной заметки по порядку (одно или все элементы альбома).
    Свойств (frontmatter) нет — решение владельца 01.11.2026 (SPEC 7.1): только тело,
    как у старого плагина.
    """
    first = msgs[0]
    kinds = {message_kind(m) for m in msgs}
    fwd = forward_info(first)

    # --- тело, как у плагина ---
    body: list[str] = []
    if fwd:
        label = f"[{_md_link_text(fwd.name)}]({fwd.url})" if fwd.url else _md_link_text(fwd.name)
        body.append(f"**Forwarded from {label}**")

    embeds = [
        f"![[{inbox_rel}/{a.subfolder}/{a.file_name}]]" for a in attachments if a.status == "ok"
    ]
    warnings = []
    for a in attachments:
        shown = a.original_name or a.file_name
        if a.status == "too_large":
            warnings.append(
                f"> ⚠️ Файл «{_md_link_text(shown)}» ({_size_mb(a.size)}) больше лимита "
                f"({limit_bytes // (1024 * 1024)} МБ) — не скачан, оригинал в Telegram."
            )
        elif a.status == "download_failed":
            warnings.append(
                f"> ⚠️ Файл «{_md_link_text(shown)}» не удалось скачать — оригинал в Telegram."
            )
    if embeds:
        body.append("\n".join(embeds))
    if warnings:
        body.append("\n".join(warnings))

    texts = []
    for m in msgs:
        t = message_text_md(m)
        if t:
            texts.append(t)
        special = _special_content(m)
        if special:
            texts.append(special)
    if not texts and not embeds and not warnings and "other" in kinds:
        texts.append(f"_Неподдерживаемый тип сообщения: {first.content_type}_")
    body.extend(texts)

    return "\n\n".join(body) + "\n"
