"""Утреннее приветствие без модели (SPEC 0.24): порядок блоков, нет города, нет токена, план внутри."""
from datetime import date

import pytest

from redhead.bot.plan_loop import plan_tick
from redhead.gtasks import Task
from redhead.plans.greeting import (HELLO_DAY, HELLO_NIGHT, NO_SLEEP_LINE, NO_TASKS_LINE, NO_WEATHER_LINE,
                                 PLAN_HEADER, compose_morning, tasks_lines)
from redhead.plans.morning import Morning
from redhead.plans.service import PlanService
from redhead.settings_repo import Settings
from redhead.weather import Weather
from tests.support import OWNER, TODAY, TOMORROW, TZ, Clock, FakeOutbox, at

WEATHER = Weather(-2.4, 5.0, 70, 3.5, 61, 18.2, "Москва")
TASKS = [Task("Сдать отчёт", None, True), Task("Купить хлеб", None)]  # дата просрочки задана в тесте ниже


def test_tasks_lines():
    assert tasks_lines(None) == [NO_TASKS_LINE]
    assert tasks_lines([]) == ["📋 Задач на сегодня нет"]
    lines = tasks_lines([Task("Сдать отчёт", date(2026, 11, 16), True),
                         Task("Купить хлеб", date(2026, 11, 18))])
    assert lines == ["📋 Задачи на сегодня:", "• Сдать отчёт (просрочено 16.11)", "• Купить хлеб"]


def test_block_order():
    """Порядок, который набросал владелец: привет, место, погода / сон / задачи / вчера / неделя / план."""
    m = Morning("😴 Сон: 7 ч", ["Вчера, 20.11:", "🍽 1"], ["За неделю:", "💧 2"])
    text = compose_morning(m, WEATHER, [Task("Купить хлеб", None)], False, "план")
    assert text.split("\n") == [HELLO_DAY, WEATHER.line(), "", "😴 Сон: 7 ч", "",
                                 "📋 Задачи на сегодня:", "• Купить хлеб", "",
                                 "Вчера, 20.11:", "🍽 1", "", "За неделю:", "💧 2", "",
                                 PLAN_HEADER, "план"]
    no_sleep = compose_morning(Morning(None), None, None, True)
    assert no_sleep.split("\n") == [HELLO_NIGHT, NO_WEATHER_LINE, "", NO_SLEEP_LINE, "", NO_TASKS_LINE]


@pytest.fixture
async def env(db):
    settings = Settings(db, TZ)
    clock = Clock(at(12))
    state = {"weather": WEATHER, "tasks": TASKS, "weather_calls": 0, "morning_error": False}

    async def morning(day):
        if state["morning_error"]:
            raise RuntimeError("сводка упала")
        return Morning(None, [f"сводка {day.isoformat()}"])

    async def weather():
        state["weather_calls"] += 1
        return state["weather"]

    async def tasks(tz):
        return state["tasks"]

    svc = PlanService(db, settings, clock, morning=morning, weather=weather, tasks=tasks)
    return svc, clock, FakeOutbox(), state


async def test_morning_all_blocks_with_plan(env):
    svc, clock, bot, state = env
    await svc.save(TOMORROW, "План из кайдзена")
    clock.t = at(7, 30, TOMORROW)
    assert await plan_tick(
        svc, bot) == 1
    text = bot.texts[0]
    assert text.startswith(HELLO_DAY)
    assert WEATHER.line() in text
    assert "📋 Задачи на сегодня:" in text and "• Купить хлеб" in text
    assert f"сводка {TOMORROW.isoformat()}" in text
    assert text.endswith(f"{PLAN_HEADER}\nПлан из кайдзена")
    assert "Плана на сегодня нет" not in text
    assert (await svc.get(TOMORROW))["sent_at"] is not None  # план не придёт второй раз
    clock.go(minutes=5)
    assert await plan_tick(
        svc, bot) == 0


async def test_no_city_and_empty_tasks(env):
    svc, clock, bot, state = env
    state["weather"] = None
    state["tasks"] = []
    clock.t = at(7, 30, TOMORROW)
    await plan_tick(svc, bot)
    assert NO_WEATHER_LINE in bot.texts[0]
    assert "📋 Задач на сегодня нет" in bot.texts[0]


