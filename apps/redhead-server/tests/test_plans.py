"""План на день от кайдзена (SPEC «Изменения 0.13»): сохранение, расписание отправки,
«КАЙДЗЕН!! 😈» в 22:00, смена пояса, перезапуск без дублей, POST /plan. Часы подменены,
исходящий канал Redline — заглушка."""
from datetime import date, datetime, timedelta, timezone

import pytest

from redhead.api.server import create_app
from redhead.bot.plan_loop import plan_tick, split_text
from redhead.plans.service import KAIZEN_TEXT, NO_PLAN_TEXT, UPDATED_PREFIX, PlanService, parse_hhmm
from redhead.settings_repo import Settings
from tests.support import TOMORROW, TODAY, Clock, FakeOutbox, at

TZ = "Etc/GMT-3"
TOKEN = "t" * 32
H = {"Authorization": f"Bearer {TOKEN}"}

@pytest.fixture
async def env(db):
    settings = Settings(db, TZ)
    clock = Clock(at(12))
    return PlanService(db, settings, clock), clock, settings, FakeOutbox()


# ------------------------------------------------------------------ разбор времени и деление текста
def test_parse_hhmm():
    assert parse_hhmm("7:30") == "07:30" and parse_hhmm(" 07.05 ") == "07:05" and parse_hhmm("23:59") == "23:59"
    for bad in ("24:00", "7:60", "730", "", "утро"):
        with pytest.raises(ValueError):
            parse_hhmm(bad)


def test_split_text_by_lines_and_long_lines():
    assert split_text("коротко") == ["коротко"]
    text = "\n".join(["а" * 3000, "б" * 3000, "в" * 10])
    parts = split_text(text)
    assert parts == ["а" * 3000, "б" * 3000 + "\n" + "в" * 10]
    parts = split_text("x" * 9000)
    assert [len(p) for p in parts] == [4096, 4096, 808] and "".join(parts) == "x" * 9000


# ------------------------------------------------------------------ отправка плана
async def test_plan_sent_at_default_time_once(env):
    svc, clock, _, bot = env
    clock.t = at(21)
    res = await svc.save(TOMORROW, "  План: зарядка 💪\n\n«кавычки» и \"ещё\"  \n")
    assert res.status == "queued" and res.send_at.strftime("%d.%m.%Y %H:%M") == "03.11.2026 07:30"
    clock.t = at(7, 29, TOMORROW)
    assert await plan_tick(svc, bot) == 0
    clock.t = at(7, 30, TOMORROW)
    assert await plan_tick(svc, bot) == 1
    assert bot.texts == ['План: зарядка 💪\n\n«кавычки» и "ещё"']  # текст как есть, без пробелов по краям
    clock.go(minutes=5)
    assert await plan_tick(svc, bot) == 0  # не повторяется


async def test_custom_send_time_and_settings_time(env):
    svc, clock, settings, bot = env
    await settings.set("plan_time", "06:15")
    await svc.save(TOMORROW, "план")
    clock.t = at(6, 15, TOMORROW)
    assert await plan_tick(svc, bot) == 1
    # send_time из запроса важнее настройки
    await svc.save(TOMORROW + timedelta(days=1), "план 2", send_time="9:00")
    clock.t = at(8, 59, TOMORROW + timedelta(days=1))
    assert await plan_tick(svc, bot) == 0
    clock.go(minutes=1)
    assert await plan_tick(svc, bot) == 1 and bot.texts[-1] == "план 2"


async def test_late_plan_for_today_sent_immediately(env):
    svc, clock, _, bot = env
    clock.t = at(12)
    await svc.save(TODAY, "поздний план")
    assert await plan_tick(svc, bot) == 1 and bot.texts == ["поздний план"]


async def test_plan_for_past_day_not_sent_and_rejected(env):
    svc, clock, _, bot = env
    clock.t = at(21)
    await svc.save(TOMORROW, "план")
    clock.t = at(8, 0, TOMORROW + timedelta(days=1))  # сервер «проспал» весь день плана
    assert all(o.kind != "plan" for o in await svc.due())
    with pytest.raises(ValueError, match="прошла"):
        await svc.save(TODAY, "вчерашний")


