"""Мут напоминаний: тишина до конца дня/бессрочно, глушит только напоминания."""
from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from redhead.bot.reminder_loop import reminder_tick
from redhead.bot.vahta_loop import vahta_tick
from redhead.mute import (
    day_end,
    is_muted,
    mute_day,
    mute_forever,
    mute_until,
    status_text,
    unmute,
)
from redhead.redline.dialog import RedlineDialog
from redhead.redline.meal_prompt import MealPrompt
from redhead.reminders.service import ReminderService
from redhead.settings_repo import Settings
from redhead.vahta.service import VahtaService

# Воскресенье 01.11.2026, 06:00 UTC = 09:00 по Москве (Etc/GMT-3 = UTC+3)
T0 = datetime(2026, 11, 1, 6, 0, tzinfo=timezone.utc)
# 23:00 по Екатеринбургу (UTC+5) = 18:00 UTC
NIGHT_2300 = datetime(2026, 11, 1, 18, 0, tzinfo=timezone.utc)
# 08:00 по Екатеринбургу = 03:00 UTC
NIGHT_0800 = datetime(2026, 11, 1, 3, 0, tzinfo=timezone.utc)
# 12:00 по Екатеринбургу = 07:00 UTC
NIGHT_1200 = datetime(2026, 11, 1, 7, 0, tzinfo=timezone.utc)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def utc_yek(h, m=0, day=1):
    """Локальное время Екатеринбурга (UTC+5) -> UTC."""
    return datetime(2026, 11, day, h - 5, m, tzinfo=timezone.utc)


# ------------------------------------------------------------------ day_end


def test_day_end_normal_midnight():
    tz = ZoneInfo("Etc/GMT-3")  # UTC+3
    # 15:00 локально -> ближайшая полночь (начало следующего дня) = 21:00 UTC предыдущего дня? wait
    # 15:00 local UTC+3 => 12:00 UTC. Next local midnight is 00:00 next day local => 21:00 UTC same day.
    now = datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)  # 15:00 МСК
    end = day_end(now, tz, night_shift=False)
    assert end == datetime(2026, 11, 1, 21, 0, tzinfo=timezone.utc)
    assert end.astimezone(tz).strftime("%H:%M %d.%m") == "00:00 02.11"


def test_day_end_night_shift():
    tz = ZoneInfo("Asia/Yekaterinburg")  # UTC+5
    # 23:00 локально -> 10:00 завтра
    end = day_end(NIGHT_2300, tz, night_shift=True)
    assert end == utc_yek(10, 0, day=2)
    # 08:00 локально -> 10:00 сегодня
    end = day_end(NIGHT_0800, tz, night_shift=True)
    assert end == utc_yek(10, 0, day=1)
    # 12:00 локально -> 10:00 завтра
    end = day_end(NIGHT_1200, tz, night_shift=True)
    assert end == utc_yek(10, 0, day=2)


# ------------------------------------------------------------------ mute state


@pytest.fixture
async def settings(db):
    return Settings(db, "Etc/GMT-3")


async def test_mute_day_and_unmute(settings):
    now = datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)  # 15:00 МСК
    until = await mute_day(settings, now=now)
    assert until == datetime(2026, 11, 1, 21, 0, tzinfo=timezone.utc)
    assert await is_muted(settings, now=now)
    assert await mute_until(settings, now=now) == until
    assert await unmute(settings) is True
    assert await is_muted(settings, now=now) is False
    assert await unmute(settings) is False


async def test_mute_forever(settings):
    await mute_forever(settings)
    assert await mute_until(settings) == "forever"
    assert await is_muted(settings) is True
    assert "бессрочно" in await status_text(settings)


async def test_mute_expired(settings):
    await settings.set("mute_until", "2020-01-01T00:00:00+00:00")
    assert await is_muted(settings, now=T0) is False
    # истёкший ключ удалён
    assert await settings.get("mute_until") is None


async def test_status_text(settings):
    assert await status_text(settings, now=T0) == "🔔 Напоминания включены"
    await mute_forever(settings)
    assert await status_text(settings, now=T0) == "🔕 Напоминания выключены бессрочно"
    await unmute(settings)
    now = datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)  # 15:00 МСК
    await mute_day(settings, now=now)
    # до обычной полуночи — формулировка "до конца дня"
    assert await status_text(settings, now=now) == "🔕 Напоминания выключены до конца дня"


# ------------------------------------------------------------------ глушение отправки


