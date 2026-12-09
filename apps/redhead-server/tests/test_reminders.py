"""Напоминания: расписание, повторы, отложить/пропустить, окно опоздания, смена пояса,
перезапуск без дублей (SPEC 7.4, решения 0.9). Часы подменены, Telegram не нужен."""
from datetime import date, datetime, timedelta, timezone

import pytest

from redhead.reminders.service import (GRACE, ReminderService, normalize_days, parse_times)
from redhead.settings_repo import Settings

# Воскресенье 01.11.2026, 06:00 UTC = 09:00 по Москве (Etc/GMT-3 = UTC+3)
T0 = datetime(2026, 11, 1, 6, 0, tzinfo=timezone.utc)
SUNDAY = date(2026, 11, 1)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t

    def go(self, **kw):
        self.t += timedelta(**kw)


@pytest.fixture
async def env(db):
    settings = Settings(db, "Etc/GMT-3")
    clock = Clock(T0 - timedelta(hours=1))  # 08:00 по Москве — до первого срабатывания
    return ReminderService(db, settings, clock), clock, settings


async def sends(svc):
    """Выполнить due() как цикл: отправить (message_id = id срабатывания × 10 + номер) или закрыть."""
    out = []
    for o in await svc.due():
        if o.action == "send":
            await svc.mark_sent(o.event.id, o.event.id * 10 + o.event.sends + 1)
        else:
            await svc.expire(o.event.id)
        out.append((o.action, o.reminder.text, o.event.slot))
    return out


# ------------------------------------------------------------------ ввод


@pytest.mark.parametrize("text,expected", [
    ("9:00", ["09:00"]), ("13.30, 9:00 13:30", ["09:00", "13:30"]), ("0:05;23:59", ["00:05", "23:59"])])
def test_parse_times(text, expected):
    assert parse_times(text) == expected


@pytest.mark.parametrize("text", ["", "25:00", "9:60", "утром", "9", ", ".join(f"{h}:00" for h in range(11))])
def test_parse_times_errors(text):
    with pytest.raises(ValueError):
        parse_times(text)


def test_days():
    assert normalize_days("7531") == "1357" and normalize_days("1189") == "1"
    with pytest.raises(ValueError):
        normalize_days("089")


async def test_create_defaults_and_limits(env):
    svc, *_ = env
    r = await svc.create("water", "", ["9:00", "13:00"], "1234567")
    # Решение владельца (SPEC 0.9): повторы по умолчанию — каждые 30 минут, до 3 раз
    assert (r.text, r.times, r.repeat_every_min, r.repeat_max, r.snooze_min, r.water_ml) == (
        "Выпей воды", ("09:00", "13:00"), 30, 3, 15, 250)
    assert r.allowed_sends == 4
    with pytest.raises(ValueError):
        await svc.create("custom", "   ", ["9:00"], "1")     # у своего — текст обязателен
    with pytest.raises(ValueError):
        await svc.create("evil", "x", ["9:00"], "1")
    with pytest.raises(ValueError):
        await svc.create("water", "", ["9:00"], "1", water_ml=99999)
    with pytest.raises(ValueError):
        await svc.create("food", "", ["9:00"], "1", repeat_every_min=1)


# ------------------------------------------------------------------ срабатывание и повторы


async def test_fires_on_time_once(env):
    svc, clock, _ = env
    await svc.create("water", "", ["9:00"], "1234567")
    assert await sends(svc) == []                      # 08:00 — рано
    clock.go(minutes=59)
    assert await sends(svc) == []                      # 08:59
    clock.go(minutes=1)
    assert await sends(svc) == [("send", "Выпей воды", "09:00")]
    assert await sends(svc) == []                      # повторный тик — без дубля


async def test_repeats_then_missed(env):
    """Игнорирует — через 30 минут снова, 3 повтора, ещё через 30 минут — «пропущено автоматически»."""
    svc, clock, _ = env
    await svc.create("food", "Обед", ["9:00"], "1234567")
    clock.t = T0
    assert [a for a, *_ in await sends(svc)] == ["send"]
    for _ in range(3):
        clock.go(minutes=29)
        assert await sends(svc) == []
        clock.go(minutes=1)
        assert [a for a, *_ in await sends(svc)] == ["send"]
    clock.go(minutes=30)
    assert [a for a, *_ in await sends(svc)] == ["expire"]
    (ev, _), = await svc.day_events(SUNDAY)
    assert (ev.status, ev.sends, ev.next_at) == ("missed", 4, None)
    clock.go(hours=3)
    assert await sends(svc) == []


