"""SPEC 0.30: списки задач после обеда и в конце дня."""
from datetime import timedelta

import pytest

from redhead.bot.plan_loop import plan_tick
from redhead.gtasks import Task
from redhead.plans.greeting import NO_TASKS_LINE
from redhead.plans.service import PlanService
from redhead.settings_repo import Settings
from tests.support import OWNER, TODAY, TOMORROW, TZ, Clock, FakeOutbox, at

YESTERDAY = TODAY - timedelta(days=1)


@pytest.fixture
async def env(db):
    state = {"tasks": [Task("Старая", YESTERDAY, True), Task("Сегодняшняя", TODAY)]}

    async def tasks(tz):
        return state["tasks"]

    settings = Settings(db, TZ)
    clock = Clock(at(12))
    svc = PlanService(db, settings, clock, tasks=tasks)
    await svc.save(TOMORROW, "план")  # чтобы вечером не мешал «КАЙДЗЕН»

    async def tick(hh, mm=0, bot=None, service=None):
        clock.t = at(hh, mm)
        bot = bot or FakeOutbox()
        await plan_tick(service or svc, bot)
        return bot.texts

    return tick, settings, state, lambda: PlanService(db, settings, clock, tasks=tasks)


async def test_home_lists_at_14_and_21_once(env):
    tick, _, _, restarted = env
    assert await tick(13, 59) == []
    assert await tick(14) == ["📋 После обеда, задачи:\n• Старая (просрочено 01.11)\n• Сегодняшняя"]
    assert await tick(14, 1) == []
    assert await tick(14, 2, service=restarted()) == []           # после перезапуска без дубля
    assert (await tick(21))[0].startswith("📋 Конец дня, задачи:")


async def test_day_shift_lists_at_13_and_20(env):
    tick, settings, _, _ = env
    await settings.set("vahta", "1")
    assert await tick(12, 59) == []
    assert (await tick(13))[0].startswith("📋 После обеда")
    assert await tick(15) == []                                   # домашних 14:00 на вахте нет
    assert (await tick(20))[0].startswith("📋 Конец дня")


async def test_night_shift_lists_at_1_and_6(env):
    tick, settings, _, _ = env
    await settings.set("vahta", "1")
    await settings.set("vahta_shift", "night")
    assert await tick(0, 59) == []
    # Смена началась 01.11: её задачи в ночь на 02.11 ещё не просрочены
    assert await tick(1) == ["📋 После обеда, задачи:\n• Старая\n• Сегодняшняя"]
    assert await tick(5, 59) == []
    assert await tick(6) == ["📋 Конец дня, задачи:\n• Старая\n• Сегодняшняя"]
    # Перешёл на дневную смену: вечерний список того же числа всё равно придёт
    await settings.set("vahta_shift", "day")
    assert (await tick(20))[0].startswith("📋 Конец дня")


async def test_empty_list_and_missed_window(env):
    tick, _, state, _ = env
    assert await tick(16) == []                                   # опоздали на 2 часа — не шлём
    state["tasks"] = []
    assert await tick(21) == ["📋 Конец дня: задач не осталось"]


async def test_google_failure_retries_then_reports(env):
    tick, _, state, _ = env
    saved, state["tasks"] = state["tasks"], None
    assert await tick(14) == []                                   # сбой — ждём
    state["tasks"] = saved
    assert (await tick(14, 5))[0].startswith("📋 После обеда")
    state["tasks"] = None
    assert await tick(21, 14) == []
    assert await tick(21, 15) == [NO_TASKS_LINE]


async def test_telegram_failure_is_retried(env):
    tick, _, _, _ = env
    broken = FakeOutbox()
    broken.fail = True
    assert await tick(14, bot=broken) == []
    assert (await tick(14, 1))[0].startswith("📋 После обеда")
