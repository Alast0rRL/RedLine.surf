"""Шестиугольник здоровья (SPEC «Изменения 0.14»): баллы осей, «нет данных» вместо 0, хранение
показателей, POST /hex, картинка. Сеть — заглушки, часы подменены."""
from datetime import date, datetime, timedelta, timezone

import pytest

from redhead.api.server import create_app
from redhead.hex.chart import render_png
from redhead.hex.score import alcohol_score, band, compute, limit, up_to
from redhead.hex.service import HexService, parse_value
from redhead.settings_repo import Settings
from tests.test_reminders import Clock

TZ = "Etc/GMT-3"
TODAY = date(2026, 11, 2)
TOKEN = "t" * 32
H = {"Authorization": f"Bearer {TOKEN}"}
NOON = datetime(2026, 11, 2, 9, 0, tzinfo=timezone.utc)  # 12:00 по UTC+3


def week(**metrics) -> dict:
    """7 дней по TODAY с одинаковыми показателями."""
    return {TODAY - timedelta(days=i): dict(metrics) for i in range(7)}


# ------------------------------------------------------------------ шкалы и оси
def test_scales():
    assert up_to(200, 400) == 50 and up_to(800, 400) == 100 and up_to(0, 400) == 0
    assert limit(5, 5) == 100 and limit(7.5, 5) == 50 and limit(20, 5) == 0
    assert band(8, 7, 9, 5, 11) == 100 and band(6, 7, 9, 5, 11) == 50 and band(12, 7, 9, 5, 11) == 0
    assert alcohol_score(0) == 100 and alcohol_score(200) == 70 and alcohol_score(350) == 40
    assert alcohol_score(1000) == 0


def test_empty_week_is_no_data_not_zero():
    r = compute({}, {}, 2000, TODAY)
    assert all(a.score is None for a in r.axes) and r.weakest() is None
    assert [a.label for a in r.axes][0] == "Вредные привычки"  # порядок как на схеме: сверху привычки


def test_nutrition_counts_what_is_there_and_lists_missing():
    r = compute(week(veg_fruit_g=200, salt_g=5, fish_g=60, kcal=2000), {}, 2000, TODAY)
    n = r.axis("nutrition")
    by = {p.key: p.score for p in n.parts}
    assert by["veg_fruit"] == 50 and by["salt"] == 100 and by["kcal"] == 100
    assert by["fish"] == 100  # 60 г/день × 7 = 420 г/нед ≥ 300
    assert by["sugar"] is None and "сахар" in n.missing and "трансжиры" in n.missing
    assert n.score == round((50 + 100 + 100 + 100) / 4)


def test_kcal_without_norm_is_no_data():
    n = compute(week(kcal=2000), {}, None, TODAY).axis("nutrition")
    assert n.score is None and any("/settings" in m for m in n.missing)


def test_old_days_ignored():
    days = {TODAY - timedelta(days=7): {"mood": 1}}  # восьмой день назад — вне окна
    assert compute(days, {}, None, TODAY).axis("psychology").score is None


def test_sleep_duration_and_regularity():
    # 23:00 → 07:00 каждый день: 8 часов, разброс 0 → 100
    s = compute(week(sleep_start=23 * 60, sleep_end=7 * 60), {}, None, TODAY).axis("sleep")
    assert s.score == 100
    # Отбой то 23:30, то 00:30 (через полночь) — разброс 1 час, это норма
    days = {TODAY - timedelta(days=i): {"sleep_start": 1410 if i % 2 else 30, "sleep_end": 450} for i in range(4)}
    s = compute(days, {}, None, TODAY).axis("sleep")
    assert {p.key: p.score for p in s.parts}["sleep_regular"] == 100
    # Одна ночь — регулярность «нет данных», балл только по длительности (6 ч → 50)
    s = compute({TODAY: {"sleep_start": 60, "sleep_end": 420}}, {}, None, TODAY).axis("sleep")
    assert s.score == 50 and "регулярность (нужно 2+ ночи)" in s.missing
    # Только время отбоя без подъёма — ночь не считается
    assert compute({TODAY: {"sleep_start": 60}}, {}, None, TODAY).axis("sleep").score is None