async def test_no_tasks_token(env):
    svc, clock, bot, state = env
    state["tasks"] = None
    clock.t = at(7, 30, TOMORROW)
    await plan_tick(svc, bot)
    assert NO_TASKS_LINE in bot.texts[0]


async def test_night_shift_evening_hello(env):
    svc, clock, bot, state = env
    await svc.settings.set("vahta", "1")
    await svc.settings.set("vahta_shift", "night")
    clock.t = at(18, 0, TOMORROW)
    await plan_tick(svc, bot)
    assert bot.texts[0].startswith(HELLO_NIGHT)


async def test_late_plan_added_without_repeating_summary(env):
    svc, clock, bot, _ = env
    clock.t = at(7, 30, TOMORROW)
    assert await plan_tick(
        svc, bot) == 1
    await svc.save(TOMORROW, "Поздний план")
    clock.t = at(8, 0, TOMORROW)
    assert await plan_tick(
        svc, bot) == 1
    assert bot.texts[1] == f"{PLAN_HEADER}\nПоздний план"
    assert "сводка" not in bot.texts[1]


async def test_mark_sent_keeps_newer_plan(env):
    """Гонка: новый POST /plan пришёл, пока старый текст уже был в пути."""
    svc, clock, _, _ = env
    clock.t = at(7, 30, TOMORROW)
    await svc.save(TOMORROW, "старый план")
    (item,) = await svc.due()
    assert item.with_plan and item.plan_text == "старый план"
    await svc.save(TOMORROW, "новый план")
    await svc.mark_sent(item)
    row = await svc.get(TOMORROW)
    assert row["text"] == "новый план" and row["sent_at"] is None
    (late,) = await svc.due()
    assert "новый план" in late.text and late.plan_text == "новый план"


async def test_pending_morning_cached_until_mark_sent(env):
    """Telegram/БД недоступны: повторные проходы не дёргают сеть и не меняют текст."""
    svc, clock, bot, state = env
    clock.t = at(7, 30, TOMORROW)

    bot.fail = True
    assert await plan_tick(svc, bot) == 0
    (first,) = await svc.due()
    assert state["weather_calls"] == 1
    assert await plan_tick(svc, bot) == 0
    assert (await svc.due()) == [first]
    assert state["weather_calls"] == 1

    bot.fail = False
    assert await plan_tick(svc, bot) == 1
    assert bot.texts == [first.text] and state["weather_calls"] == 1
    assert await svc.due() == []  # после mark_sent кэш сброшен


async def test_plan_change_invalidates_cached_morning(env):
    svc, clock, bot, state = env
    bot.fail = True
    clock.t = at(7, 30, TOMORROW)
    await svc.save(TOMORROW, "старый план")
    await plan_tick(svc, bot)
    assert state["weather_calls"] == 1
    await svc.save(TOMORROW, "новый план")
    (item,) = await svc.due()
    assert state["weather_calls"] == 2
    assert item.plan_text == "новый план" and "новый план" in item.text


async def test_morning_error_keeps_weather_tasks_and_kaizen(env):
    """Упала сводка: короткое приветствие всё равно уходит и не глушит кайдзен."""
    svc, clock, _, state = env
    state["morning_error"] = True
    clock.t = at(22, 0)
    await svc.save(TODAY, "план")
    out = await svc.due()
    # tasks_2100 — список «Конец дня» (SPEC 0.30): в 22:00 его двухчасовое окно ещё открыто
    assert [o.kind for o in out] == ["morning", "tasks_2100", "kaizen"]
    assert out[0].text.startswith(HELLO_DAY)
    assert WEATHER.line() in out[0].text and "• Купить хлеб" in out[0].text
    assert "сводка" not in out[0].text


async def test_compose_error_uses_minimal_greeting(env, monkeypatch):
    """Сборка со сводкой упала — уходит то же сообщение без сна и итогов."""
    real = compose_morning

    def boom(morning, *args, **kwargs):
        if morning is not None:
            raise RuntimeError("сборка упала")
        return real(morning, *args, **kwargs)

    monkeypatch.setattr("redhead.plans.service.compose_morning", boom)
    svc, clock, _, _ = env
    clock.t = at(7, 30, TOMORROW)
    (item,) = await svc.due()
    assert item.text.startswith(HELLO_DAY)
    assert WEATHER.line() in item.text and "• Купить хлеб" in item.text
    assert "сводка" not in item.text
