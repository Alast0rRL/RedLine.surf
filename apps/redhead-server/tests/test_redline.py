"""Redline (SPEC 0.36): лента, авторизация Matrix, push, API и диалог."""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone

import pytest
from aiohttp import web

from redhead import monitor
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
DELIVERY_H = {"Authorization": f"Bearer {TOKEN}"}
MATRIX_TOKEN = "matrix-secret-token"
MATRIX_H = {"Authorization": f"Bearer {MATRIX_TOKEN}"}
OWNER = "@maksim:redline.surf"

# 01.11.2026 08:30 по Екатеринбургу (UTC+5)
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


@pytest.fixture
async def food_env(db):
    """FoodService на временной БД (как в test_food_service), без модели."""
    await seed_foods(db)
    settings = Settings(db, "Asia/Yekaterinburg")
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await settings.set(k, v)
    base = FoodBase(db)
    clock = Clock(T0)
    svc = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    return svc, settings, clock


# ------------------------------------------------------------------ feed

async def test_feed_add_list_last_id(db):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    assert await feed.last_id() == 0
    assert await feed.list() == []

    a = await feed.add("in", "text", "привет")
    b = await feed.add("out", "reply", "ответ")
    c = await feed.add("out", "reminder", "напоминание")

    assert a["id"] == 1 and a["direction"] == "in" and a["kind"] == "text"
    assert a["text"] == "привет" and a["at"]
    assert await feed.last_id() == 3

    # after_id == 0 — хвост в порядке возрастания id
    tail = await feed.list(after_id=0, limit=2)
    assert [x["id"] for x in tail] == [2, 3]
    # after_id > 0 — записи после него по возрастанию
    after = await feed.list(after_id=1, limit=10)
    assert [x["id"] for x in after] == [2, 3]
    assert await feed.list(after_id=3) == []


async def test_feed_devices_upsert_and_delete(db):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    await feed.save_device("app1", "pk1", {"url": "https://push", "k": 1})
    await feed.save_device("app1", "pk2", {"url": "https://push2"})
    # upsert по pushkey
    await feed.save_device("app1", "pk1", {"url": "https://new"})
    devs = await feed.devices()
    assert [(d["app_id"], d["pushkey"], d["data"]["url"]) for d in devs] == [
        ("app1", "pk1", "https://new"), ("app1", "pk2", "https://push2")]
    await feed.delete_devices(["pk2", "missing"])
    assert [d["pushkey"] for d in await feed.devices()] == ["pk1"]
    await feed.delete_devices([])  # пустой список — не ошибка


# ------------------------------------------------------------------ MatrixAuth

async def _start_whoami(aiohttp_server, handler):
    app = web.Application()
    app.router.add_get("/_matrix/client/v3/account/whoami", handler)
    server = await aiohttp_server(app)
    return str(server.make_url("")).rstrip("/")


async def test_matrix_auth_owner_other_and_cache(aiohttp_server):
    calls = {"n": 0}

    async def whoami(request: web.Request) -> web.Response:
        calls["n"] += 1
        auth = request.headers.get("Authorization", "")
        if auth == f"Bearer {MATRIX_TOKEN}":
            return web.json_response({"user_id": OWNER})
        if auth == "Bearer stranger":
            return web.json_response({"user_id": "@other:redline.surf"})
        return web.json_response({"errcode": "M_UNKNOWN_TOKEN"}, status=401)

    base = await _start_whoami(aiohttp_server, whoami)
    auth = MatrixAuth(base, OWNER)
    try:
        assert await auth.check(MATRIX_TOKEN) is True
        # Повторный вызов — из кэша, без нового запроса к homeserver
        assert await auth.check(MATRIX_TOKEN) is True
        assert calls["n"] == 1

        assert await auth.check("stranger") is False
        assert await auth.check("bad") is False
        # Пустой/слишком длинный токен — сразу False, без запроса
        before = calls["n"]
        assert await auth.check("") is False
        assert await auth.check("x" * 5000) is False
        assert calls["n"] == before
    finally:
        await auth.close()


async def test_matrix_auth_network_error_not_cached(aiohttp_server):
    # Реальная сетевая ошибка (сервер недоступен) — не кэшируется
    calls2 = {"n": 0}

    async def ok(request: web.Request) -> web.Response:
        calls2["n"] += 1
        return web.json_response({"user_id": OWNER})

    base2 = await _start_whoami(aiohttp_server, ok)
    bad = MatrixAuth("http://127.0.0.1:1", OWNER)  # несуществующий порт
    try:
        assert await bad.check(MATRIX_TOKEN) is False
        # подменяем на рабочий сервер: если бы закэшировали False, второй вызов не пошёл бы в сеть
        bad.homeserver_url = base2
        bad._session = None  # сбросить сессию на старый адрес
        assert await bad.check(MATRIX_TOKEN) is True
        assert calls2["n"] == 1
    finally:
        await bad.close()


