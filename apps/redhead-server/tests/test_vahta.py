"""Режим «Вахта» (SPEC 0.17): пояс МСК+2, пауза обычных напоминаний, контроль еды после дедлайнов.
Часы сервиса подменены, Telegram — заглушка."""
from datetime import date, datetime, timedelta, timezone

import pytest

from redhead.bot.reminder_loop import reminder_tick
from redhead.bot.vahta_loop import calendar_tick, nag_text, vahta_tick
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.service import FoodService
from redhead.gcal import Stay, Where
from redhead.reminders.service import ReminderService
from redhead.settings_repo import Settings
from redhead.timeutil import to_iso
from redhead.vahta.service import CHECKS_BY_KEY, VAHTA_TZ, Stats, VahtaService

# Понедельник 02.11.2026. Пояс вахты UTC+5: 8:30 местного = 03:30 UTC
DAY = "2026-11-02"


def utc(h, m=0):
    """Местное время вахты (UTC+5) → UTC."""
    return datetime(2026, 11, 2, h, m, tzinfo=timezone.utc) - timedelta(hours=5)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


@pytest.fixture
async def env(db):
    settings = Settings(db, "Etc/GMT-3")
    clock = Clock(utc(6, 0))
    return VahtaService(db, settings, clock), clock, settings


async def add_food(db, local_time, status="confirmed", day=DAY):
    await db.execute(
        "INSERT INTO food_meals(chat_id, status, created_at, local_date, local_time, meal_name) "
        "VALUES (1, ?, ?, ?, ?, 'Завтрак')", (status, to_iso(utc(6)), day, local_time))
    await db.commit()


async def run(svc, water=False):
    """Выполнить due() как цикл; вернуть [(действие, приём)]. Вода (SPEC 0.20) обрабатывается,
    но в ответ попадает только при water=True — чтобы тесты еды не зависели от её слотов."""
    out = []
    for o in await svc.due():
        if o.action == "send":
            await svc.mark_sent(o.check.id, 100 + o.check.sends)
        else:
            await svc.close(o.check.id, "eaten" if o.action == "eaten" else "expired")
        if water or o.meal.kind != "water":
            out.append((o.action, o.check.meal))
    return out


async def test_enable_disable_switches_tz(env):
    svc, clock, settings = env
    assert not await svc.is_on() and await svc.due() == []
    assert await svc.enable()
    assert await settings.tz() == VAHTA_TZ and await svc.is_on()
    assert not await svc.enable()                         # второе включение не затирает прежний пояс
    assert await svc.prev_tz() == "Etc/GMT-3"
    assert await svc.disable() == []
    assert await settings.tz() == "Etc/GMT-3" and not await svc.is_on()
    assert await svc.disable() is None


