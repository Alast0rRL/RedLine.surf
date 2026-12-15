"""Диагностика по требованию: сборка сводки, текст, netprobe, API и команда."""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timezone

import pytest
from aiohttp import web

from redhead import diagnostics, monitor
from redhead.api.server import create_app
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.service import FoodService
from redhead.redline.auth import MatrixAuth
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.push import RedlinePusher
from redhead.redline.service import RedlineService
from redhead.settings_repo import Settings

TOKEN = "x" * 32
MATRIX_TOKEN = "matrix-secret-token"
MATRIX_H = {"Authorization": f"Bearer {MATRIX_TOKEN}"}
OWNER = "@maksim:redline.surf"
T0 = datetime(2026, 11, 1, 3, 30, tzinfo=timezone.utc)
DAY = date(2026, 11, 1)


class Clock:
    def __init__(self, t=T0):
        self.t = t

    def __call__(self):
        return self.t


class FakeLLM:
    configured = False

    async def ask_json(self, system, user, model_cls):
        return None


@pytest.fixture(autouse=True)
def _reset_diag_cache():
    diagnostics._cache = None
    yield
    diagnostics._cache = None


@pytest.fixture
async def food_env(db):
    await seed_foods(db)
    settings = Settings(db, "Asia/Yekaterinburg")
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await settings.set(k, v)
    base = FoodBase(db)
    clock = Clock(T0)
    svc = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    return svc, settings, clock


@pytest.fixture
async def redline_client(db, food_env, aiohttp_client, aiohttp_server, tmp_path, monkeypatch):
    food, settings, _ = food_env
    feed = RedlineFeed(db, settings.lock)

    async def whoami(request: web.Request) -> web.Response:
        auth = request.headers.get("Authorization", "")
        if auth == f"Bearer {MATRIX_TOKEN}":
            return web.json_response({"user_id": OWNER})
        return web.json_response({"errcode": "M_UNKNOWN_TOKEN"}, status=401)

    app_hs = web.Application()
    app_hs.router.add_get("/_matrix/client/v3/account/whoami", whoami)
    hs = await aiohttp_server(app_hs)
    homeserver = str(hs.make_url("")).rstrip("/")

    auth = MatrixAuth(homeserver, OWNER)
    pusher = RedlinePusher("", feed, "@mari:redline.surf")
    dialog = RedlineDialog(food, chat_id=111, monitor_state=tmp_path / "monitor.json")
    redline = RedlineService(feed, auth, pusher, dialog, settings)

    async def report_error(day, reason):
        return None

    app = create_app(db, TOKEN, tmp_path / "media", report_error, db_lock=settings.lock,
                     redline=redline, monitor_state=tmp_path / "monitor.json")
    client = await aiohttp_client(app)
    client.feed = feed
    client.redline = redline
    client.dialog = dialog
    yield client
    await auth.close()
    await pusher.close()


def test_build_groups_and_down_since():
    results = {
        "vpn": "таймаут",
        "cdn": None,
        "relay8443": None,
        "fornex22": None,
        "chat": None,
        "matrix": "HTTP 502",
        "site": None,
        "cloud": None,
        "relay443": None,
        "disk": None,
        "backup": None,
    }
    state = {
        "checks": {
            "vpn": {"fails": 3, "down": True, "since": 1000.0},
            "matrix": {"fails": 2, "down": False, "since": 2000.0},
        }
    }
    d = diagnostics.build(results, ["chat.redline.surf: осталось 3 дн."], state, now=3000.0,
                          netprobe={"hy2": "hy2 OK g204=0.31 yt=0.40 dl=87"})
    assert d["fail"] == 2
    assert d["ok"] == len(results) - 2
    assert [g["title"] for g in d["groups"]] == ["VPN", "Сайты и чат", "Домашний сервер"]
    vpn = d["groups"][0]["items"][0]
    assert vpn["key"] == "vpn" and vpn["ok"] is False and vpn["down_since"] == 1000.0
    matrix = next(i for i in d["groups"][1]["items"] if i["key"] == "matrix")
    assert matrix["down_since"] is None  # down=False
    assert d["certs"] == ["chat.redline.surf: осталось 3 дн."]
    assert d["netprobe"]["hy2"].startswith("hy2 OK")


def test_text_ok_and_with_problems():
    ok = diagnostics.build({k: None for k in ("vpn", "chat", "disk")}, [], {}, now=0)
    t = diagnostics.text(ok)
    assert t.splitlines()[0] == "🩺 Диагностика: всё работает"
    assert "✅ Сертификаты в порядке" in t

    bad = diagnostics.build({"vpn": "нет ответа (curl 7)", "chat": None}, ["cert warn"],
                            {"checks": {"vpn": {"down": True, "since": 1710000000}}}, now=1710000600,
                            netprobe={"hy2": "hy2 OK g204=0.31 yt=0.40 dl=87"})
    t2 = diagnostics.text(bad)
    assert t2.startswith("🩺 Диагностика: проблем — 2")
    assert "❌ VPN (выход через Fornex) — нет ответа (curl 7) (лежит с" in t2
    assert "⚠️ cert warn" in t2
    assert "Замеры VPN (netprobe)" in t2
    assert "• hy2 OK g204=0.31 yt=0.40 dl=87" in t2


def test_read_netprobe_last_and_missing(tmp_path):
    log = tmp_path / "netprobe.log"
    log.write_text(
        "2026-12-14 21:05:01 hy2 OK g204=0.31 yt=0.40 dl=87\n"
        "2026-12-14 21:05:02 direct BAD g204=timeout yt=timeout dl=0\n"
        "2026-12-14 21:06:01 hy2 FAIL g204=timeout yt=timeout dl=0\n"
        "2026-12-14 21:06:01 cdn OK g204=0.20 yt=0.30 dl=90\n",
        encoding="utf-8",
    )
    got = diagnostics.read_netprobe(log)
    assert got["hy2"] == "hy2 FAIL g204=timeout yt=timeout dl=0"
    assert got["direct"] == "direct BAD g204=timeout yt=timeout dl=0"
    assert got["cdn"] == "cdn OK g204=0.20 yt=0.30 dl=90"
    assert "cascade" not in got

    assert diagnostics.read_netprobe(tmp_path / "missing.log") == {}


async def test_api_diagnostics(redline_client, monkeypatch):
    async def fake_checks():
        return {"chat": None, "vpn": "таймаут", "disk": None}

    async def fake_certs():
        return []

    monkeypatch.setattr(monitor, "run_checks", fake_checks)
    monkeypatch.setattr(monitor, "check_certs", fake_certs)
    monkeypatch.setattr(diagnostics, "read_netprobe", lambda *a, **k: {})

    r = await redline_client.get("/api/v1/redline/diagnostics?fresh=1", headers=MATRIX_H)
    assert r.status == 200
    data = await r.json()
    assert data["diagnostics"]["fail"] == 1
    assert data["diagnostics"]["ok"] == 2
    assert data["text"].startswith("🩺 Диагностика: проблем — 1")
    assert "VPN (выход через Fornex)" in data["text"]


async def test_dialog_vpn_command(redline_client, monkeypatch):
    async def fake_checks():
        return {"vpn": None, "chat": None}

    async def fake_certs():
        return []

    monkeypatch.setattr(monitor, "run_checks", fake_checks)
    monkeypatch.setattr(monitor, "check_certs", fake_certs)
    monkeypatch.setattr(diagnostics, "read_netprobe", lambda *a, **k: {})

    reply = await redline_client.dialog.reply("что с впн")
    assert reply.text.startswith("🩺")
    assert "Диагностика" in reply.text