# ------------------------------------------------------------------ push

async def test_pusher_sends_and_deletes_rejected(aiohttp_server, db):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    await feed.save_device("app", "good", {"url": "u1"})
    await feed.save_device("app", "bad", {"url": "u2"})
    seen: list[dict] = []

    async def notify(request: web.Request) -> web.Response:
        body = await request.json()
        seen.append(body)
        return web.json_response({"rejected": ["bad"]})

    app = web.Application()
    app.router.add_post("/_matrix/push/v1/notify", notify)
    server = await aiohttp_server(app)
    pusher = RedlinePusher(str(server.make_url("/_matrix/push/v1/notify")), feed, "@mari:redline.surf")
    try:
        n = await pusher.send(42, "привет" * 100)  # длинный текст должен обрезаться
        assert n == 2
        assert len(seen) == 1
        notif = seen[0]["notification"]
        assert notif["event_id"] == "$mari-42"
        assert notif["room_id"] == "!mari:redline"
        assert notif["sender"] == "@mari:redline.surf"
        assert notif["content"]["body"] == ("привет" * 100)[:300]
        assert "section" not in notif["content"]  # без раздела — главный экран
        assert {d["pushkey"] for d in notif["devices"]} == {"good", "bad"}
        # отклонённый ключ удалён
        assert [d["pushkey"] for d in await feed.devices()] == ["good"]
        # раздел экрана, который откроет нажатие на уведомление
        await pusher.send(43, "Пора пить воду", "water")
        assert seen[-1]["notification"]["content"]["section"] == "water"
    finally:
        await pusher.close()


async def test_pusher_no_devices_or_empty_url(db):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    pusher = RedlinePusher("", feed, "@mari:redline.surf")
    assert await pusher.send(1, "x") == 0
    pusher2 = RedlinePusher("http://127.0.0.1:1/notify", feed, "@mari:redline.surf")
    # url задан, но устройств нет — запроса быть не должно, вернётся 0
    assert await pusher2.send(1, "x") == 0
    await pusher.close()
    await pusher2.close()


# ------------------------------------------------------------------ dialog

async def test_dialog_water_and_today(food_env):
    food, settings, _ = food_env
    dialog = RedlineDialog(food, chat_id=111)
    r = await dialog.reply("вода 300")
    assert "+300" in r
    r2 = await dialog.reply("итоги")
    # вода учлась в сводке
    assert "300" in r2


async def test_dialog_meal_and_cancel(food_env):
    food, settings, _ = food_env
    dialog = RedlineDialog(food, chat_id=111)
    r = await dialog.reply("2 яйца и гречка 150 г")
    assert "ккал" in r.lower()
    # порция создана и сразу подтверждена (after_meal=True) — попала в итоги
    s = await food.summary(DAY)
    assert s.eaten.kcal > 0
    eaten_before = s.eaten.kcal

    r2 = await dialog.reply("отмена")
    assert "Удалено" in r2
    s2 = await food.summary(DAY)
    assert s2.eaten.kcal < eaten_before

    # повторная отмена — нечего отменять
    r3 = await dialog.reply("отмена")
    assert "Нечего отменять" in r3


async def test_dialog_unknown_text(food_env):
    food, settings, _ = food_env
    dialog = RedlineDialog(food, chat_id=111)
    r = await dialog.reply("абракадабра непонятно")
    # Если парсер не смог выделить продукты — «Не нашла». Если выделил, но модель недоступна,
    # FoodService создаёт pending-позицию (досчитаю позже) — это поведение сервиса еды.
    assert ("Не нашла" in r) or ("досчитаю позже" in r) or ("ккал" in r.lower())


# ------------------------------------------------------------------ API

@pytest.fixture
async def redline_client(db, food_env, aiohttp_client, aiohttp_server, tmp_path):
    food, settings, _ = food_env
    feed = RedlineFeed(db, settings.lock)

    async def whoami(request: web.Request) -> web.Response:
        auth = request.headers.get("Authorization", "")
        if auth == f"Bearer {MATRIX_TOKEN}":
            return web.json_response({"user_id": OWNER})
        return web.json_response({"errcode": "M_UNKNOWN_TOKEN"}, status=401)

    base = await _start_whoami(aiohttp_server, whoami)
    auth = MatrixAuth(base, OWNER)

    pushes: list[dict] = []

    async def push(request: web.Request) -> web.Response:
        pushes.append(await request.json())
        return web.json_response({"rejected": []})

    papp = web.Application()
    papp.router.add_post("/_matrix/push/v1/notify", push)
    pserver = await aiohttp_server(papp)
    pusher = RedlinePusher(str(pserver.make_url("/_matrix/push/v1/notify")), feed, "@mari:redline.surf")

    water_closed = {"n": 0}

    async def on_water():
        water_closed["n"] += 1

    dialog = RedlineDialog(food, chat_id=111, on_water=on_water)
    redline = RedlineService(feed, auth, pusher, dialog, settings)

    async def report(day, reason):
        return None

    app = create_app(db, TOKEN, tmp_path / "media", report, db_lock=settings.lock, redline=redline,
                     monitor_state=tmp_path / "monitor.json")
    client = await aiohttp_client(app)
    client.redline = redline
    client.food = food
    client.pushes = pushes
    client.monitor_state = tmp_path / "monitor.json"
    client.water_closed = water_closed
    client.media_root = tmp_path / "media"
    yield client
    await auth.close()
    await pusher.close()


