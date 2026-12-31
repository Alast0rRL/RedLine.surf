"""Утренняя сводка (SPEC «Изменения 0.18»): текст (сон, еда, активность) и расписание —
перед планом, один раз, сон досылается позже. Еда и показатели — заглушки, часы подменены."""
from datetime import date, timedelta

import pytest

from redhead.bot.plan_loop import plan_tick
from redhead.food.calc import Norms, Nutrients
from redhead.food.service import DaySummary
from redhead.plans.greeting import PLAN_HEADER
from redhead.plans.morning import Morning, build_morning, sleep_followup, sleep_text, week_lines
from redhead.plans.service import NO_PLAN_TEXT, PlanService
from redhead.settings_repo import Settings
from tests.support import OWNER, TODAY, TOMORROW, TZ, Clock, FakeOutbox, at

YESTERDAY = TODAY - timedelta(days=1)
NBSP = " "


class FakeFood:
    """FoodService.summary: за любой день — заданные итоги."""

    def __init__(self, kcal=0, drafts=0, water=0, norms=True):
        self.kcal, self.drafts, self.water, self.norms = kcal, drafts, water, norms

    async def summary(self, day):
        return DaySummary(day, Nutrients(self.kcal, 120, 80, 250), Nutrients(self.drafts, 0, 0, 0),
                          self.water, 2500, Norms(2195, 150, 70, 240) if self.norms else None)


class FakeHex:
    """HexService.days: показатели из словаря {дата: {ключ: значение}}."""

    def __init__(self, data=None, nights=None):
        self.data, self.nights = data or {}, nights or {}

    async def sleep_days(self, start, end):
        return {d: dict(n) for d, n in self.nights.items() if start <= d <= end}

    async def days(self, start, end):
        return {d: m for d, m in self.data.items() if start <= d <= end and m}


# ------------------------------------------------------------------ текст
def test_sleep_text_over_midnight_and_norm():
    assert sleep_text({}) is None
    assert sleep_text({"sleep_start": 40, "sleep_end": 480}) == "😴 Сон: 7 ч 20 мин (00:40–08:00) ✅ в норме"
    assert "меньше нормы" in sleep_text({"sleep_start": 23 * 60 + 30, "sleep_end": 5 * 60})  # 5 ч 30 мин
    assert sleep_text({"sleep_start": 22 * 60, "sleep_end": 8 * 60}).startswith("😴 Сон: 10 ч (22:00–08:00) больше")


async def test_full_summary():
    hexes = FakeHex({TODAY: {"sleep_start": 40, "sleep_end": 480}})
    m = await build_morning(FakeFood(kcal=2450, drafts=100, water=1800), hexes, TODAY)
    assert m.has_sleep
    assert m.sleep == "😴 Сон: 7 ч 20 мин (00:40–08:00) ✅ в норме"
    assert m.yesterday == [
        "Вчера, 01.11:",
        f"🍽 2{NBSP}450 из 2{NBSP}195 ккал ⚠️ перебор 255 (+100 не подтверждено)",
        f"💧 1{NBSP}800 из 2{NBSP}500 мл",
    ]
    # Неделя: 7 одинаковых дней — 17 150 против 2195 × 7 = 15 365
    assert m.week == [
        "За неделю:",
        f"🍽 17{NBSP}150 из 15{NBSP}365 ккал ⚠️ перебор 1{NBSP}785 · в среднем 2{NBSP}450 в день",
        f"💧 в среднем 1{NBSP}800 из 2{NBSP}500 мл в день",
    ]


async def test_summary_without_data():
    m = await build_morning(FakeFood(), FakeHex(), TODAY)
    assert not m.has_sleep and m.sleep is None
    assert "🍽 ничего не записано" in m.yesterday
    assert "🍽 записей о еде нет" in m.week
    assert "💧 записей о воде нет" in m.week


