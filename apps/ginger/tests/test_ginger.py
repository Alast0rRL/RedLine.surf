"""Приём сообщений, очередь redhead, очистка чата. Без сети."""
import asyncio
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest
from aiogram import Bot
from aiogram.types import Chat, Message, PhotoSize, Update, User
from redhead.inbox import queue as redhead_queue

from ginger.access import AccessMiddleware
from ginger.bot import command_of, create_dispatcher, moved_reply
from ginger.cleanup import cleanup_once
from ginger.db import DatabaseMissing, connect
from ginger.inbox.service import InboxService, ServiceConfig
from ginger.notify import TelegramNotifier
from ginger.settings_repo import Settings

OWNER = 111


def msg(message_id, **kw):
    return Message(message_id=message_id, date=kw.pop("date", datetime.now(timezone.utc)),
                   chat=Chat(id=OWNER, type="private"),
                   from_user=User(id=OWNER, is_bot=False, first_name="U"), **kw)


def photo(message_id, **kw):
    size = PhotoSize(file_id=f"p{message_id}", file_unique_id=f"u{message_id}", width=1, height=1, file_size=10)
    return msg(message_id, photo=[size], **kw)


class FakeDownloader:
    async def download(self, file_id, dest):
        dest.write_bytes(file_id.encode())


class FakeBot:
    def __init__(self):
        self.deleted = []

    async def set_message_reaction(self, *args):
        pass

    async def delete_messages(self, chat_id, ids):
        self.deleted.append((chat_id, ids))


@pytest.fixture
def bot():
    return FakeBot()


@pytest.fixture
def svc(db, tmp_path, bot):
    settings = Settings(db, "Asia/Yekaterinburg")
    return InboxService(db, settings, ServiceConfig(tmp_path / "media", "0. Inbox/Telegram"),
                        FakeDownloader(), TelegramNotifier(bot, settings, db))


async def test_text_photo_album_visible_to_redhead(db, svc, tmp_path):
    await svc.accept(msg(1, text="Купить молоко"))
    await svc.accept(photo(2))
    await svc.accept(photo(3, media_group_id="g"))
    await svc.accept(photo(4, media_group_id="g"))
    await svc.albums.flush()
    items = await redhead_queue.list_pending(db, 10)
    assert [len(i["attachments"]) for i in items] == [0, 1, 2]
    assert "Купить молоко" in items[0]["markdown"]
    for item in items:
        for att in item["attachments"]:
            path = await redhead_queue.attachment_path(db, att["id"])
            assert (tmp_path / "media" / path).is_file()


async def test_duplicate_ignored(db, svc):
    assert await svc.accept(msg(1, text="a"))
    assert not await svc.accept(msg(1, text="a"))
    assert len(await redhead_queue.list_pending(db, 10)) == 1


async def test_cleanup_deletes_delivered_once(db, svc, bot):
    await svc.accept(photo(5, media_group_id="g"))
    await svc.accept(photo(6, media_group_id="g"))
    await svc.albums.flush()
    handled = set()
    await cleanup_once(db, svc.notifier, handled)
    assert bot.deleted == []
    await redhead_queue.ack(db, [i["id"] for i in await redhead_queue.list_pending(db, 10)])
    await cleanup_once(db, svc.notifier, handled)
    await cleanup_once(db, svc.notifier, handled)
    assert bot.deleted == [(OWNER, [5, 6])]


async def test_stranger_rejected():
    called = []

    async def handler(event, data):
        called.append(data["event_from_user"].id)

    middleware = AccessMiddleware([OWNER])
    for uid in (999, OWNER):
        data = {"event_from_user": User(id=uid, is_bot=False, first_name="U"),
                "event_chat": Chat(id=uid, type="private")}
        await middleware(handler, None, data)
    assert called == [OWNER]


async def test_connect_refuses_missing_db(tmp_path):
    with pytest.raises(DatabaseMissing):
        await connect(tmp_path / "no.db")
    assert not (tmp_path / "no.db").exists()
    sqlite3.connect(tmp_path / "empty.db").close()
    with pytest.raises(DatabaseMissing):
        await connect(tmp_path / "empty.db")


async def test_cleanup_keeps_message_when_file_not_saved(db, svc, bot):
    svc.cfg.max_download_bytes = 1
    await svc.accept(photo(7))
    await redhead_queue.ack(db, [i["id"] for i in await redhead_queue.list_pending(db, 10)])
    await cleanup_once(db, svc.notifier, set())
    assert bot.deleted == []


async def test_forwarded_batch(db, svc):
    # владелец выделил много старых сообщений и переслал разом — обработчики идут параллельно
    await asyncio.gather(*(svc.accept(photo(i) if i % 2 else msg(i, text="одно и то же")) for i in range(10, 110)))
    items = await redhead_queue.list_pending(db, 200)
    assert len(items) == 100
    assert len({i["note_name"] for i in items}) == 100


async def test_cleanup_skips_messages_older_than_48h(db, svc, bot):
    await svc.accept(msg(20, text="старое", date=datetime.now(timezone.utc) - timedelta(days=3)))
    await svc.accept(msg(21, text="новое"))
    await redhead_queue.ack(db, [i["id"] for i in await redhead_queue.list_pending(db, 10)])
    await cleanup_once(db, svc.notifier, set())
    assert bot.deleted == [(OWNER, [21])]


def test_old_commands_are_not_notes():
    assert command_of(msg(1, text="/today")) == "/today"
    assert command_of(msg(2, text="💧 Вода")) == "💧 Вода"
    assert command_of(msg(3, text="/Sleep 23:00 07:00")) == "/sleep"
    assert command_of(msg(4, text="/note купить хлеб")) is None
    assert command_of(msg(5, text="Купить молоко")) is None
    assert command_of(photo(6, caption="/today")) is None
    assert "итоги" in moved_reply("/today")
    assert "Такой команды нет" in moved_reply("/zzz")


async def test_dispatcher_routes_command_away_from_inbox(svc, db, monkeypatch):
    answers = []

    async def answer(self, text, **kw):
        answers.append(text)

    monkeypatch.setattr(Message, "answer", answer)
    bot = Bot("1:test")
    dp = create_dispatcher([OWNER], svc)
    for i, text in enumerate(["/today", "💧 Вода", "просто мысль"], 30):
        await dp.feed_update(bot, Update(update_id=i, message=msg(i, text=text)))
    await bot.session.close()
    assert len(answers) == 2
    assert ["просто мысль" in n["markdown"] for n in await redhead_queue.list_pending(db, 10)] == [True]