async def test_api_redline_unauthorized(redline_client):
    # без токена / с чужим токеном — 401
    r = await redline_client.get("/api/v1/redline/summary")
    assert r.status == 401
    r = await redline_client.get("/api/v1/redline/summary", headers={"Authorization": "Bearer bad"})
    assert r.status == 401
    # DELIVERY_TOKEN не действует на redline-маршрутах
    r = await redline_client.get("/api/v1/redline/summary", headers=DELIVERY_H)
    assert r.status == 401


async def _proxy_client(redline_client, db, aiohttp_client, tmp_path, header):
    """Второе приложение над тем же RedlineService, но с заголовком Redline ID (Caddy forward_auth)."""
    app = create_app(db, TOKEN, tmp_path / "media2", _noop_report, db_lock=redline_client.redline.settings.lock,
                     redline=redline_client.redline, redline_proxy_user_header=header)
    return await aiohttp_client(app)


async def _noop_report(day, reason):
    return None


async def test_api_proxy_user_header_ok(redline_client, db, aiohttp_client, tmp_path):
    c = await _proxy_client(redline_client, db, aiohttp_client, tmp_path, "Remote-User")
    r = await c.get("/api/v1/redline/summary", headers={"Remote-User": " maksim "})
    assert r.status == 200


async def test_api_proxy_user_header_wrong_user(redline_client, db, aiohttp_client, tmp_path):
    c = await _proxy_client(redline_client, db, aiohttp_client, tmp_path, "Remote-User")
    r = await c.get("/api/v1/redline/summary", headers={"Remote-User": "stranger"})
    assert r.status == 401
    # неверный заголовок не должен проваливаться в проверку токена
    r = await c.get("/api/v1/redline/summary", headers={"Remote-User": "stranger", **MATRIX_H})
    assert r.status == 401


async def test_api_proxy_user_header_off_is_ignored(redline_client, db, aiohttp_client, tmp_path):
    c = await _proxy_client(redline_client, db, aiohttp_client, tmp_path, "")
    r = await c.get("/api/v1/redline/summary", headers={"Remote-User": "maksim"})
    assert r.status == 401


async def test_api_proxy_user_header_absent_uses_token(redline_client, db, aiohttp_client, tmp_path):
    c = await _proxy_client(redline_client, db, aiohttp_client, tmp_path, "Remote-User")
    assert (await c.get("/api/v1/redline/summary", headers=MATRIX_H)).status == 200
    assert (await c.get("/api/v1/redline/summary")).status == 401


async def test_api_tokens_do_not_cross(redline_client):
    # matrix-токен не работает на старых маршрутах
    r = await redline_client.get("/api/v1/inbox/pending", headers=MATRIX_H)
    assert r.status == 401
    # delivery-токен работает на старых маршрутах как раньше
    r = await redline_client.get("/api/v1/inbox/pending", headers=DELIVERY_H)
    assert r.status == 200


async def test_api_summary(redline_client):
    r = await redline_client.get("/api/v1/redline/summary", headers=MATRIX_H)
    assert r.status == 200
    data = await r.json()
    assert data["day"] == DAY.isoformat()
    assert data["water_ml"] == 0
    assert data["water_goal_ml"] == 2000
    assert data["kcal"] == 0
    assert data["drafts_kcal"] == 0
    assert data["channel"] == "redline"
    assert "Итоги" in data["text"]


async def test_api_message_water_flow(redline_client):
    r = await redline_client.post("/api/v1/redline/message", json={"text": "вода 300"}, headers=MATRIX_H)
    assert r.status == 200
    data = await r.json()
    items = data["items"]
    assert len(items) == 2
    assert items[0]["direction"] == "in" and items[0]["kind"] == "text" and items[0]["text"] == "вода 300"
    assert items[1]["direction"] == "out" and items[1]["kind"] == "reply"
    assert "+300" in items[1]["text"]
    # вода реально записалась
    s = await redline_client.food.summary(DAY)
    assert s.water_ml == 300
    # хук on_water вызван (закрытие напоминаний)
    assert redline_client.water_closed["n"] == 1

    # summary отражает воду
    r2 = await redline_client.get("/api/v1/redline/summary", headers=MATRIX_H)
    d2 = await r2.json()
    assert d2["water_ml"] == 300