async def test_nag_every_15_min_until_food(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = utc(8, 29)
    assert await run(svc) == []                           # до дедлайна — молчим
    clock.t = utc(8, 30)
    assert await run(svc) == [("send", "breakfast")]
    clock.t = utc(8, 40)
    assert await run(svc) == []                           # 15 минут ещё не прошло
    clock.t = utc(8, 45)
    assert await run(svc) == [("send", "breakfast")]
    await add_food(svc.db, "04:00")                       # раньше начала окна завтрака — не считается
    await add_food(svc.db, "08:10", status="cancelled")   # отменённое — не считается
    clock.t = utc(9, 0)
    assert await run(svc) == [("send", "breakfast")]
    await add_food(svc.db, "08:50", status="draft")       # черновик — уже внесено
    assert await run(svc) == [("eaten", "breakfast")]
    clock.t = utc(9, 30)
    assert await run(svc) == []                           # перезапуск/следующий проход — не задваивает


async def test_food_before_deadline_no_nag(env):
    svc, clock, _ = env
    await svc.enable()
    await add_food(svc.db, "07:55")
    clock.t = utc(8, 30)
    assert await run(svc) == [("eaten", "breakfast")]     # закрыто молча, сообщений нет


async def test_enabled_after_deadline_and_expire(env):
    svc, clock, _ = env
    clock.t = utc(9, 0)
    await svc.enable()                                    # включил после 8:30 — за завтрак не ругаем
    assert await run(svc) == []
    clock.t = utc(13, 0)
    assert await run(svc) == [("send", "lunch")]
    clock.t = utc(16, 0)
    assert await run(svc) == [("expire", "lunch")]        # начался ужин — обед закрыт молча
    clock.t = utc(21, 30)
    assert await run(svc) == [("send", "dinner")]


async def test_disable_closes_open_checks(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = utc(8, 30)
    await run(svc)
    closed = await svc.disable()
    assert [(c.meal, c.status, c.message_id) for c in closed] == [("breakfast", "expired", 100)]
    assert await run(svc) == []


async def test_zinc_after_lunch_logged(env):
    svc, clock, _ = env
    await svc.enable()
    await add_food(svc.db, "08:00")                       # завтрак — цинк не к нему
    clock.t = utc(10, 0)
    assert await run(svc) == [("eaten", "breakfast")]     # завтрак закрыт молча, цинка нет
    await add_food(svc.db, "12:10")                       # внёс обед
    clock.t = utc(12, 10)
    assert await run(svc) == [("send", "zinc")]           # сразу, без ожидания дедлайна обеда
    clock.t = utc(12, 25)
    out = [o for o in await svc.due() if o.meal.kind != "water"]  # вода теперь тоже повторяется
    assert [(o.action, o.check.meal) for o in out] == [("send", "zinc")]   # сам не закрывается
    assert (await svc.close(out[0].check.id, "taken")).status == "taken"
    clock.t = utc(13, 0)
    assert await run(svc) == [("eaten", "lunch")]         # обед внесён — молча; цинк второй раз не приходит
    clock.t = utc(14, 0)
    assert await run(svc) == []


async def test_zinc_expires_and_needs_lunch(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = utc(15, 0)
    await run(svc)                                        # обеда нет — цинка нет
    assert all(c.meal != "zinc" for c in await svc._open())
    await add_food(svc.db, "15:30")
    clock.t = utc(15, 30)
    assert ("send", "zinc") in await run(svc)
    clock.t = utc(16, 0)
    assert ("expire", "zinc") in await run(svc)           # окно обеда кончилось
    await add_food(svc.db, "17:00")
    clock.t = utc(17, 0)
    assert await run(svc) == []                           # после 16:00 не приходит


async def test_zinc_off_when_vahta_off(env):
    svc, clock, _ = env
    await add_food(svc.db, "12:00")
    clock.t = utc(12, 0)
    assert await run(svc) == []                           # межвахта — цинк пока не напоминаем


async def test_regular_reminders_paused(db):
    settings = Settings(db, VAHTA_TZ)
    clock = Clock(utc(8, 0))
    rem = ReminderService(db, settings, clock)
    vahta = VahtaService(db, settings, clock)
    r = await rem.create("water", "", ["9:00", "12:00"], "1234567")
    clock.t = utc(9, 0)
    [o] = await rem.due()
    await rem.mark_sent(o.event.id, 5)
    await vahta.enable()
    [o] = await rem.due()
    assert o.action == "expire"                           # ждущее ответа закрывается
    await rem.expire(o.event.id)
    clock.t = utc(12, 0)
    assert await rem.due() == []                          # на вахте новые не приходят
    clock.t = utc(12, 30)
    await vahta.disable()
    assert await rem.due() == []                          # 12:00 пришлось на вахту — не догоняем
    assert r.id


# ------------------------------------------------------------------ в боте
# ------------------------------------------------------------------ смены и вода (SPEC 0.20)


def at(h, m=0, days=0):
    """Местное время вахты (UTC+5) дня DAY + days → UTC (ночная смена переходит через полночь)."""
    return utc(h, m) + timedelta(days=days)


async def add_water(db, when):
    await db.execute("INSERT INTO water_entries(ml, local_date, local_time, created_at) VALUES (250, ?, ?, ?)",
                     (DAY, "00:00", to_iso(when)))
    await db.commit()


async def test_night_shift_across_midnight(env):
    svc, clock, _ = env
    clock.t = at(15, 0)
    await svc.enable()
    assert await svc.set_shift("night") == []
    assert (await svc.shift()).key == "night"
    clock.t = at(18, 59)
    assert await run(svc) == []
    clock.t = at(19, 0)
    assert await run(svc) == [("send", "n_breakfast_start")]  # начало завтрака — «внеси, что ешь»
    clock.t = at(19, 44)
    assert await run(svc) == []                              # без повторов
    clock.t = at(19, 45)
    assert await run(svc) == [("expire", "n_breakfast_start"), ("send", "n_breakfast")]  # дедлайн 19:45
    await add_food(svc.db, "19:50")
    clock.t = at(20, 0)
    assert await run(svc) == [("eaten", "n_breakfast")]
    await add_food(svc.db, "00:30", day="2026-11-03")       # ночной обед — уже следующее число
    clock.t = at(0, 30, days=1)
    assert await run(svc) == [("eaten", "n_lunch_start"), ("send", "n_zinc")]  # цинк — к ночному обеду
    clock.t = at(1, 0, days=1)
    out = await run(svc)
    assert ("eaten", "n_lunch") in out                      # обед внесён — молча
    lunch = await svc.db.execute("SELECT local_date FROM vahta_checks WHERE meal = 'n_lunch'")
    assert (await lunch.fetchone())[0] == DAY               # день проверки — день начала окна (23:00)
    clock.t = at(4, 0, days=1)
    assert ("expire", "n_zinc") in await run(svc)
    clock.t = at(9, 30, days=1)
    assert await run(svc) == [("send", "n_dinner")]         # ужин после смены — до сна
    clock.t = at(10, 0, days=1)
    assert await run(svc) == [("expire", "n_dinner")]       # 10:00 — сон, молчим
    clock.t = at(13, 0, days=1)
    assert await run(svc, water=True) == []                 # днём ни дневных проверок, ни воды


async def test_shift_switch_closes_open_checks(env):
    svc, clock, _ = env
    assert await svc.set_shift("day") is None               # уже дневная (по умолчанию)
    await svc.enable()
    clock.t = at(8, 30)
    await run(svc)
    closed = await svc.set_shift("night")
    assert [(c.meal, c.status) for c in closed] == [("breakfast", "expired")]
    assert await svc.set_shift("night") is None
    clock.t = at(13, 0)
    assert await run(svc, water=True) == []                 # дневной обед больше не проверяем
    with pytest.raises(ValueError):
        await svc.set_shift("evening")


async def test_water_slots_day(env):
    svc, clock, _ = env
    await svc.enable()
    await add_food(svc.db, "08:00")                         # завтрак внесён — в ответе только вода
    await add_water(svc.db, at(8, 10))                      # пил за час до 9:00
    clock.t = at(9, 0)
    assert await run(svc, water=True) == [("eaten", "breakfast"), ("eaten", "water_0900")]  # молча
    clock.t = at(11, 0)
    assert await run(svc, water=True) == [("send", "water_1100")]
    clock.t = at(11, 14)
    assert await run(svc, water=True) == []                 # 15 минут ещё не прошло
    clock.t = at(11, 15)
    assert await run(svc, water=True) == [("send", "water_1100")]  # повтор новым сообщением
    await add_water(svc.db, at(11, 25))                     # записал воду другим способом
    clock.t = at(11, 30)
    assert await run(svc, water=True) == [("eaten", "water_1100")]
    clock.t = at(13, 0)
    assert ("send", "water_1300") in await run(svc, water=True)
    clock.t = at(15, 0)
    out = await run(svc, water=True)
    assert ("expire", "water_1300") in out and ("send", "water_1500") in out


async def test_water_night_after_midnight(env):
    svc, clock, _ = env
    await svc.set_shift("night")                            # выбрал смену заранее, до вахты
    clock.t = at(18, 0)
    await svc.enable()
    clock.t = at(0, 0, days=1)
    assert ("send", "n_water_0000") in await run(svc, water=True)


async def test_nag_interval_from_settings(env):
    """«Повтор на вахте» из /settings (SPEC 0.26): следующий повтор — через заданные минуты."""
    svc, clock, _ = env
    await svc.settings.set("vahta_nag_min", "40")
    await svc.enable()
    clock.t = at(11, 0)
    assert await run(svc, water=True) == [("send", "water_1100")]
    check = [c for c in await svc._open() if c.meal == "water_1100"][0]
    assert check.next_at == clock.t + timedelta(minutes=40)
    clock.t = at(11, 39)
    assert await run(svc, water=True) == []
    clock.t = at(11, 40)
    assert await run(svc, water=True) == [("send", "water_1100")]


async def test_water_repeat_after_15_min(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = at(11, 0)
    assert await run(svc, water=True) == [("send", "water_1100")]
    check = [c for c in await svc._open() if c.meal == "water_1100"][0]
    assert check.next_at == clock.t + timedelta(minutes=15)
    clock.t = at(11, 14)
    assert await run(svc, water=True) == []                 # до 15 минут повтора нет
    clock.t = at(11, 15)
    assert await run(svc, water=True) == [("send", "water_1100")]
    assert (await svc.get(check.id)).sends == 2              # отправки считаем вместе с первой


async def test_water_stops_when_logged_elsewhere(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = at(11, 0)
    assert await run(svc, water=True) == [("send", "water_1100")]
    clock.t = at(11, 15)
    assert await run(svc, water=True) == [("send", "water_1100")]
    await add_water(svc.db, at(11, 25))                     # выпил, но не нажал кнопку
    clock.t = at(11, 30)
    assert await run(svc, water=True) == [("eaten", "water_1100")]
    clock.t = at(11, 45)
    assert await run(svc, water=True) == []                 # проверка закрыта — повторов больше нет
    assert [c.status for c in await svc._open() if c.meal == "water_1100"] == []


async def test_water_closes_at_nag_until(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = at(11, 0)
    assert await run(svc, water=True) == [("send", "water_1100")]
    check = [c for c in await svc._open() if c.meal == "water_1100"][0]
    for h, m in ((11, 15), (11, 30), (11, 45), (12, 45)):
        clock.t = at(h, m)
        assert ("send", "water_1100") in await run(svc, water=True)  # последний повтор — в 12:45
    clock.t = at(13, 0)                                     # nag_until = 11:00 + 2 часа
    assert ("expire", "water_1100") in await run(svc, water=True)
    assert (await svc.get(check.id)).status == "expired"
    clock.t = at(13, 15)
    assert ("send", "water_1100") not in await run(svc, water=True)


def test_water_nag_text_escalates():
    water = CHECKS_BY_KEY["water_1100"]
    assert "Мари ждёт" in nag_text(water, 0) and "250 мл" in nag_text(water, 0)
    assert "Всё ещё жду" in nag_text(water, 1)
    assert "😤" in nag_text(water, 2)
    assert "Сейчас" in nag_text(water, 3)
    assert nag_text(water, 3) == nag_text(water, 7)         # после 4-го уровня текст не меняется
# ------------------------------------------------------------------ итоги недели (SPEC 0.21)


async def test_stats_counts(env):
    svc, clock, _ = env
    await svc.enable()
    clock.t = at(8, 30)
    await run(svc)                                          # завтрак: напоминание
    await add_food(svc.db, "08:40")
    clock.t = at(8, 45)
    await run(svc)                                          # внесён после напоминания → late
    await add_food(svc.db, "12:00")
    clock.t = at(12, 0)
    zinc = [o for o in await svc.due() if o.meal.kind == "zinc"][0]
    await svc.close(zinc.check.id, "taken")
    clock.t = at(13, 0)
    await run(svc)                                          # обед внесён до срока → on_time; вода 11:00 — без ответа
    clock.t = at(21, 30)
    out = await svc.due()
    dinner = [o for o in out if o.check.meal == "dinner"][0]
    await svc.close(dinner.check.id, "skipped")
    clock.t = at(23, 59)
    await run(svc, water=True)
    st = await svc.stats(date(2026, 11, 2), date(2026, 11, 2))
    assert (st.on_time, st.late, st.skipped, st.missed) == (1, 1, 1, 0)
    assert (st.zinc_taken, st.zinc_total) == (1, 1)
    assert st.water_missed >= 1 and st.water_drank == 0
    assert await svc.stats(date(2026, 11, 3), date(2026, 11, 9)) == Stats()
def test_week_total_line():
    from redhead.bot.food_texts import week_total_line
    from redhead.food.calc import Norms, Nutrients
    from redhead.food.service import DaySummary
    zero = Nutrients(0, 0, 0, 0)
    norms = Norms(2000, 100, 60, 250)
    days = [DaySummary(date(2026, 11, d), Nutrients(k, 0, 0, 0), zero, 0, 1500, norms)
            for d, k in ((1, 2500), (2, 0), (3, 1800))]
    # день без записей не считается: норма 2000 × 2, съедено 4300 → перебор 300
    assert week_total_line(days) == "За неделю: 4300 из 4000 ккал (норма × 2 дн.) — ⚠️ перебор 300"
    assert week_total_line([DaySummary(date(2026, 11, 1), zero, zero, 0, 1500, norms)]) is None


async def test_night_meal_start_messages(env):
    """SPEC 0.34: ночью в 19:00, 0:00 и 6:45 — одно сообщение «внеси, что ешь»; внёс — закрывается,
    и цинк приходит сразу после внесения обеда, не дожидаясь 1:00."""
    svc, clock, _ = env
    await svc.set_shift("night")
    clock.t = at(18, 0)
    await svc.enable()
    await add_food(svc.db, "18:30")                          # завтрак уже внесён — в 19:00 молчим
    clock.t = at(19, 0)
    assert await run(svc) == [("eaten", "n_breakfast_start")]
    clock.t = at(0, 0, days=1)
    assert await run(svc) == [("send", "n_lunch_start")]
    clock.t = at(0, 20, days=1)
    assert await run(svc) == []                              # повторов нет
    await add_food(svc.db, "00:25", day="2026-11-03")
    clock.t = at(0, 25, days=1)
    assert await run(svc) == [("eaten", "n_lunch_start"), ("send", "n_zinc")]
    clock.t = at(6, 45, days=1)
    assert ("send", "n_dinner_start") in await run(svc)
    clock.t = at(9, 30, days=1)
    out = await run(svc)
    assert ("expire", "n_dinner_start") in out and ("send", "n_dinner") in out


async def test_day_shift_has_no_start_messages(env):
    svc, clock, _ = env
    await svc.enable()
    for h, m in ((8, 0), (12, 0), (19, 0)):
        clock.t = at(h, m)
        assert not [a for a in await run(svc) if a[1].endswith("_start")]


async def test_start_not_in_stats(env):
    svc, clock, _ = env
    await svc.set_shift("night")
    clock.t = at(18, 0)
    await svc.enable()
    clock.t = at(19, 0)
    await run(svc)
    clock.t = at(19, 45)
    await run(svc)                                            # начало погасло, завтрак — проверка
    st = await svc.stats(date(2026, 11, 2), date(2026, 11, 2))
    assert st == Stats()                                      # открытые и «начало» не считаются

async def test_push_section_by_check_kind(env):
    """Нажатие на push открывает свой раздел: вода — воду, еда — еду, цинк — главный экран."""
    svc, clock, _ = env
    sent = []

    class Outbox:
        async def redline(self, kind, text, section=None, actions=None, image=None):
            sent.append((text[0], section))
            return True

    await svc.enable()
    clock.t = at(8, 30)
    await vahta_tick(svc, Outbox())                          # завтрак не внесён
    clock.t = at(11, 0)
    await vahta_tick(svc, Outbox())                          # вода
    await add_food(svc.db, "13:00")
    await svc.db.execute("UPDATE food_meals SET meal_name = 'Обед'")
    await svc.db.commit()
    clock.t = at(13, 30)
    await vahta_tick(svc, Outbox())                          # обед внесён — пора цинк
    assert {("🍽", "meal"), ("💧", "water"), ("💊", None)} <= set(sent)
    assert all(section == {"🍽": "meal", "😠": "meal", "😡": "meal", "💊": None}.get(mark, "water")
               for mark, section in sent)


async def test_phone_tz(env):
    """Дома напоминания идут по поясу телефона; на вахте действует её пояс, а после неё — снова телефона."""
    svc, clock, settings = env
    assert await svc.set_phone_tz("Asia/Yekaterinburg") == "Asia/Yekaterinburg"
    assert await settings.tz() == "Asia/Yekaterinburg"
    assert await settings.get("vahta_ended_at") == to_iso(clock())  # сдвинутые слоты не догоняем

    await svc.enable()
    assert await svc.set_phone_tz("Europe/Moscow") == VAHTA_TZ
    await svc.disable()
    assert await settings.tz() == "Europe/Moscow"

    assert await svc.set_phone_tz("Etc/GMT-3") == "Europe/Moscow"  # то же время — не дёргаем


async def test_home_by_calendar(env):
    """В календаре «ДОМ», а вахту забыли выключить — выключаем; включённую уже дома не трогаем."""
    svc, clock, settings = env
    today = date(2026, 11, 2)
    home = Where(today, Stay("ДОМ", today, today + timedelta(days=10)))

    class Calendar:
        async def where(self, tz):
            return home

    await settings.set("vahta", "1")
    await settings.set("vahta_since", to_iso(clock() - timedelta(days=20)))
    assert not await svc.home_by_calendar(None)
    assert not await svc.home_by_calendar(Where(today, ok=False))
    assert not await svc.home_by_calendar(Where(today, Stay("ВАХТА", today, today + timedelta(days=3))))
    assert await calendar_tick(svc, Calendar())
    assert not await svc.is_on()

    await svc.enable()  # сам включил, уже будучи дома
    assert not await calendar_tick(svc, Calendar())
    assert await svc.is_on()