async def test_without_repeats_waits_till_end_of_day(env):
    svc, clock, _ = env
    await svc.create("custom", "Таблетка", ["9:00"], "1234567", repeat_every_min=0)
    clock.t = T0
    await sends(svc)
    clock.go(hours=14, minutes=59)                     # 23:59 по Москве
    assert await sends(svc) == []
    clock.go(minutes=1)                                # полночь — день кончился
    assert [a for a, *_ in await sends(svc)] == ["expire"]


async def test_done_skip_snooze(env):
    svc, clock, _ = env
    await svc.create("water", "", ["9:00", "13:00", "18:00"], "1234567", water_ml=300)
    clock.t = T0
    await sends(svc)
    (e9, rem), = await svc.day_events(SUNDAY)
    ev, r = await svc.answer(e9.id, "done")
    assert ev.status == "done" and r.water_ml == 300
    assert await svc.answer(e9.id, "done") is None     # второе нажатие — уже закрыто
    assert await svc.answer(e9.id, "skip") is None

    clock.t = T0 + timedelta(hours=4)                  # 13:00
    await sends(svc)
    e13 = (await svc.day_events(SUNDAY))[1][0]
    ev, _ = await svc.answer(e13.id, "snooze")
    assert ev.status == "snoozed"
    clock.go(minutes=14)
    assert await sends(svc) == []
    clock.go(minutes=1)                                # через 15 минут — снова
    assert [(a, s) for a, _, s in await sends(svc)] == [("send", "13:00")]
    clock.go(minutes=30)                               # после «отложить» счёт повторов заново
    assert [a for a, *_ in await sends(svc)] == ["send"]

    clock.t = T0 + timedelta(hours=9)                  # 18:00
    await sends(svc)
    e18 = (await svc.day_events(SUNDAY))[2][0]
    assert (await svc.answer(e18.id, "skip"))[0].status == "skipped"
    # 13:00 ждало повтора в 14:15, а проходов не было до 18:00 (как будто бот был выключен) —
    # больше окна опоздания: закрыто «без ответа», а не прислано на 4 часа позже
    assert [e.status for e, _ in await svc.day_events(SUNDAY)] == ["done", "missed", "skipped"]


# ------------------------------------------------------------------ расписание


async def test_days_of_week(env):
    svc, clock, _ = env
    await svc.create("workout", "", ["9:00"], "12345")   # будни; 01.11.2026 — воскресенье
    clock.t = T0
    assert await sends(svc) == []
    clock.go(days=1)                                     # понедельник
    assert [a for a, *_ in await sends(svc)] == ["send"]


async def test_created_after_slot_does_not_fire_backwards(env):
    svc, clock, _ = env
    clock.t = T0 + timedelta(hours=1)                    # 10:00 — создаём напоминание на 9:00
    r = await svc.create("water", "", ["9:00"], "1234567")
    assert await sends(svc) == []
    clock.t = T0 + timedelta(days=1)                     # завтра 9:00 — приходит
    assert [a for a, *_ in await sends(svc)] == ["send"]
    # Смена времени тоже не шлёт задним числом: в 9:30 поставили 9:15 — сегодня не придёт
    clock.go(minutes=30)
    await svc.update(r.id, times=["9:15"])
    # Старое 9:00 закрывается (такого времени больше нет), новое 9:15 сегодня не приходит
    assert [(a, s) for a, _, s in await sends(svc)] == [("expire", "09:00")]
    clock.go(minutes=30)
    assert await sends(svc) == []


async def test_slot_before_midnight_survives_restart_after_midnight(env):
    """23:50 — бот был выключен 23:45–00:10: после включения напоминание всё равно приходит."""
    svc, clock, settings = env
    await svc.create("custom", "Спать", ["23:50"], "1234567")
    clock.t = datetime(2026, 11, 1, 21, 10, tzinfo=timezone.utc)   # 00:10 понедельника по Москве
    assert await sends(svc) == [("send", "Спать", "23:50")]
    (ev, _), = await svc.day_events(SUNDAY)
    assert ev.local_date == "2026-11-01"


async def test_server_down_longer_than_grace(env):
    svc, clock, _ = env
    await svc.create("water", "", ["9:00"], "1234567")
    clock.t = T0 + GRACE + timedelta(minutes=1)         # включились в 11:01
    assert await sends(svc) == []                       # пачки старых напоминаний нет
    (ev, _), = await svc.day_events(SUNDAY)
    assert ev.status == "missed"


async def test_server_down_shorter_than_grace(env):
    svc, clock, _ = env
    await svc.create("water", "", ["9:00"], "1234567")
    clock.t = T0 + GRACE - timedelta(minutes=1)         # включились в 10:59 — ещё успеваем
    assert [a for a, *_ in await sends(svc)] == ["send"]