async def test_resend_same_text_and_update(env):
    svc, clock, _, bot = env
    clock.t = at(8)
    await svc.save(TODAY, "план")
    await plan_tick(svc, bot)
    assert (await svc.save(TODAY, "план")).status == "already_sent"
    assert await plan_tick(svc, bot) == 0
    assert (await svc.save(TODAY, "план", force=True)).status == "queued"
    await plan_tick(svc, bot)
    assert bot.texts == ["план", "план"]
    assert (await svc.save(TODAY, "новый план")).status == "updated"
    await plan_tick(svc, bot)
    assert bot.texts[-1] == UPDATED_PREFIX + "новый план"
    # Замена ещё не пришедшего плана — без пометки
    await svc.save(TOMORROW, "a")
    assert (await svc.save(TOMORROW, "b")).status == "queued"
    clock.t = at(7, 30, TOMORROW)
    await plan_tick(svc, bot)
    assert bot.texts[-1] == "b"


async def test_plan_version_checked_when_mark_sent(env):
    """Новый план, пришедший после сборки сообщения, не должен помечаться как отправленный."""
    svc, clock, _, _ = env
    clock.t = at(7, 30, TOMORROW)
    await svc.save(TOMORROW, "старый")
    (item,) = await svc.due()
    assert item.kind == "plan" and item.plan_text == "старый"
    await svc.save(TOMORROW, "новый")
    await svc.mark_sent(item)
    row = await svc.get(TOMORROW)
    assert row["text"] == "новый" and row["sent_at"] is None


async def test_save_validation(env):
    svc, *_ = env
    for kwargs, err in ((dict(text="  \n "), "пустой"), (dict(text="x" * 12001), "длиннее"),
                        (dict(text="x", send_time="25:00"), "ЧЧ:ММ")):
        with pytest.raises(ValueError, match=err):
            await svc.save(TOMORROW, **kwargs)


async def test_telegram_down_retries_next_tick(env):
    svc, clock, _, bot = env
    await svc.save(TODAY, "план")
    bot.fail = True
    assert await plan_tick(svc, bot) == 0
    bot.fail = False
    assert await plan_tick(svc, bot) == 1 and bot.texts == ["план"]


async def test_long_plan_split(env):
    svc, _, _, bot = env
    await svc.save(TODAY, "\n".join(["строка " + "я" * 1000] * 6))
    await plan_tick(svc, bot)
    assert len(bot.texts) == 2 and all(len(t) <= 4096 for t in bot.texts)


# ------------------------------------------------------------------ «КАЙДЗЕН!!» и «плана нет»
async def test_kaizen_at_22_once_and_not_if_plan(env):
    svc, clock, _, bot = env
    clock.t = at(21, 59)
    await plan_tick(svc, bot)
    assert KAIZEN_TEXT not in bot.texts
    clock.t = at(22, 0)
    await plan_tick(svc, bot)
    clock.t = at(23, 30)
    await plan_tick(svc, bot)
    assert bot.texts.count(KAIZEN_TEXT) == 1
    # План пришёл после «КАЙДЗЕН» — утром приходит план, а не «плана нет»
    await svc.save(TOMORROW, "план на завтра")
    clock.t = at(7, 30, TOMORROW)
    await plan_tick(svc, bot)
    assert bot.texts[-1] == "план на завтра" and NO_PLAN_TEXT not in bot.texts
    # Следующий вечер: план на послезавтра уже есть — «КАЙДЗЕН» не нужен
    await svc.save(TOMORROW + timedelta(days=1), "ещё план")
    clock.t = at(22, 0, TOMORROW)
    await plan_tick(svc, bot)
    assert bot.texts.count(KAIZEN_TEXT) == 1


async def test_kaizen_not_sent_while_vahta_on(env):
    """На вахте «КАЙДЗЕН!! 😈» не приходит; после выключения вахты — приходит как раньше."""
    svc, clock, settings, bot = env
    await settings.set("vahta", "1")
    clock.t = at(22, 0)
    assert await plan_tick(svc, bot) == 0
    clock.t = at(23, 30)
    assert await plan_tick(svc, bot) == 0
    await settings.set("vahta", "0")
    assert await plan_tick(svc, bot) == 1 and bot.texts == [KAIZEN_TEXT]


