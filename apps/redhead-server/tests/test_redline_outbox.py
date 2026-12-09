"""Маршрутизация уведомлений в Redline (SPEC 0.36): Outbox всегда шлёт в Redline,
цикл напоминаний умеет слать и отмечать отправку, тихая запись в ленту."""
from __future__ import annotations

from datetime import datetime, timezone

from redhead.bot.reminder_loop import reminder_tick
from redhead.redline.feed import RedlineFeed
from redhead.redline.outbox import Outbox
from redhead.redline.service import RedlineService
from redhead.reminders.service import ReminderService
from redhead.settings_repo import Settings


class _FakeAuth:
    async def check(self, token: str):
        return "ok"

    async def close(self):
        return None


class _FakePusher:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    async def send(self, item_id: int, text: str, section: str | None = None) -> None:
        self.calls.append({"item_id": item_id, "text": text, "section": section})

    async def close(self):
        return None


async def _make_service(db, settings: Settings):
    feed = RedlineFeed(db, settings.lock)
    pusher = _FakePusher()
    service = RedlineService(feed, _FakeAuth(), pusher, dialog=None, settings=settings)  # type: ignore[arg-type]
    return service, feed, pusher


async def test_outbox_targets_always_redline(db) -> None:
    settings = Settings(db, "UTC")
    service, _feed, _pusher = await _make_service(db, settings)
    outbox = Outbox(settings, service)

    assert await outbox.targets() == (False, True)
    await settings.set("notify_channel", "tg")  # настройка больше ни на что не влияет
    assert await outbox.targets() == (False, True)


async def test_outbox_without_redline_is_nowhere(db) -> None:
    settings = Settings(db, "UTC")
    outbox = Outbox(settings, None)
    assert await outbox.targets() == (False, False)


async def test_reminder_tick_redline_only_marks_sent(db) -> None:
    settings = Settings(db, "Europe/Moscow")
    await settings.set("tz", "Europe/Moscow")
    # Фиксированное время: 09:00 МСК (воскресенье), напоминание на 09:00 уже наступило
    t0 = datetime(2026, 11, 1, 6, 0, tzinfo=timezone.utc)
    clock = lambda: t0
    reminders = ReminderService(db, settings, clock)
    rem = await reminders.create("water", "Выпей воды", ["09:00"], "1234567")
    assert rem.id > 0
    service, feed, pusher = await _make_service(db, settings)
    outbox = Outbox(settings, service)

    sent = await reminder_tick(reminders, outbox=outbox)

    assert sent == 1
    # В Redline есть уведомление
    assert len(pusher.calls) == 1
    text = pusher.calls[0]["text"]
    assert "вода" in text.lower() or "💧" in text
    assert pusher.calls[0]["section"] == "water"  # нажатие откроет воду
    # В ленте появилась запись
    items = await feed.list(0, 10)
    assert any(it["kind"] == "reminder" for it in items)
    # Повторный tick не должен слать второй push
    await reminder_tick(reminders, outbox=outbox)
    assert len(pusher.calls) == 1


async def test_outbox_record_and_monitor_notify(db) -> None:
    settings = Settings(db, "UTC")
    service, feed, pusher = await _make_service(db, settings)
    outbox = Outbox(settings, service)

    assert await outbox.monitor_notify() is True  # по умолчанию «on»
    await settings.set("monitor_notify", "off")
    assert await outbox.monitor_notify() is False
    await settings.set("monitor_notify", "что-то")
    assert await outbox.monitor_notify() is True  # всё, кроме "off", — да

    assert await outbox.record("monitor", "тихо") is True
    assert pusher.calls == []  # без push
    assert [x["text"] for x in await feed.list_kind("monitor")] == ["тихо"]
    assert await Outbox(settings, None).record("monitor", "x") is False