def test_activity_rules():
    days = week(steps=8000)
    days[TODAY]["strength_min"] = 45
    days[TODAY - timedelta(days=2)]["strength_min"] = 20      # меньше 30 минут — не считается
    days[TODAY - timedelta(days=1)]["cardio_vigorous_min"] = 40  # ×2 = 80 мин умеренного
    days[TODAY - timedelta(days=3)]["cardio_moderate_min"] = 70  # итого 150 → 100
    a = compute(days, {}, None, TODAY).axis("activity")
    by = {p.key: p.score for p in a.parts}
    assert by == {"strength": 50, "cardio": 100, "steps": 100}
    # Нет ни одного показателя активности — «нет данных», а не 0
    assert compute(week(mood=3), {}, None, TODAY).axis("activity").score is None


def test_habits_psychology_medicine():
    days = week(alcohol_g=20, mood=4)  # 140 г за неделю → между 100 и 70
    r = compute(days, {"pressure": TODAY - timedelta(days=30), "therapist": TODAY - timedelta(days=400)},
                None, TODAY)
    h = r.axis("habits")
    assert h.score == round(alcohol_score(140)) and h.missing == []  # о курении не сказано — оно не показывается
    assert r.axis("psychology").score == 75
    m = r.axis("medicine")
    assert {p.key: p.score for p in m.parts}["pressure"] == 100
    assert {p.key: p.score for p in m.parts}["therapist"] == 0  # больше года назад
    assert m.score == round(100 / 6)
    smoked = compute(week(cigarettes=0) | {TODAY: {"cigarettes": 3}}, {}, None, TODAY).axis("habits")
    assert smoked.score == 0
    # Алкоголя нет, а сигареты были — курение тянет ось вниз (среднее двух частей)
    mixed = compute(week(alcohol_g=0) | {TODAY: {"alcohol_g": 0, "cigarettes": 3}}, {}, None, TODAY).axis("habits")
    assert mixed.score == 50


def test_weakest():
    r = compute(week(veg_fruit_g=100, steps=8000, strength_min=40, cardio_moderate_min=30), {}, None, TODAY)
    axis, part = r.weakest()
    assert axis.key == "nutrition" and part.key == "veg_fruit"


def test_chart_png():
    png = render_png(compute(week(veg_fruit_g=300, mood=4), {}, None, TODAY))
    assert png[:8] == b"\x89PNG\r\n\x1a\n" and len(png) > 10_000
    render_png(compute({}, {}, None, TODAY))  # пустой шестиугольник рисуется без ошибок


# ------------------------------------------------------------------ сервис
@pytest.fixture
async def svc(db):
    settings = Settings(db, TZ)
    eaten = {TODAY - timedelta(days=1): 1800}

    async def day_kcal(d):
        return eaten.get(d, 0)

    return HexService(db, settings, day_kcal, Clock(NOON))


def test_parse_value():
    assert parse_value("sleep_start", "23:30") == 1410 and parse_value("salt_g", "4,5") == 4.5
    for key, bad in (("salt_g", 101), ("mood", 0), ("sleep_end", "25:00"), ("nope", 1), ("steps", True),
                     ("steps", "много")):
        with pytest.raises(ValueError):
            parse_value(key, bad)


