"""Проснулся ли владелец (01.01.2027): redline/wake.py и GET /mari/wake, /mari/morning."""
from __future__ import annotations

import json
import time
from datetime import timedelta

import pytest

from redhead.redline.wake import KEY_LOG, check, decide
from tests.test_api import H
from tests.test_redline import MATRIX_H, T0, food_env, redline_client  # noqa: F401 — фикстуры

NO = dict(moves=0, charged=False, alarm=False, usual=False, active=False)


@pytest.mark.parametrize("hours, signs, show", [
    (4.0, {}, True),                       # долгий простой достаточен сам: ни зарядки, ни будильника
    (3.9, {}, False),
    (2.5, {"usual": True}, True),
    (2.5, {"alarm": True}, True),
    (2.5, {"charged": True}, True),
    (1.9, {"usual": True, "alarm": True, "charged": True}, False),
    (8.0, {"active": True}, False),        # записывал еду с другого устройства — не спал
    (8.0, {"moves": 1}, True),             # один раз встал
    (8.0, {"moves": 2}, False),
    (30.0, {}, False),
])
def test_decide(hours, signs, show):
    assert decide(hours, **{**NO, **signs})[0] is show


async def _sleep(db, days_ago: int, hours: float = 8) -> None:
    end = int((T0 - timedelta(days=days_ago)).timestamp())
    await db.execute("INSERT INTO hc_samples(kind, rec_id, start_ts, end_ts, value, label) VALUES ('sleep', ?, ?, ?, 1, '')",
                     (f"mi-{days_ago}", end - int(hours * 3600), end))


async def test_usual_hours(db, food_env):  # noqa: F811
    _, settings, _ = food_env
    await _sleep(db, 1)
    assert (await check(settings, 150, now=T0))["show"] is False  # одной ночи мало
    await _sleep(db, 2)
    assert (await check(settings, 150, now=T0))["show"] is True
    assert (await check(settings, 150, now=T0 + timedelta(hours=8)))["show"] is False  # днём он не спит
    log = json.loads(await settings.get(KEY_LOG))
    assert [x["show"] for x in log] == [False, True, False]


async def test_water_inside_means_awake(db, food_env):  # noqa: F811
    _, settings, _ = food_env

    async def water(minutes_ago: int) -> None:
        at = (T0 - timedelta(minutes=minutes_ago)).isoformat()
        await db.execute("INSERT INTO water_entries(ml, status, local_date, local_time, created_at) "
                         "VALUES (250, 'ok', '2026-11-01', '08:00', ?)", (at,))
    await water(475)  # выпил перед сном
    await water(2)    # и сразу после пробуждения
    assert (await check(settings, 480, now=T0))["show"] is True
    await water(200)
    assert (await check(settings, 480, now=T0))["show"] is False


async def test_wake_api(redline_client):  # noqa: F811
    r = await redline_client.get("/api/v1/redline/wake?idle_min=10", headers=MATRIX_H)
    assert r.status == 200 and await r.json() == {"show": False}
    r = await redline_client.get("/api/v1/redline/wake?idle_min=nan", headers=MATRIX_H)
    assert r.status == 400
    assert (await redline_client.get("/api/v1/redline/wake?idle_min=500")).status == 401
    assert (await redline_client.get("/api/v1/redline/morning")).status == 401


async def test_sleep_wanted(redline_client, db):  # noqa: F811
    """Сна нет — mi-sleep получает просьбу один раз; сон пришёл — экран узнаёт об этом."""
    c = redline_client
    for bad in ("nan", "-1", "", "99999"):
        assert (await c.get(f"/api/v1/redline/sleep?idle_min={bad}", headers=MATRIX_H)).status == 400
    assert (await c.get("/api/v1/redline/sleep?idle_min=500")).status == 401
    assert (await c.get("/health/wait")).status == 401
    assert await (await c.get("/health/wait", headers=H)).json() == {"sleep": False}
    r = await c.get("/api/v1/redline/sleep?idle_min=500", headers=MATRIX_H)
    assert await r.json() == {"ready": False}
    assert await (await c.get("/health/wait?timeout=5", headers=H)).json() == {"sleep": True}
    assert await (await c.get("/health/wait", headers=H)).json() == {"sleep": False}
    now = int(time.time())
    await db.execute("INSERT INTO hc_samples(kind, rec_id, start_ts, end_ts, value, label) VALUES ('sleep', 'mi-1', ?, ?, 1, '')",
                     (now - 8 * 3600, now - 600))
    r = await c.get("/api/v1/redline/sleep?idle_min=500", headers=MATRIX_H)
    assert await r.json() == {"ready": True}