def test_week_water_is_average_over_recorded_days():
    """SPEC 0.29: среднее мл по дням с записями о воде, пустые дни его не занижают."""
    waters = [0, 3000, 0, 2000, 1000, 0, 2200]
    days = [DaySummary(YESTERDAY - timedelta(days=6 - i), Nutrients(0, 0, 0, 0), Nutrients(0, 0, 0, 0), ml, 2500, None)
            for i, ml in enumerate(waters)]
    assert week_lines(days)[-1] == f"💧 в среднем 2{NBSP}050 из 2{NBSP}500 мл в день"  # 8200 / 4


async def test_summary_under_norm_and_no_norm():
    m = await build_morning(FakeFood(kcal=1800, water=2600), FakeHex(), TODAY)
    assert m.yesterday[1:] == [f"🍽 1{NBSP}800 из 2{NBSP}195 ккал ✅", f"💧 2{NBSP}600 из 2{NBSP}500 мл ✅"]
    assert m.week[2] == f"💧 в среднем 2{NBSP}600 из 2{NBSP}500 мл в день ✅"
    m = await build_morning(FakeFood(kcal=1800, norms=False), FakeHex(), TODAY)
    assert m.yesterday[1] == f"🍽 1{NBSP}800 ккал (норма не посчитана — профиль в /settings)"
    assert m.week[1] == f"🍽 12{NBSP}600 ккал · в среднем 1{NBSP}800 в день"


async def test_sleep_followup():
    assert await sleep_followup(FakeHex(), TODAY) is None
    line = await sleep_followup(FakeHex({TODAY: {"sleep_start": 0, "sleep_end": 420}}), TODAY)
    assert line == "😴 Сон: 7 ч (00:00–07:00) ✅ в норме"


async def test_sleep_quality_line():
    """Оценка и глубокий сон рядом с обычным; длительность — без пробуждений."""
    def night(deep, score=80):
        return {"minutes": 430, "quality": {"deep": deep, "light": 200, "rem": 90, "awake": 10, "score": score}}

    metrics = {TODAY: {"sleep_start": 40, "sleep_end": 480}}
    past = {TODAY - timedelta(days=i): night(65) for i in range(1, 6)}
    text = await sleep_followup(FakeHex(metrics, {**past, TODAY: night(80, 82)}), TODAY)
    assert text == ("😴 Сон: 7 ч 10 мин (00:40–08:00) ✅ в норме\n"
                    "✨ Качество: 82 из 100 · глубокий сон 1 ч 20 мин, обычно 1 ч 05 мин")
    # сравнивать не с чем, оценки нет
    text = await sleep_followup(FakeHex(metrics, {TODAY: night(80, None)}), TODAY)
    assert text.endswith("✨ Качество: глубокий сон 1 ч 20 мин")
    # ночь без фаз — только длительность
    text = await sleep_followup(FakeHex(metrics, {TODAY: {"minutes": 440, "quality": None}}), TODAY)
    assert "\n" not in text


# ------------------------------------------------------------------ расписание
@pytest.fixture
async def env(db):
    """PlanService со сводкой-заглушкой: сон есть, если в state["sleep"] — True."""
    state = {"sleep": False}

    async def morning(day):
        return Morning("сон" if state["sleep"] else None, [f"сводка {day.isoformat()}"])

    async def followup(day):
        return "сон позже" if state["sleep"] else None

    clock = Clock(at(12))
    svc = PlanService(db, Settings(db, TZ), clock, morning=morning, sleep_followup=followup)
    return svc, clock, FakeOutbox(), state


async def test_summary_comes_before_plan_once(env):
    svc, clock, bot, state = env
    clock.t = at(21)
    await svc.save(TOMORROW, "план")
    state["sleep"] = True
    clock.t = at(7, 29, TOMORROW)
    assert await plan_tick(svc, bot) == 0
    clock.t = at(7, 30, TOMORROW)
    assert await plan_tick(svc, bot) == 1  # одно сообщение вместо сводки и отдельного плана
    assert "\nсон\n" in bot.texts[0] and "сводка 2026-11-03" in bot.texts[0]
    assert bot.texts[0].endswith(f"{PLAN_HEADER}\nплан")
    clock.go(minutes=60)
    assert await plan_tick(svc, bot) == 0  # ни сводка, ни сон второй раз не приходят