class Outbox:
    def __init__(self):
        self.sent: list[dict] = []

    async def redline(self, kind, text, section=None, actions=None, image=None):
        self.sent.append({"kind": kind, "text": text, "section": section, "actions": actions})
        return True


async def test_reminder_tick_muted_sends_nothing(db):
    settings = Settings(db, "Etc/GMT-3")
    clock = Clock(T0)
    svc = ReminderService(db, settings, clock)
    await svc.create("water", "", ["09:00"], "1234567")
    await mute_forever(settings)

    outbox = Outbox()
    sent = await reminder_tick(svc, outbox)
    assert sent == 0
    assert outbox.sent == []

    # срабатывание закрыто как без ответа
    events = await svc.day_events(T0.date())
    # day_events по локальной дате; напоминание на 09:00 МСК 01.11
    ev = events[0][0]
    assert ev.status == "missed"
    assert ev.sends == 0


async def test_vahta_tick_muted_sends_nothing(db):
    settings = Settings(db, "Etc/GMT-3")
    # 08:30 местного вахты (UTC+5) = 03:30 UTC, дедлайн завтрака
    clock = Clock(utc_yek(8, 30))
    svc = VahtaService(db, settings, clock)
    await svc.enable()
    await mute_forever(settings)

    outbox = Outbox()
    sent = await vahta_tick(svc, outbox)
    assert sent == 0
    assert outbox.sent == []

    # проверка закрыта (expired), а не висит открытой
    cur = await db.execute("SELECT status FROM vahta_checks")
    rows = await cur.fetchall()
    assert rows
    assert all(r["status"] == "expired" for r in rows)


async def test_meal_prompt_push_due_muted(db):
    # минимальный набор для MealPrompt: food/settings/vahta
    from redhead.food.base import FoodBase, seed_foods
    from redhead.food.estimate import FoodEstimator
    from redhead.food.service import FoodService

    class FakeLLM:
        configured = False

        async def ask_json(self, system, user, model_cls):
            return None

    base = FoodBase(db)
    await seed_foods(db)
    settings = Settings(db, "Etc/GMT-3")
    clock = Clock(T0)
    food = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    prompt = MealPrompt(food, settings, VahtaService(db, settings, clock))

    # без мута в окне завтрака push должен появиться
    assert await prompt.push_due() is not None

    # сбросим отметку push и включим мут
    await settings.delete("meal_prompt_state")
    await mute_forever(settings)
    assert await prompt.push_due() is None


# ------------------------------------------------------------------ команды/кнопки диалога


@pytest.fixture
async def dialog(db):
    from redhead.food.base import FoodBase, seed_foods
    from redhead.food.estimate import FoodEstimator
    from redhead.food.service import FoodService

    class FakeLLM:
        configured = False

        async def ask_json(self, system, user, model_cls):
            return None

    base = FoodBase(db)
    await seed_foods(db)
    settings = Settings(db, "Etc/GMT-3")
    clock = Clock(T0)  # 09:00 МСК
    food = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    reminders = ReminderService(db, settings, clock)
    vahta = VahtaService(db, settings, clock)
    return RedlineDialog(food=food, chat_id=1, reminders=reminders, vahta=vahta), settings, clock


async def test_dialog_mute_day_and_unmute(dialog):
    dlg, settings, clock = dialog
    r = await dlg.reply("мут день")
    assert r.text == "🔕 Не напоминаю до конца дня"
    assert r.actions == [{"label": "🔔 Включить", "action": "mu:off"}]
    assert await is_muted(settings, now=clock())

    r = await dlg.reply("размут")
    assert r.text == "🔔 Снова напоминаю"
    assert r.actions == [{"label": "🔕 До конца дня", "action": "mu:day"},
                         {"label": "🔕 Бессрочно", "action": "mu:forever"}]


async def test_dialog_mute_action_forever(dialog):
    dlg, settings, clock = dialog
    r = await dlg.handle_action("mu:forever")
    assert r is not None
    assert "пока не включите" in r.text
    assert await is_muted(settings, now=clock()) is True


async def test_mute_block(settings):
    from redhead.mute import mute_block
    now = datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)
    assert await mute_block(settings, now) == {"state": "on", "label": "Включены"}
    await mute_day(settings, now=now)
    assert await mute_block(settings, now) == {"state": "day", "label": "до конца дня"}
    await mute_forever(settings)
    assert await mute_block(settings, now) == {"state": "forever", "label": "Выключены"}
