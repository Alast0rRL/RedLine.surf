"""Данные часов из Health Connect: POST /health, пересчёт дня, зоны пульса (SPEC 0.15)."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from redhead.api.server import create_app
from redhead.hex.health import Sample, cardio_minutes, day_metrics, exercise_kind, parse_payload, parse_ts
from redhead.hex.service import HexService
from redhead.settings_repo import Settings
from tests.test_hex import H, NOON, TODAY, TOKEN, TZ
from tests.test_reminders import Clock

ZONE = ZoneInfo(TZ)  # UTC+3, как у владельца в тестах
HR_MAX = 190  # 64 % = 121.6, 77 % = 146.3


def iso(h: int, m: int = 0, day: date = TODAY) -> str:
    """Местное время дня TODAY (UTC+3) → ISO с поясом, как присылает HC Webhook."""
    return datetime(day.year, day.month, day.day, h, m, tzinfo=ZONE).isoformat()


def hr_run(start_h: int, minutes: int, bpm: float) -> list[dict]:
    return [{"time": iso(start_h, m), "avg": bpm} for m in range(minutes)]


@pytest.fixture
async def svc(db):
    return HexService(db, Settings(db, TZ), None, Clock(NOON), hr_max=HR_MAX)


@pytest.fixture
async def api(db, tmp_path, aiohttp_client, svc):
    async def report(day, reason):
        pass

    c = await aiohttp_client(create_app(db, TOKEN, tmp_path, report, hexes=svc))
    c.svc = svc
    return c


# ------------------------------------------------------------------ чистые функции
def test_parse_ts():
    assert parse_ts("2026-11-02T00:00:00Z") == parse_ts("2026-11-02T03:00:00+03:00")
    assert parse_ts(1_800_000_000) == parse_ts(1_800_000_000_000)  # миллисекунды
    assert parse_ts("вчера") is None and parse_ts(True) is None and parse_ts(None) is None


def test_cardio_needs_a_real_bout():
    # 9 минут бега — не тренировка; 10 — тренировка. Минуты ≥ 77 % — интенсивные
    assert cardio_minutes({m: 150 for m in range(9)}, HR_MAX) == (0, 0)
    assert cardio_minutes({m: 150 for m in range(10)}, HR_MAX) == (0, 10)
    mixed = {**{m: 130 for m in range(6)}, **{m: 150 for m in range(6, 12)}}
    assert cardio_minutes(mixed, HR_MAX) == (6, 6)
    assert cardio_minutes({m: 100 for m in range(60)}, HR_MAX) == (0, 0)  # ниже 64 % — не нагрузка


def test_cardio_gap_breaks_or_keeps_bout():
    ok = {m: 130 for m in list(range(5)) + list(range(7, 12))}  # провал в 1 минуту (2 мин между отсчётами) — не рвёт
    assert cardio_minutes(ok, HR_MAX) == (10, 0)
    broken = {m: 130 for m in list(range(5)) + list(range(15, 20))}  # 10 минут тишины — две короткие половины
    assert cardio_minutes(broken, HR_MAX) == (0, 0)


def test_parse_payload_skips_garbage():
    samples, deleted = parse_payload({
        "steps": [{"count": 100, "start_time": iso(8), "end_time": iso(9)}, {"count": "много"}, "мусор"],
        "heart_rate": [{"time": iso(8), "bpm": 70}, {"time": iso(8), "avg": 999}],
        "weight": [{"kilograms": 80, "time": iso(8)}],  # чужой тип — игнор
        "deleted": [{"type": "steps", "id": "x"}, {"type": "steps"}],
    })
    assert [s.kind for s in samples] == ["steps", "hr"] and deleted == [("steps", "x")]


def test_day_metrics_sleep_and_strength():
    night = Sample("sleep", "a", parse_ts(iso(23, 40, TODAY - timedelta(days=1))), parse_ts(iso(7, 15)), 7.5 * 3600)
    nap = Sample("sleep", "b", parse_ts(iso(14)), parse_ts(iso(15)), 3600)  # дневной сон ночью не считается
    gym = Sample("ex", "c", parse_ts(iso(18)), parse_ts(iso(19)), 3600, "STRENGTH_TRAINING")
    run = Sample("ex", "d", parse_ts(iso(10)), parse_ts(iso(11)), 3600, "RUNNING")
    m = day_metrics({"sleep": [night, nap], "ex": [gym, run]}, ZONE, HR_MAX)
    assert m == {"sleep_start": 23 * 60 + 40, "sleep_end": 7 * 60 + 15, "strength_min": 60,
                 "cardio_moderate_min": 0, "cardio_vigorous_min": 60}  # час бега = час интенсивного кардио


def test_day_metrics_merges_split_night():
    """Ночь кусками (как у часов 09.11.2026): 23:00–23:50, 0:30–5:00, 8:30–9:10, 9:30–11:00 → одна ночь
    23:00–11:00; кусок, закончившийся вчера, приходит только для склейки."""
    y = TODAY - timedelta(days=1)
    parts = [Sample("sleep", "a", parse_ts(iso(23, 0, y)), parse_ts(iso(23, 50, y)), 50 * 60),
             Sample("sleep", "b", parse_ts(iso(0, 30)), parse_ts(iso(5)), 4.5 * 3600),
             Sample("sleep", "c", parse_ts(iso(8, 30)), parse_ts(iso(9, 10)), 40 * 60),
             Sample("sleep", "d", parse_ts(iso(9, 30)), parse_ts(iso(11)), 1.5 * 3600)]
    day_start = parse_ts(iso(0, 0))
    m = day_metrics({"sleep": parts}, ZONE, HR_MAX, sleep_from=day_start)
    assert (m["sleep_start"], m["sleep_end"]) == (23 * 60, 11 * 60)
    # Вчерашний вечер сам по себе ночью этого дня не считается
    assert day_metrics({"sleep": parts[:1]}, ZONE, HR_MAX, sleep_from=day_start) == {}
    # Перерыв больше 4 ч — разные сны: берётся больший
    late = Sample("sleep", "e", parse_ts(iso(14)), parse_ts(iso(18)), 4 * 3600)
    m = day_metrics({"sleep": [parts[1], late]}, ZONE, HR_MAX)
    assert (m["sleep_start"], m["sleep_end"]) == (0 * 60 + 30, 5 * 60)


# ------------------------------------------------------------------ сервис и API
BODY = {
    "timestamp": iso(11), "app_version": "1", "timezone": TZ,
    "steps": [{"count": 3000, "start_time": iso(8), "end_time": iso(9), "metadata": {"id": "s1"}},
              {"count": 2500, "start_time": iso(9), "end_time": iso(10), "metadata": {"id": "s2"}}],
    "sleep": [{"session_end_time": iso(7, 15), "duration_seconds": 27000,
               "stages": [{"stage": "light", "start_time": iso(23, 45, TODAY - timedelta(days=1)),
                           "end_time": iso(0, 30), "duration_seconds": 2700}]}],
    "heart_rate": hr_run(10, 30, 150) + hr_run(12, 5, 150),  # 30 минут бега и 5-минутный всплеск
}


async def test_api_health_requires_token(api):
    assert (await api.post("/health", json=BODY)).status == 401
    assert (await api.post("/health", data="не json", headers=H)).status == 400


async def test_api_health_computes_day(api):
    r = await api.post("/health", json=BODY, headers=H)
    assert r.status == 200
    data = await r.json()
    assert sorted(data["days"][TODAY.isoformat()]) == [
        "cardio_moderate_min", "cardio_vigorous_min", "sleep_end", "sleep_start", "steps"]
    day = (await api.svc.days(TODAY, TODAY))[TODAY]
    assert day["steps"] == 5500 and day["sleep_start"] == 23 * 60 + 45 and day["sleep_end"] == 7 * 60 + 15
    assert day["cardio_vigorous_min"] == 30 and day["cardio_moderate_min"] == 0  # всплеск 5 минут не в счёт


async def test_health_accumulates_and_resend_is_idempotent(api):
    """Приложение шлёт только новое: шаги суммируются с прежними, повтор той же записи ничего не удваивает."""
    await api.post("/health", json={"steps": BODY["steps"][:1]}, headers=H)
    await api.post("/health", json={"steps": BODY["steps"][1:]}, headers=H)
    await api.post("/health", json={"steps": BODY["steps"]}, headers=H)  # повтор обеих
    assert (await api.svc.days(TODAY, TODAY))[TODAY]["steps"] == 5500
    # Удаление записи в Health Connect уменьшает шаги
    await api.post("/health", json={"deleted": [{"type": "steps", "id": "s2"}]}, headers=H)
    assert (await api.svc.days(TODAY, TODAY))[TODAY]["steps"] == 3000


async def test_health_does_not_overwrite_manual_or_kaizen(api):
    await api.svc.save_metrics(TODAY, {"steps": 1234}, "manual")
    await api.post("/health", json=BODY, headers=H)
    day = (await api.svc.days(TODAY, TODAY))[TODAY]
    assert day["steps"] == 1234 and day["sleep_end"] == 7 * 60 + 15  # своё осталось, остальное пришло с часов


async def test_health_old_and_future_days_ignored(api):
    old = TODAY - timedelta(days=100)
    r = await api.post("/health", json={"steps": [{"count": 10, "start_time": iso(8, 0, old), "end_time": iso(9, 0, old)},
                                                  {"count": 10, "start_time": iso(8, 0, TODAY + timedelta(days=2)),
                                                   "end_time": iso(9, 0, TODAY + timedelta(days=2))}]}, headers=H)
    assert r.status == 200 and (await r.json())["days"] == {}


async def test_health_disabled_404(db, tmp_path, aiohttp_client):
    async def report(day, reason):
        pass

    c = await aiohttp_client(create_app(db, TOKEN, tmp_path, report))
    assert (await c.post("/health", json=BODY, headers=H)).status == 404


def test_exercise_kind_word_and_number():
    assert [exercise_kind(x) for x in ("STRENGTH_TRAINING", "70", "running", "56", "walking", "79", "yoga", "")] ==         ["strength", "strength", "vigorous", "vigorous", "moderate", "moderate", "other", ""[:0] or "other"]


def test_day_metrics_cardio_from_exercise_and_hr_take_max():
    walk = Sample("ex", "w", parse_ts(iso(9)), parse_ts(iso(10)), 3600, "79")
    run = Sample("ex", "r", parse_ts(iso(18)), parse_ts(iso(18, 20)), 1200, "RUNNING")
    m = day_metrics({"ex": [walk, run]}, ZONE, HR_MAX)
    assert m["cardio_moderate_min"] == 60 and m["cardio_vigorous_min"] == 20
    hr = [Sample("hr", str(i), parse_ts(iso(12, i)), parse_ts(iso(12, i)), 150) for i in range(30)]
    m = day_metrics({"ex": [walk], "hr": hr}, ZONE, HR_MAX)  # 30 минут по пульсу, 60 по ходьбе: берём большее
    assert m["cardio_moderate_min"] == 60 and m["cardio_vigorous_min"] == 30


async def test_steps_without_id_replace_by_start(api):
    """Накопленный итог без id: тот же старт с новым концом заменяет, а не прибавляется (было 361 + 361)."""
    for end_h in (10, 11):
        await api.post("/health", json={"steps": [{"count": 100 * end_h, "start_time": iso(8), "end_time": iso(end_h)}]},
                       headers=H)
    assert (await api.svc.days(TODAY, TODAY))[TODAY]["steps"] == 1100