async def test_api_feed_after_id_and_wait(redline_client):
    # пустая лента
    r = await redline_client.get("/api/v1/redline/feed", headers=MATRIX_H)
    data = await r.json()
    assert data["items"] == [] and data["last_id"] == 0

    await redline_client.post("/api/v1/redline/message", json={"text": "вода 200"}, headers=MATRIX_H)
    r = await redline_client.get("/api/v1/redline/feed?after_id=0&limit=10", headers=MATRIX_H)
    data = await r.json()
    assert len(data["items"]) == 2
    last = data["last_id"]
    assert last == data["items"][-1]["id"]

    # only after
    r = await redline_client.get(f"/api/v1/redline/feed?after_id={data['items'][0]['id']}", headers=MATRIX_H)
    d2 = await r.json()
    assert [x["id"] for x in d2["items"]] == [data["items"][1]["id"]]

    # wait возвращает сразу, если since отличается
    r = await redline_client.get("/api/v1/redline/wait?since=0&timeout=5", headers=MATRIX_H)
    assert (await r.json())["last_id"] == last

    # wait по таймауту, если ничего нового
    r = await redline_client.get(f"/api/v1/redline/wait?since={last}&timeout=0", headers=MATRIX_H)
    assert (await r.json())["last_id"] == last


async def test_api_wait_wakes_on_new_message(redline_client):
    r = await redline_client.get("/api/v1/redline/feed", headers=MATRIX_H)
    last = (await r.json())["last_id"]

    async def later():
        await asyncio.sleep(0.2)
        await redline_client.post("/api/v1/redline/message", json={"text": "вода 100"}, headers=MATRIX_H)

    task = asyncio.create_task(later())
    r = await redline_client.get(f"/api/v1/redline/wait?since={last}&timeout=5", headers=MATRIX_H)
    data = await r.json()
    await task
    assert data["last_id"] > last