async def test_timezone_change_moves_next_slot(env):
    """/tz пересчитывает ближайшие срабатывания: 9:00 — это 9:00 по НОВОМУ поясу."""
    svc, clock, settings = env
    await svc.create("water", "", ["9:00"], "1234567")
    await settings.set("tz", "Asia/Yekaterinburg")       # UTC+5: 9:00 = 04:00 UTC
    clock.t = datetime(2026, 11, 1, 3, 59, tzinfo=timezone.utc)
    clock.t = clock.t.replace(day=2)                     # понедельник, создание было в воскресенье
    assert await sends(svc) == []
    clock.go(minutes=1)
    assert [s for _, _, s in await sends(svc)] == ["09:00"]


async def test_restart_does_not_duplicate(env):
    svc, clock, settings = env
    await svc.create("water", "", ["9:00"], "1234567")
    clock.t = T0
    await sends(svc)
    restarted = ReminderService(svc.db, settings, clock)   # «перезапуск»: новый сервис, та же БД
    assert await sends(restarted) == []
    clock.go(minutes=30)
    assert [a for a, *_ in await sends(restarted)] == ["send"]   # повтор продолжается после перезапуска
    rows = await svc.db.execute_fetchall("SELECT count(*) FROM reminder_events")
    assert rows[0][0] == 1


async def test_disabled_and_deleted(env):
    svc, clock, _ = env
    r = await svc.create("water", "", ["9:00"], "1234567")
    clock.t = T0
    await sends(svc)
    await svc.update(r.id, enabled=False)
    clock.go(minutes=30)
    assert [a for a, *_ in await sends(svc)] == ["expire"]      # выключили — открытое закрываем
    clock.go(days=1)
    assert await sends(svc) == []                               # выключенное не срабатывает
    await svc.update(r.id, enabled=True)
    await svc.delete(r.id)
    clock.go(days=1)
    assert await sends(svc) == [] and await svc.list() == []
    assert len(await svc.day_events(SUNDAY)) == 1               # история осталась


# ------------------------------------------------------------------ вода: недавно пили (SPEC 0.10)


async def drink(db, at, status="ok"):
    from redhead.timeutil import to_iso
    await db.execute("INSERT INTO water_entries(ml, status, local_date, local_time, created_at) "
                     "VALUES (250, ?, '2026-11-01', '00:00', ?)", (status, to_iso(at)))
    await db.commit()


@pytest.mark.parametrize("ago,status", [(timedelta(minutes=59), "not_needed"),
                                        (timedelta(minutes=61), "pending")])
async def test_water_skipped_if_drank_recently(env, ago, status):
    svc, clock, _ = env
    r = await svc.create("water", "", ["9:00"], "1234567")
    assert r.skip_if_water_min == 60                    # по умолчанию — час (решение владельца)
    await drink(svc.db, T0 - ago)
    clock.t = T0
    out = await sends(svc)
    (ev, _), = await svc.day_events(SUNDAY)
    assert ev.status == status and (out == []) == (status == "not_needed")
    clock.go(minutes=30)
    assert (await sends(svc) == []) == (status == "not_needed")   # и повторов нет


async def test_water_skip_ignores_deleted_disabled_and_food(env):
    svc, clock, _ = env
    w = await svc.create("water", "", ["9:00"], "1234567", skip_if_water_min=0)
    await svc.create("food", "Завтрак", ["9:00"], "1234567")
    await drink(svc.db, T0 - timedelta(minutes=10))
    clock.t = T0
    # Правило выключено (0) — вода приходит; у еды правила нет — тоже приходит
    assert sorted(t for _, t, _ in await sends(svc)) == ["Выпей воды", "Завтрак"]
    await svc.update(w.id, skip_if_water_min=30)
    with pytest.raises(ValueError):
        await svc.update(w.id, skip_if_water_min=45)    # только варианты с кнопок
    # Удалённая запись воды не считается
    w2 = await svc.create("water", "Ещё воды", ["10:00"], "1234567")
    await svc.db.execute("UPDATE water_entries SET status = 'deleted'")
    await svc.db.commit()
    await drink(svc.db, T0 + timedelta(minutes=50), status="deleted")
    clock.t = T0 + timedelta(hours=1)
    assert [t for _, t, _ in await sends(svc)].count("Ещё воды") == 1


async def test_water_logged_closes_waiting(env):
    svc, clock, _ = env
    await svc.create("water", "", ["9:00"], "1234567")
    await svc.create("custom", "Таблетка", ["9:00"], "1234567")
    clock.t = T0
    await sends(svc)
    closed = await svc.water_logged()
    assert [(e.status, r.kind) for e, r in closed] == [("done", "water")]
    assert await svc.water_logged() == []               # повторно — нечего закрывать
    statuses = {r.kind: e.status for e, r in await svc.day_events(SUNDAY)}
    assert statuses == {"water": "done", "custom": "pending"}