async def test_save_replace_delete_and_all_or_nothing(svc):
    await svc.save_metrics(TODAY, {"salt_g": 6, "mood": 3}, "kaizen")
    await svc.save_metrics(TODAY, {"salt_g": 4}, "kaizen")  # замена
    assert (await svc.days(TODAY, TODAY))[TODAY] == {"salt_g": 4, "mood": 3}
    await svc.save_metrics(TODAY, {"mood": None}, "kaizen")  # null — удалить
    assert (await svc.days(TODAY, TODAY))[TODAY] == {"salt_g": 4}
    with pytest.raises(ValueError):  # одна ошибка — не пишется ничего
        await svc.save_metrics(TODAY, {"steps": 5000, "mood": 9}, "kaizen")
    assert "steps" not in (await svc.days(TODAY, TODAY))[TODAY]
    with pytest.raises(ValueError, match="не наступила"):
        await svc.save_metrics(TODAY + timedelta(days=1), {"mood": 3}, "kaizen")


async def test_add_minutes_and_kcal_fallback(svc):
    assert await svc.add_minutes(TODAY, "strength_min", 20) == 20
    assert await svc.add_minutes(TODAY, "strength_min", 25) == 45
    yesterday = TODAY - timedelta(days=1)
    # Кайдзена за вчера не было — неполные калории из учёта Мари не считаются
    assert yesterday not in await svc.days(TODAY - timedelta(days=6), TODAY)
    await svc.save_metrics(yesterday, {"mood": 4}, "manual")  # ручной ввод день не «закрывает»
    assert "kcal" not in (await svc.days(yesterday, yesterday))[yesterday]
    # Кайдзен прислал что-то без калорий — калории из учёта еды Мари
    await svc.save_metrics(yesterday, {"steps": 5000}, "kaizen")
    assert (await svc.days(yesterday, yesterday))[yesterday]["kcal"] == 1800
    await svc.save_metrics(yesterday, {"kcal": 2100}, "kaizen")
    assert (await svc.days(yesterday, yesterday))[yesterday]["kcal"] == 2100  # от кайдзена — главнее


# ------------------------------------------------------------------ POST /hex
@pytest.fixture
async def api(db, tmp_path, aiohttp_client, svc):
    async def report(day, reason):
        pass

    c = await aiohttp_client(create_app(db, TOKEN, tmp_path, report, hexes=svc))
    c.svc = svc
    return c


async def test_api_hex(api):
    body = {"date": "02.11.2026", "metrics": {"veg_fruit_g": 320, "sleep_start": "23:40", "sleep_end": "07:15"},
            "med": {"pressure": "01.11.2026"}}
    assert (await api.post("/hex", json=body)).status == 401
    r = await api.post("/hex", json=body, headers=H)
    data = await r.json()
    assert r.status == 200 and data["status"] == "ok" and "med.pressure" in data["saved"]
    assert (await api.svc.days(TODAY, TODAY))[TODAY]["sleep_start"] == 23 * 60 + 40
    assert (await api.svc.med())["pressure"] == date(2026, 11, 1)


@pytest.mark.parametrize("body, err", [
    ({"date": "2026-11-02", "metrics": {"mood": 3}}, "ДД.ММ.ГГГГ"),
    ({"date": "02.11.2026"}, "metrics"),
    ({"date": "02.11.2026", "metrics": {"mood": 3, "pizza": 1}}, "pizza"),
    ({"date": "02.11.2026", "metrics": {"mood": 3}, "med": {"pressure": "вчера"}}, "med.pressure"),
    ({"date": "02.11.2026", "metrics": {"mood": 3}, "med": {"xray": "01.11.2026"}}, "xray"),
    ({"date": "03.11.2026", "metrics": {"mood": 3}}, "не наступила"),
])
async def test_api_hex_errors_write_nothing(api, body, err):
    r = await api.post("/hex", json=body, headers=H)
    assert r.status == 400 and err in (await r.json())["error"]
    assert (await api.svc.days(TODAY, TODAY)).get(TODAY, {}).get("mood") is None
    assert await api.svc.med() == {}


async def test_api_hex_disabled_404(db, tmp_path, aiohttp_client):
    async def report(day, reason):
        pass

    c = await aiohttp_client(create_app(db, TOKEN, tmp_path, report))
    assert (await c.post("/hex", json={}, headers=H)).status == 404
