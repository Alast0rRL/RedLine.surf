"""Дочитать сообщения, пришедшие пока бот был выключен.

Bot API историю не отдаёт, но по MTProto бот может запросить сообщения своего личного чата
по номерам (messages.getMessages). Они превращаются в aiogram Message и идут обычным путём
InboxService: те же заметки, даты отправки, дубли отсекает tg_updates.

Запускать при ОСТАНОВЛЕННОМ ginger: его цикл повторов не должен подхватить эти строки.
Нужны telethon, TELEGRAM_API_ID, TELEGRAM_API_HASH и переменные ginger.

    python import_history.py --first 3000 --last 3300 --since 2026-12-09T02:56:00+00:00 [--write]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from collections import Counter
from datetime import datetime

from aiogram.types import Message
from telethon import TelegramClient, types
from telethon.sessions import MemorySession

from ginger.__main__ import load_config
from ginger.db import connect
from ginger.inbox.service import InboxService, ServiceConfig
from ginger.settings_repo import Settings

ENTITIES = {
    types.MessageEntityBold: "bold", types.MessageEntityItalic: "italic",
    types.MessageEntityUnderline: "underline", types.MessageEntityStrike: "strikethrough",
    types.MessageEntitySpoiler: "spoiler", types.MessageEntityCode: "code",
    types.MessageEntityPre: "pre", types.MessageEntityTextUrl: "text_link",
    types.MessageEntityUrl: "url", types.MessageEntityBlockquote: "blockquote",
}


def entities(m):
    out = []
    for e in m.entities or []:
        kind = ENTITIES.get(type(e))
        if not kind:
            continue
        item = {"type": kind, "offset": e.offset, "length": e.length}
        if kind == "text_link":
            item["url"] = e.url
        if kind == "pre" and e.language:
            item["language"] = e.language
        out.append(item)
    return out


def user_dict(u, uid):
    return {"id": uid, "is_bot": bool(getattr(u, "bot", False)),
            "first_name": getattr(u, "first_name", None) or "Пользователь",
            "last_name": getattr(u, "last_name", None), "username": getattr(u, "username", None)}


def origin(m):
    f = m.fwd_from
    if not f:
        return None
    date = f.date
    ent = m.forward.chat or m.forward.sender if m.forward else None
    if isinstance(f.from_id, types.PeerChannel):
        chat = {"id": int(f"-100{f.from_id.channel_id}"), "type": "channel",
                "title": getattr(ent, "title", None) or "Канал", "username": getattr(ent, "username", None)}
        if f.channel_post:
            return {"type": "channel", "date": date, "chat": chat, "message_id": f.channel_post,
                    "author_signature": f.post_author}
        chat["type"] = "supergroup"
        return {"type": "chat", "date": date, "sender_chat": chat}
    if isinstance(f.from_id, types.PeerUser):
        return {"type": "user", "date": date, "sender_user": user_dict(ent, f.from_id.user_id)}
    return {"type": "hidden_user", "date": date, "sender_user_name": f.from_name or "Неизвестный источник"}


def to_aiogram(m, owner: int) -> Message:
    d = {"message_id": m.id, "date": m.date, "chat": {"id": owner, "type": "private"},
         "from": {"id": owner, "is_bot": False, "first_name": "Владелец"}}
    if m.grouped_id:
        d["media_group_id"] = str(m.grouped_id)
    if m.fwd_from:
        d["forward_origin"] = origin(m)

    media = m.media
    file = None
    if isinstance(media, (types.MessageMediaPhoto, types.MessageMediaDocument)):
        file = {"file_id": str(m.id), "file_unique_id": str(m.id), "file_size": m.file.size}
    if isinstance(media, types.MessageMediaPhoto):
        d["photo"] = [{**file, "width": m.file.width or 1, "height": m.file.height or 1}]
    elif file:
        name, mime = m.file.name, m.file.mime_type
        w, h, dur = m.file.width or 1, m.file.height or 1, int(m.file.duration or 0)
        named = {**file, "file_name": name, "mime_type": mime}
        if m.sticker:
            d["sticker"] = {**file, "type": "regular", "width": w, "height": h, "emoji": m.file.emoji,
                            "is_animated": mime == "application/x-tgsticker", "is_video": mime == "video/webm"}
        elif m.voice:
            d["voice"] = {**file, "mime_type": mime, "duration": dur}
        elif m.video_note:
            d["video_note"] = {**file, "length": w, "duration": dur}
        elif m.gif:
            d["animation"] = {**named, "width": w, "height": h, "duration": dur}
            d["document"] = named
        elif m.video:
            d["video"] = {**named, "width": w, "height": h, "duration": dur}
        elif m.audio:
            d["audio"] = {**named, "duration": dur}
        else:
            d["document"] = named
    elif isinstance(media, types.MessageMediaGeo):
        d["location"] = {"latitude": media.geo.lat, "longitude": media.geo.long}
    elif isinstance(media, types.MessageMediaContact):
        d["contact"] = {"phone_number": media.phone_number, "first_name": media.first_name,
                        "last_name": media.last_name}

    if m.message:
        key = "caption" if file else "text"
        d[key] = m.message
        d["caption_entities" if file else "entities"] = entities(m)
    return Message.model_validate(d)


class Quiet:
    """Без реакций и ответов в чате."""

    async def accepted(self, *a):
        pass

    async def too_large(self, chat_id, message_id, names, limit):
        print("слишком большой файл, сообщение", message_id)

    async def download_failed(self, chat_id, message_id, names):
        print("файл не скачался, сообщение", message_id)


class MtprotoDownloader:
    def __init__(self, client, messages):
        self.client, self.messages = client, messages

    async def download(self, file_id, dest):
        with open(dest, "wb") as out:
            await self.client.download_media(self.messages[int(file_id)], file=out)


def socks_proxy():
    """MTPROTO_SOCKS=host:port — если напрямую до Telegram не достучаться."""
    addr = os.environ.get("MTPROTO_SOCKS")
    if not addr:
        return None
    host, port = addr.rsplit(":", 1)
    return ("socks5", host, int(port))


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--first", type=int, required=True)
    ap.add_argument("--last", type=int, required=True)
    ap.add_argument("--since", type=datetime.fromisoformat, required=True)
    ap.add_argument("--write", action="store_true")
    ap.add_argument("--ids", help="писать только эти номера, через запятую")
    ap.add_argument("--list", action="store_true", help="все сообщения чата построчно в JSON")
    args = ap.parse_args()

    cfg = load_config(dict(os.environ))
    owner = cfg.allowed_user_ids[0]
    db = await connect(cfg.data_dir / "redhead.db")
    # receive_updates=False и сессия в памяти: обновления остаются у работающего бота
    client = TelegramClient(MemorySession(), int(os.environ["TELEGRAM_API_ID"]),
                            os.environ["TELEGRAM_API_HASH"], receive_updates=False, proxy=socks_proxy())
    await client.start(bot_token=cfg.bot_token)
    try:
        ids = list(range(args.first, args.last + 1))
        found = []
        for i in range(0, len(ids), 100):
            found += [m for m in await client.get_messages(None, ids=ids[i:i + 100]) if m]
        cur = await db.execute("SELECT tg_message_id FROM tg_updates WHERE chat_id = ?", (owner,))
        known = {r[0] for r in await cur.fetchall()}
        mine = [m for m in found
                if not m.out and not m.action and m.sender_id == owner and m.date >= args.since
                and not (m.message or "").startswith("/")]
        new = sorted((m for m in mine if m.id not in known), key=lambda m: m.id)
        kinds = Counter(type(m.media).__name__ if m.media else "text" for m in new)
        days = Counter(m.date.strftime("%d.%m") for m in new)
        print(f"найдено в чате: {len(found)}, от владельца с {args.since:%d.%m}: {len(mine)}, новых: {len(new)}")
        print("по типам:", dict(kinds))
        print("по дням:", dict(days))
        print("заметок (альбом = одна):", len({m.grouped_id or m.id for m in new}))
        if args.list:
            for m in sorted(found, key=lambda m: m.id):
                f = m.fwd_from
                print("ROW " + json.dumps({
                    "id": m.id, "out": m.out, "action": bool(m.action), "date": m.date.isoformat(),
                    "group": m.grouped_id, "media": type(m.media).__name__ if m.media else None,
                    "known": m.id in known, "post": getattr(f, "channel_post", None) if f else None,
                    "channel": (m.forward.chat.username if m.forward and m.forward.chat else None) if f else None,
                    "name": m.file.name if m.file else None, "size": m.file.size if m.file else None,
                    "text": m.message or ""}, ensure_ascii=False))
        if not args.write:
            return
        if args.ids:
            only = {int(x) for x in args.ids.split(",")}
            new = [m for m in new if m.id in only]
            print("выбрано по номерам:", len(new))
        service = InboxService(db, Settings(db, cfg.default_tz),
                               ServiceConfig(cfg.data_dir / "media", cfg.inbox_rel, cfg.max_download_bytes),
                               MtprotoDownloader(client, {m.id: m for m in found}), Quiet())
        # недокачанное прошлым запуском (скрипт прервали)
        await service.recover()
        for m in new:
            await service.accept(to_aiogram(m, owner))
        await service.albums.flush()
        marks = ",".join("?" * len(new)) or "NULL"
        cur = await db.execute(
            f"SELECT m.status, COUNT(DISTINCT m.id) FROM inbox_messages m JOIN tg_updates u ON u.inbox_id = m.id "
            f"WHERE u.tg_message_id IN ({marks}) GROUP BY m.status", [m.id for m in new])
        print("записано:", {r[0]: r[1] for r in await cur.fetchall()})
    finally:
        await client.disconnect()
        await db.close()


if __name__ == "__main__":
    asyncio.run(main())