async def test_api_devices_save_delete_and_validation(redline_client):
    # сохранить
    r = await redline_client.post("/api/v1/redline/devices",
                                  json={"app_id": "app", "pushkey": "pk1", "data": {"url": "https://x"}},
                                  headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["ok"] is True
    devs = await redline_client.redline.feed.devices()
    assert len(devs) == 1 and devs[0]["pushkey"] == "pk1"

    # удалить
    r = await redline_client.request("DELETE", "/api/v1/redline/devices", json={"pushkey": "pk1"}, headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["ok"] is True
    assert await redline_client.redline.feed.devices() == []

    # валидация
    bads = [
        {"app_id": "", "pushkey": "pk", "data": {}},
        {"app_id": "a", "pushkey": "", "data": {}},
        {"app_id": "a", "pushkey": "pk", "data": "no"},
        {"app_id": "a", "pushkey": "pk"},  # нет data
    ]
    for body in bads:
        r = await redline_client.post("/api/v1/redline/devices", json=body, headers=MATRIX_H)
        assert r.status == 400
    r = await redline_client.request("DELETE", "/api/v1/redline/devices", json={"pushkey": ""}, headers=MATRIX_H)
    assert r.status == 400


async def test_api_channel_set_and_validation(redline_client):
    r = await redline_client.post("/api/v1/redline/channel", json={"value": "both"}, headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["channel"] == "redline"
    # summary отражает
    d = await (await redline_client.get("/api/v1/redline/summary", headers=MATRIX_H)).json()
    assert d["channel"] == "redline"

    # Тело канала больше не читается: любой value отдаёт Redline
    r = await redline_client.post("/api/v1/redline/channel", json={"value": "wat"}, headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["channel"] == "redline"
    # неверный тип тела
    r = await redline_client.post("/api/v1/redline/message", json={"text": ""}, headers=MATRIX_H)
    assert r.status == 400
    r = await redline_client.post("/api/v1/redline/message", json={"text": "x" * 2001}, headers=MATRIX_H)
    assert r.status == 400


async def test_api_message_food_creates_meal(redline_client):
    r = await redline_client.post("/api/v1/redline/message",
                                  json={"text": "2 яйца и гречка 150 г"}, headers=MATRIX_H)
    assert r.status == 200
    items = (await r.json())["items"]
    assert items[0]["kind"] == "text"
    assert items[1]["kind"] == "reply"
    assert "ккал" in items[1]["text"].lower()
    s = await redline_client.food.summary(DAY)
    assert s.eaten.kcal > 0


# ------------------------------------------------------------------ мониторинг

async def test_feed_exclude_kinds_and_list_kind(db):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    await feed.add("out", "reply", "a")      # 1
    await feed.add("out", "monitor", "m1")   # 2
    await feed.add("out", "monitor", "m2")   # 3
    await feed.add("out", "reply", "b")      # 4
    assert [x["id"] for x in await feed.list(exclude_kinds=("monitor",))] == [1, 4]
    assert [x["id"] for x in await feed.list(after_id=1, exclude_kinds=("monitor",))] == [4]
    assert await feed.last_id() == 4
    await feed.add("out", "monitor", "m3")   # 5
    assert await feed.last_id(exclude_kinds=("monitor",)) == 4
    # новые первыми, листание в прошлое
    assert [x["id"] for x in await feed.list_kind("monitor")] == [5, 3, 2]
    assert [x["id"] for x in await feed.list_kind("monitor", before_id=5, limit=1)] == [3]
    assert await feed.list_kind("nope") == []


async def test_api_feed_and_wait_hide_monitor(redline_client):
    await redline_client.redline.record("monitor", "🔴 Чат упал")
    d = await (await redline_client.get("/api/v1/redline/feed", headers=MATRIX_H)).json()
    assert d["items"] == [] and d["last_id"] == 0
    r = await redline_client.get("/api/v1/redline/wait?since=0&timeout=0", headers=MATRIX_H)
    assert (await r.json())["last_id"] == 0


async def test_api_monitor_history_toggle_and_status(redline_client):
    import json
    url = "/api/v1/redline/monitor"
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert d == {"items": [], "notify": True, "status": {"down": [], "last_run": None}}

    await redline_client.redline.record("monitor", "первое")
    await redline_client.redline.record("reply", "не мониторинг")
    await redline_client.redline.record("monitor", "второе")
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert [x["text"] for x in d["items"]] == ["второе", "первое"]  # новые первыми
    assert set(d["items"][0]) == {"id", "at", "direction", "kind", "text", "actions", "image"}
    d = await (await redline_client.get(f"{url}?before_id={d['items'][0]['id']}&limit=5", headers=MATRIX_H)).json()
    assert [x["text"] for x in d["items"]] == ["первое"]

    # статус из файла состояния мониторинга
    redline_client.monitor_state.write_text(json.dumps({
        "last_run": 1000.5,
        "checks": {"chat": {"fails": 2, "down": True, "since": 900.0},
                   "vpn": {"fails": 0, "down": False}},
    }), encoding="utf-8")
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert d["status"] == {"down": [{"key": "chat", "title": monitor.TITLES.get("chat", "chat"),
                                     "since": 900.0}], "last_run": 1000.5}

    # переключатель
    r = await redline_client.post(url, json={"notify": False}, headers=MATRIX_H)
    assert r.status == 200 and await r.json() == {"notify": False}
    assert (await (await redline_client.get(url, headers=MATRIX_H)).json())["notify"] is False
    assert (await (await redline_client.get("/api/v1/redline/summary", headers=MATRIX_H)).json())["monitor_notify"] is False
    r = await redline_client.post(url, json={"notify": True}, headers=MATRIX_H)
    assert (await r.json()) == {"notify": True}
    for bad in ({"notify": "yes"}, {}, {"notify": 1}):
        r = await redline_client.post(url, json=bad, headers=MATRIX_H)
        assert r.status == 400 and "notify" in (await r.json())["error"]


# ------------------------------------------------------- действия и медиа

async def test_feed_actions_and_image(db):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    actions = [{"label": "Выпил", "action": "rv:d:1"}, {"label": "Пропустить", "action": "rv:z:1"}]
    item = await feed.add("out", "reminder", "пора пить", actions=actions, image="hex1.png")
    assert item["actions"] == actions
    assert item["image"] == "/mari/media/hex1.png"
    # пустые/битые кнопки не сохраняются
    plain = await feed.add("out", "reply", "текст", actions=[], image=None)
    assert plain["actions"] is None and plain["image"] is None
    await feed.clear_actions(item["id"])
    after = (await feed.list(after_id=item["id"] - 1))[0]
    assert after["actions"] is None


async def test_api_action_runs_and_clears(redline_client):
    item = await redline_client.redline.feed.add(
        "out", "reply", "текст с кнопками", actions=[{"label": "Вода", "action": "w:add:250"}])
    r = await redline_client.post("/api/v1/redline/action",
                                  json={"item_id": item["id"], "action": "w:add:250"}, headers=MATRIX_H)
    assert r.status == 200
    data = await r.json()
    assert data["cleared"] == item["id"]
    assert len(data["items"]) == 1 and "250" in data["items"][0]["text"]
    assert data["items"][0]["actions"] is None
    # кнопки у исходного сообщения убраны
    fresh = (await redline_client.redline.feed.list(after_id=item["id"] - 1))[0]
    assert fresh["actions"] is None


async def test_api_action_validation_and_stale(redline_client):
    r = await redline_client.post("/api/v1/redline/action", json={"action": "w:add:250"}, headers=MATRIX_H)
    assert r.status == 400
    r = await redline_client.post("/api/v1/redline/action",
                                  json={"item_id": 1, "action": "xx:yy"}, headers=MATRIX_H)
    assert r.status == 409
    assert (await r.json())["error"]


async def test_api_note_saves_message_and_file(db, redline_client):
    from aiohttp import FormData
    form = FormData()
    form.add_field("text", "Заметка из Redline: проверка")
    form.add_field("file", b"\x89PNG\r\n", filename="shot.png", content_type="image/png")
    r = await redline_client.post("/api/v1/redline/note", data=form, headers=MATRIX_H)
    assert r.status == 200
    data = await r.json()
    assert data["ok"] is True and data["note"].endswith(".md")

    cur = await db.execute("SELECT note_name, kind, status FROM inbox_messages")
    row = await cur.fetchone()
    assert row[0] == data["note"] and row[1] == "photo" and row[2] == "pending"
    cur = await db.execute("SELECT kind, size_bytes, local_path, status FROM inbox_attachments")
    att = await cur.fetchone()
    assert att[0] == "photo" and att[1] == 6 and att[3] == "ok"
    assert list(redline_client.media_root.rglob("*.png"))


async def test_api_note_validation(redline_client):
    r = await redline_client.post("/api/v1/redline/note", json={"text": "x"}, headers=MATRIX_H)
    assert r.status == 400
    from aiohttp import FormData
    form = FormData()
    form.add_field("text", "")
    r = await redline_client.post("/api/v1/redline/note", data=form, headers=MATRIX_H)
    assert r.status == 400


async def test_api_media_serves_files_and_blocks_traversal(redline_client):
    redline_client.media_root.mkdir(parents=True, exist_ok=True)
    (redline_client.media_root / "hex.png").write_bytes(b"PNGDATA")
    r = await redline_client.get("/api/v1/redline/media/hex.png", headers=MATRIX_H)
    assert r.status == 200 and await r.read() == b"PNGDATA"
    for bad in ("nope.png", "..%2Fsecret", "a%5Cb"):
        r = await redline_client.get(f"/api/v1/redline/media/{bad}", headers=MATRIX_H)
        assert r.status == 404


async def test_api_message_request_id_no_duplicates(redline_client):
    body = {"text": "вода 300", "request_id": "abc-1"}
    # два одинаковых одновременно: второй ждёт первый
    r1, r2 = await asyncio.gather(*(redline_client.post("/api/v1/redline/message", json=body, headers=MATRIX_H)
                                    for _ in range(2)))
    # и повтор после ответа
    r3 = await redline_client.post("/api/v1/redline/message", json=body, headers=MATRIX_H)
    assert await r1.json() == await r2.json() == await r3.json()
    assert (await redline_client.food.summary(DAY)).water_ml == 300
    # другой id и запрос без id записывают как обычно
    for extra in ({"request_id": "abc-2"}, {}, {}):
        await redline_client.post("/api/v1/redline/message", json={"text": "вода 300", **extra}, headers=MATRIX_H)
    assert (await redline_client.food.summary(DAY)).water_ml == 1200


async def test_api_message_request_id_failure_not_remembered(redline_client, monkeypatch):
    calls = {"n": 0}
    real = redline_client.redline.dialog.reply

    async def flaky(text):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("boom")
        return await real(text)

    monkeypatch.setattr(redline_client.redline.dialog, "reply", flaky)
    body = {"text": "вода 100", "request_id": "abc-3"}
    assert (await redline_client.post("/api/v1/redline/message", json=body, headers=MATRIX_H)).status == 500
    assert (await redline_client.post("/api/v1/redline/message", json=body, headers=MATRIX_H)).status == 200
    assert calls["n"] == 2


async def test_api_photo_request_id_no_duplicates(redline_client, monkeypatch):
    calls = {"n": 0}

    async def items_from_photo(image):
        calls["n"] += 1
        return []

    monkeypatch.setattr(redline_client.food.estimator, "items_from_photo", items_from_photo)
    import aiohttp

    answers = []
    for _ in range(2):
        form = aiohttp.FormData()
        form.add_field("image", b"x", filename="p.jpg", content_type="image/jpeg")
        form.add_field("request_id", "photo-1")
        r = await redline_client.post("/api/v1/redline/photo", data=form, headers=MATRIX_H)
        assert r.status == 200
        answers.append(await r.json())
    assert answers[0] == answers[1] and calls["n"] == 1


# ------------------------------------------------------- оффлайн-записи (request_id, at)

async def test_api_water_request_id_no_duplicates(redline_client):
    body = {"ml": 300, "request_id": "water-1"}
    r1, r2 = await asyncio.gather(*(redline_client.post("/api/v1/redline/water", json=body, headers=MATRIX_H)
                                    for _ in range(2)))
    r3 = await redline_client.post("/api/v1/redline/water", json=body, headers=MATRIX_H)
    d1, d2, d3 = await r1.json(), await r2.json(), await r3.json()
    assert d1 == d2 == d3
    assert d1["undo_id"] > 0 and d1["water"]["ml"] == 300
    assert (await redline_client.food.summary(DAY)).water_ml == 300
    assert redline_client.water_closed["n"] == 1


async def test_api_message_request_id_survives_app_restart(redline_client, db, aiohttp_client, tmp_path):
    body = {"text": "вода 250", "request_id": "offline-restart-1"}
    first = await (await redline_client.post("/api/v1/redline/message", json=body, headers=MATRIX_H)).json()
    # Новое приложение (пустые in-memory requests_seen) над той же БД
    other = await _proxy_client(redline_client, db, aiohttp_client, tmp_path, "")
    second = await (await other.post("/api/v1/redline/message", json=body, headers=MATRIX_H)).json()
    assert second == first
    assert (await redline_client.food.summary(DAY)).water_ml == 250
    assert len(await redline_client.redline.feed.list()) == 2
    assert redline_client.water_closed["n"] == 1


async def test_api_water_at_yesterday(redline_client):
    at = (T0 - timedelta(days=1)).isoformat()
    r = await redline_client.post("/api/v1/redline/water", json={"ml": 300, "at": at}, headers=MATRIX_H)
    assert r.status == 200
    yesterday = DAY - timedelta(days=1)
    water = await redline_client.food.day_water(yesterday)
    assert len(water) == 1 and water[0].ml == 300
    assert water[0].local_date == yesterday.isoformat() and water[0].local_time == "08:30"
    cur = await redline_client.food.db.execute("SELECT created_at FROM water_entries WHERE id = ?", (water[0].id,))
    assert (await cur.fetchone())[0] == at
    assert (await redline_client.food.summary(DAY)).water_ml == 0
    assert (await r.json())["water"]["ml"] == 300
    assert redline_client.water_closed["n"] == 0  # старая запись не закрывает текущее напоминание


async def test_api_message_food_at_yesterday(redline_client):
    at = datetime(2026, 10, 31, 7, 30, tzinfo=timezone.utc).isoformat()  # 12:30 по Екатеринбургу
    r = await redline_client.post("/api/v1/redline/message",
                                  json={"text": "2 яйца и гречка 150 г", "at": at}, headers=MATRIX_H)
    assert r.status == 200
    yesterday = DAY - timedelta(days=1)
    entries = await redline_client.food.day_entries(yesterday)
    assert entries
    assert all(e.local_date == yesterday.isoformat() and e.local_time == "12:30" for e in entries)
    meal = await redline_client.food.get_meal(entries[0].meal_id)
    assert meal is not None and meal.meal_name == "Обед"
    assert (await redline_client.food.summary(yesterday)).eaten.kcal > 0
    assert (await redline_client.food.summary(DAY)).eaten.kcal == 0
    feed = await redline_client.redline.feed.list(after_id=0, limit=10)
    assert feed[0]["at"] == at


async def test_api_absurd_at_ignored(redline_client):
    bad_values = [
        (T0 - timedelta(days=45)).isoformat(),
        (T0 + timedelta(days=1)).isoformat(),
        "не дата",
        "2026-10-31T12:30:00",
    ]
    for at in bad_values:
        r = await redline_client.post("/api/v1/redline/water", json={"ml": 100, "at": at}, headers=MATRIX_H)
        assert r.status == 200
    water = await redline_client.food.day_water(DAY)
    assert len(water) == len(bad_values) and all(w.local_date == DAY.isoformat() for w in water)
    assert redline_client.water_closed["n"] == len(bad_values)


async def test_api_old_at_does_not_call_on_water(redline_client):
    old_at = (T0 - timedelta(minutes=90)).isoformat()
    r1 = await redline_client.post("/api/v1/redline/water", json={"ml": 200, "at": old_at}, headers=MATRIX_H)
    assert r1.status == 200
    r2 = await redline_client.post("/api/v1/redline/message",
                                   json={"text": "вода 200", "at": old_at}, headers=MATRIX_H)
    assert r2.status == 200
    assert redline_client.water_closed["n"] == 0
    water = await redline_client.food.day_water(DAY)
    assert len(water) == 2 and all(w.local_time == "07:00" for w in water)
    # Свежая запись по-прежнему закрывает напоминания
    r3 = await redline_client.post("/api/v1/redline/water", json={"ml": 200}, headers=MATRIX_H)
    assert r3.status == 200
    assert redline_client.water_closed["n"] == 1


async def test_api_note_request_id_and_at(redline_client, db):
    from aiohttp import FormData
    at = (T0 - timedelta(hours=3)).isoformat()  # 05:30 по Екатеринбургу, >60 мин назад

    async def send():
        form = FormData(default_to_multipart=True)
        form.add_field("request_id", "note-1")
        form.add_field("at", at)
        form.add_field("text", "Заметка оффлайн")
        return await redline_client.post("/api/v1/redline/note", data=form, headers=MATRIX_H)

    r1, r2 = await send(), await send()
    d1, d2 = await r1.json(), await r2.json()
    assert r1.status == r2.status == 200 and d1 == d2
    cur = await db.execute("SELECT received_at FROM inbox_messages WHERE note_name = ?", (d1["note"],))
    assert (await cur.fetchone())[0] == at
    assert d1["items"][0]["at"] == at


async def test_api_at_context_isolated_between_requests(redline_client):
    old_at = (T0 - timedelta(hours=3)).isoformat()  # 05:30 местного времени
    r1, r2 = await asyncio.gather(
        redline_client.post("/api/v1/redline/water", json={"ml": 100, "at": old_at}, headers=MATRIX_H),
        redline_client.post("/api/v1/redline/water", json={"ml": 200}, headers=MATRIX_H),
    )
    assert r1.status == r2.status == 200
    assert redline_client.water_closed["n"] == 1
    assert [(w.ml, w.local_time) for w in await redline_client.food.day_water(DAY)] == [
        (100, "05:30"), (200, "08:30")]


# ------------------------------------------------------- отправка из очереди и отмена воды

async def test_api_queued_message_failure_is_422_and_not_remembered(redline_client, monkeypatch):
    async def boom(ml):
        raise RuntimeError("boom")

    post = lambda body: redline_client.post("/api/v1/redline/message", json=body, headers=MATRIX_H)
    body = {"text": "вода 100", "request_id": "q-1", "queued": True}
    with monkeypatch.context() as m:
        m.setattr(redline_client.redline.dialog, "_water", boom)
        r = await post(body)
        assert r.status == 422 and "Не получилось" in (await r.json())["error"]
        assert await redline_client.redline.feed.list() == []
    r = await post(body)  # тот же номер пробует заново
    assert r.status == 200
    assert (await redline_client.food.summary(DAY)).water_ml == 100
    assert [x["direction"] for x in await redline_client.redline.feed.list()] == ["in", "out"]


async def test_api_queued_photo_failure_is_422(redline_client, monkeypatch):
    import aiohttp

    async def items_from_photo(image):
        raise RuntimeError("boom")

    monkeypatch.setattr(redline_client.food.estimator, "items_from_photo", items_from_photo)
    form = aiohttp.FormData()
    form.add_field("image", b"x", filename="p.jpg", content_type="image/jpeg")
    form.add_field("request_id", "q-photo")
    form.add_field("queued", "1")
    r = await redline_client.post("/api/v1/redline/photo", data=form, headers=MATRIX_H)
    assert r.status == 422 and (await r.json())["error"]
    assert await redline_client.redline.feed.list() == []


async def test_api_water_undo_by_request_id(redline_client):
    post = lambda path, body: redline_client.post(f"/api/v1/redline/{path}", json=body, headers=MATRIX_H)
    # вода уже записана — отмена удаляет её, повторная отмена не ошибка
    await post("water", {"ml": 300, "request_id": "w-1"})
    for _ in range(2):
        r = await post("water/undo", {"request_id": "w-1"})
        assert r.status == 200 and (await r.json())["water"]["ml"] == 0
    # отмена пришла раньше записи — запись ничего не добавляет
    assert (await post("water/undo", {"request_id": "w-2"})).status == 200
    r = await post("water", {"ml": 300, "request_id": "w-2", "queued": True})
    assert r.status == 200 and (await r.json())["water"]["ml"] == 0
    assert (await redline_client.food.summary(DAY)).water_ml == 0


async def test_api_message_repeat_after_lost_answer(redline_client, monkeypatch):
    """Redline Home не дождался ответа и владелец нажал ещё раз (31.12.2026): запись одна."""
    import aiohttp
    real, calls = redline_client.redline.dialog.reply, []

    async def slow(text):
        calls.append(text)
        await asyncio.sleep(0.4)
        return await real(text)

    monkeypatch.setattr(redline_client.redline.dialog, "reply", slow)
    url, body = "/api/v1/redline/message", {"text": "вода 300"}

    async def lost():
        with pytest.raises(asyncio.TimeoutError):
            await redline_client.post(url, json=body, headers=MATRIX_H, timeout=aiohttp.ClientTimeout(total=0.1))
        await asyncio.sleep(0.05)

    await lost()  # повтор, пока первая ещё пишется
    assert (await redline_client.post(url, json=body, headers=MATRIX_H)).status == 200
    assert len(calls) == 1 and (await redline_client.food.summary(DAY)).water_ml == 300
    # ответ дошёл — та же фраза снова считается новой записью
    assert (await redline_client.post(url, json=body, headers=MATRIX_H)).status == 200
    assert (await redline_client.food.summary(DAY)).water_ml == 600
    await lost()  # повтор, когда первая уже записалась
    await asyncio.sleep(0.5)
    assert (await redline_client.post(url, json=body, headers=MATRIX_H)).status == 200
    assert len(calls) == 3 and (await redline_client.food.summary(DAY)).water_ml == 900
