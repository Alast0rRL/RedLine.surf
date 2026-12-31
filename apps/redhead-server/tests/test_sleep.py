"""Мониторинг сна на экране RedHead: история kind=sleep, блок sleep в /dashboard, пропущенные дни."""
from __future__ import annotations

from datetime import timedelta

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
