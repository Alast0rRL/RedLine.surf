"""Окно «пора внести еду» на экране RedHead (владелец, 09.12.2026): mari/redline/meal_prompt.py."""
from __future__ import annotations

from datetime import timedelta

from redhead.redline.meal_prompt import PROMPT_AT_VAHTA, MealPrompt, vahta_slots
from redhead.vahta.service import VahtaService
from tests.test_redline import MATRIX_H, T0, food_env, redline_client  # noqa: F401 — фикстуры

# T0 — 01.11.2026 08:30 по Екатеринбургу: идёт окно завтрака (показ с 8:00)


async def _prompt(db, food, settings, clock) -> MealPrompt:
    return MealPrompt(food, settings, VahtaService(db, settings, clock))


async def test_breakfast_due_at_home(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    due = await p.current()
    assert due is not None and due.slot.key == "h_breakfast"
    assert due.to_json()["name"] == "Завтрак" and due.to_json()["day"] == "2026-11-01"
    clock.t = T0 - timedelta(minutes=45)  # 7:45 — ещё рано
    assert await p.current() is None


async def test_eaten_hides_window(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    await food.create_meal(111, "гречка 150 г", after_meal=True)
    assert await p.current() is None


async def test_snooze_15_minutes(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    assert await p.snooze("h_breakfast", "2026-11-01") is not None
    assert await p.current() is None
    clock.t = T0 + timedelta(minutes=16)
    assert (await p.current()).slot.key == "h_breakfast"
    # ответ на приём, который не висит, — отказ
    assert await p.snooze("h_lunch", "2026-11-01") is None


async def test_skip_until_next_meal(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    assert await p.skip("h_breakfast", "2026-11-01")
    assert await p.current() is None
    clock.t = T0 + timedelta(hours=5)  # 13:30 — обед
    assert (await p.current()).slot.key == "h_lunch"


async def test_push_once_per_show(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    assert (await p.push_due()).slot.key == "h_breakfast"
    assert await p.push_due() is None
    await p.snooze("h_breakfast", "2026-11-01")
    assert await p.push_due() is None  # спрятано
    clock.t = T0 + timedelta(minutes=16)
    assert await p.push_due() is not None  # снова показали после «Позже»
    assert await p.push_due() is None


async def test_no_push_on_vahta(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    vahta = VahtaService(db, settings, clock)
    await vahta.enable()
    p = MealPrompt(food, settings, vahta)
    assert await p.push_due() is None


async def test_push_loop_sends_meal_section(db, food_env):  # noqa: F811
    """Push окна еды уходит с section=meal (липкое уведомление на Android)."""
    import asyncio

    import pytest

    from redhead.redline.meal_prompt import meal_prompt_loop

    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    sent: list[tuple[str, str | None]] = []
    done = asyncio.Event()

    class Out:
        async def targets(self):
            return False, True

        async def redline(self, kind, text, section=None, actions=None, image=None):
            sent.append((kind, section))
            done.set()

    task = asyncio.create_task(meal_prompt_loop(p, Out()))
    await asyncio.wait_for(done.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert sent == [("food", "meal")]


def test_vahta_slots_cover_prompt_times():
    for shift in ("day", "night"):
        for slot in vahta_slots(shift):
            assert slot.key in PROMPT_AT_VAHTA


async def test_api_dashboard_and_buttons(redline_client):  # noqa: F811
    c = redline_client
    r = await c.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    due = (await r.json())["meal_due"]
    assert due["key"] == "h_breakfast" and due["name"] == "Завтрак"
    body = {"key": due["key"], "day": due["day"]}
    r = await c.post("/api/v1/redline/meal/snooze", json=body, headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["until"]
    r = await c.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert (await r.json())["meal_due"] is None
    r = await c.post("/api/v1/redline/meal/skip", json=body, headers=MATRIX_H)
    assert r.status == 200
    r = await c.post("/api/v1/redline/meal/skip", json={"key": "x"}, headers=MATRIX_H)
    assert r.status == 400
    r = await c.post("/api/v1/redline/meal/skip", json=body)  # без токена Matrix
    assert r.status == 401


async def test_push_repeats_until_answer(db, food_env):  # noqa: F811
    """Дома еда напоминает каждые 30 минут до записи, «Не ел» или конца приёма (владелец, 31.12.2026)."""
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    assert await p.push_due() is not None
    clock.t += timedelta(minutes=29)
    assert await p.push_due() is None
    clock.t += timedelta(minutes=1)
    assert await p.push_due() is not None
    await food.create_meal(111, "съел гречку 150 г", after_meal=True)
    clock.t += timedelta(minutes=30)
    assert await p.push_due() is None


async def test_push_skip_and_night_stop_repeats(db, food_env):  # noqa: F811
    from zoneinfo import ZoneInfo
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    assert await p.push_due() is not None
    await p.skip("h_breakfast", "2026-11-01")
    clock.t += timedelta(minutes=31)
    assert await p.push_due() is None
    tz = ZoneInfo(await settings.tz())
    seen = []
    clock.t = clock.t.astimezone(tz).replace(hour=19, minute=0)
    for _ in range(12 * 6):  # ужин и вся ночь до 7:00
        if await p.push_due() is not None:
            seen.append(clock.t.astimezone(tz).strftime("%H:%M"))
        clock.t += timedelta(minutes=10)
    assert seen[0] == "19:00" and seen[-1] == "22:30" and len(seen) == 8


async def test_nag_tells_phone_when_answered(db, food_env):  # noqa: F811
    """Телефон вибрирует, пока здесь true: ответ, «Позже», отложенное и мут — сразу false."""
    from redhead.mute import mute_forever, unmute
    from redhead.redline.nag import waiting
    from redhead.reminders.service import ReminderService
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    vahta = p.vahta
    rem = ReminderService(db, settings, clock)
    await rem.create("water", "", ["8:35"], "1234567")
    assert await waiting(settings, p, vahta) == {"water": False, "meal": True}
    await p.snooze("h_breakfast", "2026-11-01")
    clock.t = T0 + timedelta(minutes=6)
    (out,) = await rem.due()
    await rem.mark_sent(out.event.id, None)
    assert await waiting(settings, p, vahta) == {"water": True, "meal": False}
    await mute_forever(settings)
    assert await waiting(settings, p, vahta) == {"water": False, "meal": False}
    await unmute(settings)
    await rem.answer(out.event.id, "snooze")
    assert await waiting(settings, p, vahta) == {"water": False, "meal": False}


async def test_nag_on_vahta(db, food_env):  # noqa: F811
    from redhead.redline.nag import waiting
    food, settings, clock = food_env
    p = await _prompt(db, food, settings, clock)
    await p.vahta.enable()
    await db.execute("INSERT INTO vahta_checks(local_date, meal, status, created_at) VALUES ('2026-11-01', 'lunch', 'open', 'x')")
    assert await waiting(settings, p, p.vahta) == {"water": False, "meal": True}
    await db.execute("UPDATE vahta_checks SET status = 'eaten'")
    assert await waiting(settings, p, p.vahta) == {"water": False, "meal": False}


async def test_nag_api(redline_client):  # noqa: F811
    r = await redline_client.get("/api/v1/redline/nag", headers=MATRIX_H)
    assert r.status == 200 and set(await r.json()) == {"water", "meal"}
    assert (await redline_client.get("/api/v1/redline/nag")).status == 401
