"""Мониторинг сна на экране RedHead: история kind=sleep, блок sleep в /dashboard, пропущенные дни."""
from __future__ import annotations

from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from redhead.api.server import create_app
from redhead.hex.service import HexService
from redhead.redline.dashboard import sleep_block, sleep_history_block

from tests.test_redline_dashboard import DAY, MATRIX_H, TOKEN, food_env, redline_client  # noqa: F401 — фикстуры


async def test_sleep_over_midnight_and_history(db, food_env):
    _, settings, clock = food_env
    hexes = HexService(db, settings, clock=clock)
    await hexes.save_metrics(DAY, {"sleep_start": "23:30", "sleep_end": "07:00"}, "watch")
    await hexes.save_metrics(DAY - timedelta(days=1), {"sleep_start": "00:40"}, "manual")  # нет подъёма

    h = await sleep_history_block(hexes, DAY, DAY)
    assert (h["kind"], h["goal_min"], h["goal_max"]) == ("sleep", 420, 540)
    assert [d["value"] for d in h["days"]] == [0] * 6 + [450]
    assert h["night"] == {"start": "23:30", "end": "07:00", "minutes": 450, "source": "watch"}
    assert h["last_day"] == DAY.isoformat()
    assert (await sleep_history_block(hexes, DAY - timedelta(days=1), DAY))["night"] is None


async def test_sleep_missing_days(db, food_env):
    _, settings, clock = food_env
    hexes = HexService(db, settings, clock=clock)
    assert await sleep_block(hexes, DAY) == {"today": None, "last_day": None, "days_missing": None}

    old = DAY - timedelta(days=5)
    await hexes.save_metrics(old, {"sleep_start": "00:40", "sleep_end": "08:00"}, "manual")
    assert await sleep_block(hexes, DAY) == {"today": None, "last_day": old.isoformat(), "days_missing": 5}

    await hexes.save_metrics(DAY, {"sleep_start": "01:00", "sleep_end": "08:00"}, "manual")
    block = await sleep_block(hexes, DAY)
    assert block["days_missing"] == 0 and block["today"]["minutes"] == 420


async def test_sleep_minutes_without_gaps(db, food_env):
    """Ночь из двух кусков: длительность — сам сон, без перерыва; дубль с телефона не удваивает."""
    _, settings, clock = food_env
    hexes = HexService(db, settings, clock=clock)
    tz = ZoneInfo(await settings.tz())

    def piece(rec_id, start, end):
        lo, hi = (datetime.combine(DAY, time.fromisoformat(t), tz) for t in (start, end))
        return {"metadata": {"id": rec_id}, "session_end_time": hi.isoformat(),
                "duration_seconds": (hi - lo).total_seconds(), "stages": [{"start_time": lo.isoformat()}]}

    await hexes.ingest_health({"sleep": [piece("mi-1", "00:30:20", "04:30:20"), piece("mi-2", "06:30:40", "08:30:40"),
                                         piece("phone", "00:30:20", "04:30:20")]})
    night = (await hexes.sleep_days(DAY, DAY))[DAY]
    assert (night["start"], night["end"], night["minutes"]) == (30, 510, 360)
    await settings.set("tz", "Asia/Vladivostok")  # уехал: старая ночь не меняется
    assert (await hexes.sleep_days(DAY, DAY))[DAY]["minutes"] == 360


async def test_cloud_wins_over_phone(db, food_env):
    """Шаги, сон и тренировка пришли и с телефона, и из облака — считаем только облачные."""
    _, settings, clock = food_env
    hexes = HexService(db, settings, clock=clock)
    tz = ZoneInfo(await settings.tz())

    def at(t):
        return datetime.combine(DAY, time.fromisoformat(t), tz).isoformat()

    def both(rec, phone=None):
        return [{**rec, "metadata": {"id": "mi-1"}}, {**rec, **(phone or {}), "metadata": {"id": "phone"}}]

    await hexes.ingest_health({
        "steps": both({"start_time": at("00:00"), "end_time": at("09:00"), "count": 2463}, {"count": 529}),
        "sleep": both({"session_end_time": at("08:00"), "duration_seconds": 2 * 3600}),  # 2 ч — не ночь, даже с дублем
        "exercise": both({"start_time": at("08:10"), "end_time": at("08:40"), "type": "WALKING"})})
    assert (await hexes.days(DAY, DAY))[DAY] == {"steps": 2463, "cardio_moderate_min": 30, "cardio_vigorous_min": 0}


async def test_old_sleep_is_kept(db, food_env):
    """Сон старше 60 дней принимается и не вычищается; шаги за такой день не пересчитываются."""
    _, settings, clock = food_env
    hexes = HexService(db, settings, clock=clock)
    old = DAY - timedelta(days=150)
    end = datetime.combine(old, time(8), ZoneInfo(await settings.tz()))
    night = {"sleep": [{"metadata": {"id": "mi-1"}, "session_end_time": end.isoformat(), "duration_seconds": 8 * 3600}],
             "steps": [{"start_time": end.isoformat(), "end_time": end.isoformat(), "count": 5}]}
    assert await hexes.ingest_health(night) == {old.isoformat(): ["sleep_start", "sleep_end"]}
    await hexes.ingest_health({})
    cur = await db.execute("SELECT kind FROM hc_samples")
    assert [r["kind"] for r in await cur.fetchall()] == ["sleep"]
    assert (await hexes.sleep_days(old, old))[old]["minutes"] == 480


async def test_api_sleep_without_service(redline_client):
    r = await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["sleep"] is None
    r = await redline_client.get("/api/v1/redline/history?kind=sleep", headers=MATRIX_H)
    assert r.status == 404


async def test_api_sleep(db, redline_client, aiohttp_client, tmp_path):
    hexes = HexService(db, redline_client.settings, clock=redline_client.food.clock)
    await hexes.save_metrics(DAY, {"sleep_start": "23:30", "sleep_end": "07:00"}, "watch")

    async def report(day, reason):
        return None

    app = create_app(db, TOKEN, tmp_path / "media", report, db_lock=redline_client.settings.lock,
                     redline=redline_client.redline, hexes=hexes)
    client = await aiohttp_client(app)

    r = await client.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert (await r.json())["sleep"]["today"]["minutes"] == 450
    r = await client.get("/api/v1/redline/history?kind=sleep", headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["night"]["end"] == "07:00"

    async def broken(start, end):
        raise RuntimeError("сбой")

    hexes.sleep_days = broken  # сбой сна не роняет экран
    r = await client.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["sleep"] is None