async def test_no_plan_morning_message_removed(env):
    """«Плана на сегодня нет» больше не рассылается: это только ответ команды /plan."""
    svc, clock, _, bot = env
    clock.t = at(7, 30, TOMORROW)
    await plan_tick(svc, bot)
    clock.go(minutes=30)
    await plan_tick(svc, bot)
    assert bot.texts == []
    # Позже пришёл план на сегодня — отдельным сообщением приходит только он (сводки нет)
    await svc.save(TOMORROW, "план днём")
    await plan_tick(svc, bot)
    assert bot.texts == ["план днём"]


async def test_no_plan_not_sent_after_window(env):
    """Первый запуск или простой сервера днём — «плана нет» не приходит невпопад."""
    svc, clock, _, bot = env
    clock.t = at(9, 31)
    await plan_tick(svc, bot)
    assert bot.texts == []


async def test_notices_survive_restart(env, db):
    svc, clock, settings, bot = env
    clock.t = at(22, 5)
    await plan_tick(svc, bot)
    restarted = PlanService(db, settings, clock)  # «перезапуск»: новый сервис, та же БД
    clock.go(minutes=10)
    await plan_tick(restarted, bot)
    assert bot.texts == [KAIZEN_TEXT]


async def test_timezone_change_moves_timers(env):
    svc, clock, settings, bot = env
    # 19:00 UTC = 22:00 по UTC+3, но 00:00 по UTC+5 — «вечер» уже кончился
    clock.t = datetime(2026, 11, 2, 19, 0, tzinfo=timezone.utc)
    await settings.set("tz", "Etc/GMT-5")
    assert all(o.kind != "kaizen" for o in await svc.due())
    await settings.set("tz", TZ)
    assert [o.kind for o in await svc.due()] == ["kaizen"]
    # Время плана — по новому поясу: 07:30 по UTC+5 = 02:30 UTC
    await settings.set("tz", "Etc/GMT-5")
    await svc.save(date(2026, 11, 3), "план")
    clock.t = datetime(2026, 11, 3, 2, 30, tzinfo=timezone.utc)
    assert [o.kind for o in await svc.due()] == ["plan"]


# ------------------------------------------------------------------ POST /plan
@pytest.fixture
async def api(db, tmp_path, aiohttp_client):
    settings = Settings(db, TZ)
    clock = Clock(at(21))
    svc = PlanService(db, settings, clock)

    async def report(day, reason):
        pass

    c = await aiohttp_client(create_app(db, TOKEN, tmp_path, report, plans=svc))
    c.svc, c.clock = svc, clock
    return c


async def test_api_plan_flow(api):
    body = {"text": "План 🧘\nвторая строка", "date": "03.11.2026"}
    assert (await api.post("/plan", json=body)).status == 401
    assert (await api.post("/plan", json=body, headers={"Authorization": "Bearer nope"})).status == 401
    r = await api.post("/plan", json=body, headers=H)
    data = await r.json()
    assert r.status == 200 and data["status"] == "queued" and data["send_at"] == "03.11.2026 07:30"
    r = await api.post("/plan", json={**body, "send_time": "06:45"}, headers=H)
    assert (await r.json())["send_at"] == "03.11.2026 06:45"
    row = await api.svc.get(TOMORROW)
    assert row["text"] == "План 🧘\nвторая строка" and row["send_time"] == "06:45"


@pytest.mark.parametrize("body, err", [
    ({"text": "x", "date": "2026-11-03"}, "ДД.ММ.ГГГГ"),
    ({"text": "x", "date": "31.02.2026"}, "ДД.ММ.ГГГГ"),
    ({"text": "x", "date": "01.11.2026"}, "прошла"),
    ({"text": "", "date": "03.11.2026"}, "пустой"),
    ({"text": "x", "date": "03.11.2026", "send_time": "7"}, "ЧЧ:ММ"),
    ({"text": 5, "date": "03.11.2026"}, "нужны"),
    ({"text": "x", "date": "03.11.2026", "force": "да"}, "нужны"),
])
async def test_api_plan_bad_input(api, body, err):
    r = await api.post("/plan", json=body, headers=H)
    assert r.status == 400 and err in (await r.json())["error"]


async def test_api_without_plans_404(db, tmp_path, aiohttp_client):
    c = await aiohttp_client(create_app(db, TOKEN, tmp_path, None))
    assert (await c.post("/plan", json={}, headers=H)).status == 404