async def test_summary_with_no_plan_and_late_sleep(env):
    svc, clock, bot, state = env
    clock.t = at(7, 30, TOMORROW)
    assert await plan_tick(svc, bot) == 1
    assert "сводка 2026-11-03" in bot.texts[0] and NO_PLAN_TEXT not in bot.texts[0]
    clock.go(minutes=5)
    assert await plan_tick(svc, bot) == 0  # сна всё ещё нет
    state["sleep"] = True  # часы прислали сон в 10:00
    clock.t = at(10, 0, TOMORROW)
    assert await plan_tick(svc, bot) == 1 and bot.texts[-1] == "сон позже"
    clock.go(minutes=5)
    assert await plan_tick(svc, bot) == 0


async def test_sleep_sent_as_soon_as_it_appears_any_time(env):
    """SPEC 0.24: сон досылается сразу, как появился, в любое время того же дня (раньше — до 18:00)."""
    svc, clock, bot, state = env
    clock.t = at(7, 30, TOMORROW)
    await plan_tick(svc, bot)
    state["sleep"] = True
    clock.t = at(20, 0, TOMORROW)
    await plan_tick(svc, bot)
    assert bot.texts[-1] == "сон позже"


async def test_summary_comes_with_late_plan_but_not_after_downtime(env):
    svc, clock, bot, _ = env
    # План на сегодня пришёл в 12:00 — сводка приходит вместе с ним
    clock.t = at(12, 0, TOMORROW)
    await svc.save(TOMORROW, "поздний план")
    assert await plan_tick(svc, bot) == 1
    assert "сводка 2026-11-03" in bot.texts[0] and bot.texts[0].endswith(f"{PLAN_HEADER}\nпоздний план")
    # Следующий день: сервер был выключен до 13:00, плана нет — сводки тоже нет (окно прошло)
    clock.t = at(13, 0, TOMORROW + timedelta(days=1))
    assert await plan_tick(svc, bot) == 0


# ------------------------------------------------------------------ ночная смена вахты (SPEC 0.21)
async def night_on(svc):
    """Вахта включена, ночная смена (ключи settings — как у VahtaService; пояс не трогаем)."""
    await svc.settings.set("vahta", "1")
    await svc.settings.set("vahta_shift", "night")


async def test_night_shift_summary_and_plan_at_18(env):
    svc, clock, bot, state = env
    await night_on(svc)
    clock.t = at(21)
    res = await svc.save(TOMORROW, "план", send_time="07:00")   # время из запроса на ночной смене не важно
    assert res.send_at.strftime("%H:%M") == "18:00"
    clock.t = at(7, 30, TOMORROW)
    assert await plan_tick(svc, bot) == 0                # утром спит — ничего
    clock.t = at(17, 59, TOMORROW)
    assert await plan_tick(svc, bot) == 0
    clock.t = at(18, 0, TOMORROW)
    assert await plan_tick(svc, bot) == 1
    assert "сводка 2026-11-03" in bot.texts[0] and bot.texts[0].endswith(f"{PLAN_HEADER}\nплан")
    # Дневной сон 10:00–18:00 часы присылают около 23:00 — досылаем и вечером
    state["sleep"] = True
    clock.t = at(23, 0, TOMORROW)
    await plan_tick(svc, bot)
    assert "сон позже" in bot.texts                             # (и «КАЙДЗЕН» с 22:00 — как всегда)


async def test_night_shift_no_plan_at_18(env):
    svc, clock, bot, _ = env
    await night_on(svc)
    clock.t = at(18, 0, TOMORROW)
    assert await plan_tick(svc, bot) == 1
    assert "сводка 2026-11-03" in bot.texts[0] and NO_PLAN_TEXT not in bot.texts[0]
    await svc.settings.set("vahta_shift", "day")                 # дневная смена — как раньше
    assert await svc._time_for(None) == await svc.plan_time()
