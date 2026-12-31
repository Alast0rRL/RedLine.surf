"""Главный экран Redline (SPEC 0.36): дашборд, вода, режим, макет, фото.

Фикстура повторяет `redline_client` из tests/test_redline.py, но дополнительно подключает к
RedlineService сервисы вахты, напоминаний, календаря и задач — их использует `/dashboard`.
Календарь и Google Tasks — заглушки (без сети), часы подменены (Clock), как в остальных тестах.
"""
from __future__ import annotations

import asyncio
import json
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import aiohttp
import pytest
from aiohttp import web

from redhead import monitor
from redhead.api.server import create_app
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.parse import ParsedItem
from redhead.food.service import FoodService
from redhead.gtasks import Task
from redhead.llm.client import LLMUnavailable
from redhead.redline.auth import MatrixAuth
from redhead.redline.dashboard import next_water_at
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.push import RedlinePusher
from redhead.redline.service import RedlineService
from redhead.reminders.service import ReminderService
from redhead.settings_repo import Settings
from redhead.timeutil import to_iso
from redhead.vahta.service import DAY as DAY_SHIFT
from redhead.vahta.service import VahtaService

TOKEN = "x" * 32
MATRIX_TOKEN = "matrix-secret-token"
MATRIX_H = {"Authorization": f"Bearer {MATRIX_TOKEN}"}
OWNER = "@maksim:redline.surf"
TZ = "Asia/Yekaterinburg"

# 01.11.2026 03:30 UTC = 08:30 по Екатеринбургу (UTC+5)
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


class FakeCalendar:
    """Календарь-заглушка: where() возвращает то, что положил тест (или None = недоступен)."""

    def __init__(self):
        self.result = None

    async def where(self, tz):
        return self.result


class FakeTasks:
    """Google Tasks-заглушка: считает вызовы (для проверки кэша) и отдаёт заданные задачи."""

    def __init__(self):
        self.configured = True
        self.items: list[Task] = []
        self.calls = 0

    async def today(self, tz):
        self.calls += 1
        return list(self.items)


async def _start_matrix(aiohttp_server, handler):
    app = web.Application()
    app.router.add_get("/_matrix/client/v3/account/whoami", handler)
    server = await aiohttp_server(app)
    return str(server.make_url("")).rstrip("/")


@pytest.fixture
async def food_env(db):
    await seed_foods(db)
    settings = Settings(db, TZ)
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await settings.set(k, v)
    base = FoodBase(db)
    clock = Clock(T0)
    svc = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    return svc, settings, clock


@pytest.fixture
async def redline_client(db, food_env, aiohttp_client, aiohttp_server, tmp_path):
    food, settings, clock = food_env
    feed = RedlineFeed(db, settings.lock, clock=clock)

    async def whoami(request: web.Request) -> web.Response:
        if request.headers.get("Authorization") == f"Bearer {MATRIX_TOKEN}":
            return web.json_response({"user_id": OWNER})
        return web.json_response({"errcode": "M_UNKNOWN_TOKEN"}, status=401)

    base = await _start_matrix(aiohttp_server, whoami)
    auth = MatrixAuth(base, OWNER)

    async def push(request: web.Request) -> web.Response:
        return web.json_response({"rejected": []})

    papp = web.Application()
    papp.router.add_post("/_matrix/push/v1/notify", push)
    pserver = await aiohttp_server(papp)
    pusher = RedlinePusher(str(pserver.make_url("/_matrix/push/v1/notify")), feed, "@mari:redline.surf")

    water_closed = {"n": 0}

    async def on_water():
        water_closed["n"] += 1

    reminders = ReminderService(db, settings, clock)
    vahta = VahtaService(db, settings, clock)
    calendar = FakeCalendar()
    tasks = FakeTasks()

    dialog = RedlineDialog(food, chat_id=111, on_water=on_water, vahta=vahta, reminders=reminders)
    redline = RedlineService(feed, auth, pusher, dialog, settings,
                             vahta=vahta, reminders=reminders, calendar=calendar, tasks=tasks)

    async def report(day, reason):
        return None

    monitor_state = tmp_path / "monitor.json"
    app = create_app(db, TOKEN, tmp_path / "media", report, db_lock=settings.lock, redline=redline,
                     monitor_state=monitor_state)
    client = await aiohttp_client(app)
    client.db = db
    client.food = food
    client.settings = settings
    client.redline = redline
    client.vahta = vahta
    client.reminders = reminders
    client.calendar = calendar
    client.tasks = tasks
    client.clock = clock
    client.monitor_state = monitor_state
    client.water_closed = water_closed
    yield client
    await auth.close()
    await pusher.close()


# ------------------------------------------------------------------ next_water_at (чистая функция)

def test_next_water_at_vahta_and_home():
    tz = ZoneInfo(TZ)
    # Дневная смена: ближайший слот после 08:30 — 09:00 местного = 04:00 UTC
    got = next_water_at(T0, tz, vahta_on=True, shift=DAY_SHIFT, reminder_times=[])
    assert got == datetime(2026, 11, 1, 4, 0, tzinfo=timezone.utc)
    # Дома: напоминания 09:00 и 13:00 — тоже 09:00 местного
    got_home = next_water_at(T0, tz, vahta_on=False, shift=None, reminder_times=["13:00", "09:00"])
    assert got_home == datetime(2026, 11, 1, 4, 0, tzinfo=timezone.utc)
    # 20:00 местного: все слоты дня прошли — ближайший 09:00 следующего дня
    late = datetime(2026, 11, 1, 15, 0, tzinfo=timezone.utc)
    got_next = next_water_at(late, tz, vahta_on=True, shift=DAY_SHIFT, reminder_times=[])
    assert got_next == datetime(2026, 11, 2, 4, 0, tzinfo=timezone.utc)
    # Нет ни вахты, ни напоминаний — None
    assert next_water_at(T0, tz, vahta_on=False, shift=None, reminder_times=[]) is None


# ------------------------------------------------------------------ GET /dashboard

async def test_dashboard_empty_db(redline_client):
    r = await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert r.status == 200
    d = await r.json()
    assert set(d) == {"mode", "counter", "session", "food", "water", "monitor", "tasks", "phrase", "meal_due", "vahta_due", "mute", "trips", "sleep", "phone_tz"}
    assert d["vahta_due"] is None
    assert d["session"] is None  # календаря в тесте нет — про сессию ничего не знаем
    assert d["mode"] == "home"
    assert d["counter"] == {"label": "до дома", "days": None}
    assert d["food"]["kcal"] == 0
    assert isinstance(d["food"]["kcal_goal"], int)  # профиль заполнен в food_env
    assert d["food"]["protein"] == 0.0 and d["food"]["drafts_kcal"] == 0
    assert d["water"] == {"ml": 0, "goal_ml": 2000, "next_at": None}
    assert d["monitor"]["level"] == "ok"
    assert d["monitor"]["down"] == [] and d["monitor"]["last_incident_at"] is None
    assert d["monitor"]["notify"] is True
    assert d["tasks"] == {"items": [], "error": None}
    assert d["phrase"] == "Доброе утро"  # 08:30 местного


async def test_dashboard_monitor_levels(redline_client):
    url = "/api/v1/redline/dashboard"
    # 🔴 в ленте за последние 24 часа — уровень warn
    await redline_client.redline.record("monitor", "🔴 Чат chat.redline.surf: не работает")
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert d["monitor"]["level"] == "warn"
    assert d["monitor"]["last_incident_at"] is not None

    # Тревога старше 24 часов — снова ok, но последняя авария по-прежнему видна
    await redline_client.db.execute(
        "UPDATE redline_messages SET created_at = ? WHERE kind = 'monitor'",
        (to_iso(T0 - timedelta(days=2)),))
    await redline_client.db.commit()
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert d["monitor"]["level"] == "ok"
    assert d["monitor"]["last_incident_at"] is not None

    # Файл состояния: упавшая проверка — уровень down
    redline_client.monitor_state.write_text(json.dumps({
        "last_run": 1000.0,
        "checks": {"chat": {"fails": 2, "down": True, "since": 900.0}},
    }), encoding="utf-8")
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert d["monitor"]["level"] == "down"
    assert d["monitor"]["down"] == [{"key": "chat", "title": monitor.TITLES.get("chat", "chat"),
                                     "since": 900.0}]


async def test_dashboard_tasks_and_cache(redline_client):
    redline_client.tasks.items = [Task("Просрочено", date(2026, 10, 30), True),
                                  Task("Сегодня", DAY, False)]
    url = "/api/v1/redline/dashboard"
    d = await (await redline_client.get(url, headers=MATRIX_H)).json()
    assert d["tasks"]["error"] is None
    assert [t["title"] for t in d["tasks"]["items"]] == ["Просрочено", "Сегодня"]
    first = d["tasks"]["items"][0]
    assert first["overdue"] is True and first["days_overdue"] == 2 and first["due"] == "2026-10-30"
    assert d["tasks"]["items"][1]["overdue"] is False and d["tasks"]["items"][1]["days_overdue"] == 0

    # Второй запрос — из кэша 5 минут: Google Tasks больше не вызывается
    await redline_client.get(url, headers=MATRIX_H)
    assert redline_client.tasks.calls == 1


async def test_dashboard_tasks_not_configured(redline_client):
    redline_client.tasks.configured = False
    d = await (await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)).json()
    assert d["tasks"]["items"] == []
    assert d["tasks"]["error"] == "Google Tasks не подключены"


# ------------------------------------------------------------------ POST /water, /water/undo

async def test_api_water_add_and_undo(redline_client):
    r = await redline_client.post("/api/v1/redline/water", json={"ml": 300}, headers=MATRIX_H)
    assert r.status == 200
    d = await r.json()
    assert d["water"]["ml"] == 300 and d["water"]["goal_ml"] == 2000
    undo_id = d["undo_id"]
    assert isinstance(undo_id, int)
    assert redline_client.water_closed["n"] == 1  # хук on_water сработал
    assert (await redline_client.food.summary(DAY)).water_ml == 300

    r = await redline_client.post("/api/v1/redline/water/undo", json={"undo_id": undo_id}, headers=MATRIX_H)
    assert r.status == 200
    assert (await r.json())["water"]["ml"] == 0
    assert (await redline_client.food.summary(DAY)).water_ml == 0

    # Повторная отмена — 404 по-русски
    r = await redline_client.post("/api/v1/redline/water/undo", json={"undo_id": undo_id}, headers=MATRIX_H)
    assert r.status == 404 and "не найдена" in (await r.json())["error"].lower()

    for bad in ({"ml": 49}, {"ml": 2001}, {"ml": "300"}, {"ml": True}, {}):
        r = await redline_client.post("/api/v1/redline/water", json=bad, headers=MATRIX_H)
        assert r.status == 400


# ------------------------------------------------------------------ POST /mode

async def test_api_history_water_and_food(redline_client):
    await redline_client.post("/api/v1/redline/water", json={"ml": 300}, headers=MATRIX_H)
    await redline_client.post("/api/v1/redline/water", json={"ml": 250}, headers=MATRIX_H)
    r = await redline_client.get("/api/v1/redline/history?kind=water", headers=MATRIX_H)
    assert r.status == 200
    d = await r.json()
    assert d["kind"] == "water" and d["day"] == d["today"] and d["goal_ml"] == 2000
    assert [i["ml"] for i in d["items"]] == [300, 250]
    assert len(d["days"]) == 7 and d["days"][-1] == {"day": d["day"], "value": 550}

    food = redline_client.food
    await food.create_meal(111, "гречка 150 г", after_meal=True)
    r = await redline_client.get("/api/v1/redline/history?kind=food", headers=MATRIX_H)
    d = await r.json()
    assert len(d["meals"]) == 1 and d["meals"][0]["items"] and d["meals"][0]["kcal"] > 0
    assert d["days"][-1]["value"] == d["total"]["kcal"]

    prev = (date.fromisoformat(d["today"]) - timedelta(days=1)).isoformat()
    r = await redline_client.get(f"/api/v1/redline/history?kind=food&day={prev}", headers=MATRIX_H)
    assert (await r.json())["meals"] == []
    for bad in ("kind=tea", "kind=food&day=вчера", "kind=food&day=2999-01-01"):
        r = await redline_client.get(f"/api/v1/redline/history?{bad}", headers=MATRIX_H)
        assert r.status == 400, bad


async def test_api_mode_switches(redline_client):
    vahta = redline_client.vahta

    r = await redline_client.post("/api/v1/redline/mode", json={"mode": "vahta"}, headers=MATRIX_H)
    assert r.status == 200 and (await r.json())["mode"] == "vahta"
    assert await vahta.is_on() is True and (await vahta.shift()).key == "day"

    r = await redline_client.post("/api/v1/redline/mode", json={"mode": "night"}, headers=MATRIX_H)
    assert (await r.json())["mode"] == "night"
    assert (await vahta.shift()).key == "night"
    assert await redline_client.settings.tz() == TZ

    r = await redline_client.post("/api/v1/redline/mode", json={"mode": "home"}, headers=MATRIX_H)
    assert (await r.json())["mode"] == "home"
    assert await vahta.is_on() is False

    r = await redline_client.post("/api/v1/redline/mode", json={"mode": "session"}, headers=MATRIX_H)
    assert r.status == 400 and (await r.json())["error"] == "Режим «Сессия» появится на этапе 2"

    r = await redline_client.post("/api/v1/redline/mode", json={"mode": "wat"}, headers=MATRIX_H)
    assert r.status == 400


async def test_api_mute(redline_client):
    r = await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert (await r.json())["mute"] == {"state": "on", "label": "Включены"}

    r = await redline_client.post("/api/v1/redline/mute", json={"mute": "day"}, headers=MATRIX_H)
    assert r.status == 200
    body = (await r.json())["mute"]
    assert body["state"] == "day" and body["label"].startswith("до ")

    r = await redline_client.post("/api/v1/redline/mute", json={"mute": "forever"}, headers=MATRIX_H)
    assert (await r.json())["mute"] == {"state": "forever", "label": "Выключены"}
    r = await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)
    assert (await r.json())["mute"]["state"] == "forever"

    r = await redline_client.post("/api/v1/redline/mute", json={"mute": "off"}, headers=MATRIX_H)
    assert (await r.json())["mute"]["state"] == "on"

    r = await redline_client.post("/api/v1/redline/mute", json={"mute": "wat"}, headers=MATRIX_H)
    assert r.status == 400


# ------------------------------------------------------------------ GET/PUT /layout

async def test_api_layout_roundtrip_and_validation(redline_client):
    r = await redline_client.get("/api/v1/redline/layout", headers=MATRIX_H)
    assert r.status == 200 and (await r.json()) == {"layout": None}

    layout = {"slots": [{"id": "food", "slot": "food"}, {"id": "water", "slot": "water"}]}
    r = await redline_client.put("/api/v1/redline/layout", json={"layout": layout}, headers=MATRIX_H)
    assert r.status == 200
    got = await (await redline_client.get("/api/v1/redline/layout", headers=MATRIX_H)).json()
    assert got["layout"] == layout

    bads = [
        {"layout": []},                                              # не объект
        {"layout": {"slots": "no"}},                                 # slots не список
        {"layout": {"slots": [{"id": "x"}]}},                        # нет slot
        {"layout": {"slots": [{"id": "x" * 41, "slot": "y"}]}},      # id длиннее 40
        {"layout": {"slots": [{"id": "x", "slot": "y" * 21}]}},      # slot длиннее 20
        {"layout": {"slots": [{"id": "x", "slot": "y"}] * 31}},      # больше 30 мест
        {"layout": {"slots": [], "pad": "x" * 20000}},               # больше 16 КБ
        {},                                                          # нет layout
    ]
    for body in bads:
        r = await redline_client.put("/api/v1/redline/layout", json=body, headers=MATRIX_H)
        assert r.status == 400, body


# ------------------------------------------------------------------ POST /photo

async def test_api_photo_success_and_failure(redline_client):
    estimator = redline_client.food.estimator

    async def from_photo_ok(image):
        return [ParsedItem("гречка", 150, "g")]

    estimator.items_from_photo = from_photo_ok
    data = aiohttp.FormData()
    data.add_field("image", b"\xff\xd8\xff\xe0fakejpeg", filename="a.jpg", content_type="image/jpeg")
    data.add_field("caption", "обед")
    r = await redline_client.post("/api/v1/redline/photo", data=data, headers=MATRIX_H)
    assert r.status == 200
    items = (await r.json())["items"]
    assert len(items) == 2
    assert items[0]["direction"] == "in" and items[0]["text"] == "📷 Фото еды"
    assert items[1]["direction"] == "out" and "ккал" in items[1]["text"].lower()

    # Модель с «зрением» недоступна — 200 и понятный текст
    async def no_vision(image):
        raise LLMUnavailable("нет модели")

    estimator.items_from_photo = no_vision
    data = aiohttp.FormData()
    data.add_field("image", b"png", filename="a.png", content_type="image/png")
    r = await redline_client.post("/api/v1/redline/photo", data=data, headers=MATRIX_H)
    assert r.status == 200
    assert "зрением" in (await r.json())["items"][1]["text"]

    # Ничего не распознано
    async def nothing(image):
        return []

    estimator.items_from_photo = nothing
    data = aiohttp.FormData()
    data.add_field("image", b"webp", filename="a.webp", content_type="image/webp")
    r = await redline_client.post("/api/v1/redline/photo", data=data, headers=MATRIX_H)
    assert r.status == 200
    assert "Не нашла на фото еды" in (await r.json())["items"][1]["text"]

    # Неверный тип файла
    data = aiohttp.FormData()
    data.add_field("image", b"gif", filename="a.gif", content_type="image/gif")
    r = await redline_client.post("/api/v1/redline/photo", data=data, headers=MATRIX_H)
    assert r.status == 400

    # Нет поля image
    data = aiohttp.FormData()
    data.add_field("caption", "обед")
    r = await redline_client.post("/api/v1/redline/photo", data=data, headers=MATRIX_H)
    assert r.status == 400


async def test_new_endpoints_require_owner_token(redline_client):
    for method, path in (("GET", "/api/v1/redline/dashboard"), ("GET", "/api/v1/redline/layout"), ("GET", "/api/v1/redline/history"),
                         ("POST", "/api/v1/redline/water"), ("POST", "/api/v1/redline/mode"), ("POST", "/api/v1/redline/mute"),
                         ("PUT", "/api/v1/redline/layout"), ("POST", "/api/v1/redline/photo")):
        r = await redline_client.request(method, path, headers={"Authorization": "Bearer bad"})
        assert r.status == 401, path


# ---------- Сессия по календарю и фраза (правки 08.12.2026) ----------

from datetime import date as _date

from redhead.gcal import parse_where as _parse_where
from redhead.redline.dashboard import session_block as _session_block


def _ev(title: str, first: str, last_excl: str) -> dict:
    """Событие Календаря на весь день: end.date — исключительный."""
    return {"summary": title, "start": {"date": first}, "end": {"date": last_excl}}


def test_session_upcoming_does_not_break_home_counter():
    """Сессия внутри «ДОМ» не становится текущим местом; до сессии — дни до первого дня."""
    today = _date(2026, 12, 8)
    where = _parse_where([_ev("ВАХТА", "2026-11-29", "2026-12-26"), _ev("Сессия", "2027-01-12", "2027-01-31")], today)
    assert where.current is not None and where.current.title == "ВАХТА"
    assert _session_block(where) == {"state": "upcoming", "days": 35, "first": "2027-01-12", "last": "2027-01-30"}


def test_session_active_one_day_exam_and_none():
    """Идущая сессия — дни до конца; однодневный экзамен тоже сессия; нет события — state none."""
    today = _date(2027, 1, 20)
    where = _parse_where([_ev("Зимняя сессия", "2027-01-12", "2027-01-31")], today)
    assert _session_block(where)["state"] == "active" and _session_block(where)["days"] == 10
    exam = _parse_where([_ev("Сессия: экзамен", "2027-01-25", "2027-01-26")], today)
    assert _session_block(exam)["days"] == 5
    assert _session_block(_parse_where([], today))["state"] == "none"
    assert _session_block(None) is None

async def test_dashboard_vahta_due_zinc_and_action_item0(redline_client):
    # Открытая проверка цинка дневной смены: наг уже ушёл (sends=1) — окно должно вернуться.
    await redline_client.vahta.enable()
    now = redline_client.clock()
    await redline_client.db.execute(
        "INSERT INTO vahta_checks(local_date, meal, status, sends, next_at, created_at) "
        "VALUES (?, 'zinc', 'open', 1, ?, ?)",
        (now.date().isoformat(), to_iso(now), to_iso(now)),
    )
    await redline_client.db.commit()
    d = await (await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)).json()
    vd = d["vahta_due"]
    assert vd["kind"] == "zinc"
    assert vd["check_id"] > 0
    assert "Цинк" in vd["text"]
    assert any(a["action"].startswith("vn:took:") for a in vd["actions"])

    # sends=0 — напоминания ещё не было, окна нет.
    await redline_client.db.execute("UPDATE vahta_checks SET sends = 0")
    await redline_client.db.commit()
    d2 = await (await redline_client.get("/api/v1/redline/dashboard", headers=MATRIX_H)).json()
    assert d2["vahta_due"] is None

    # Вернули sends=1 и нажали «Принял» с item_id=0 (вне ленты) — проверка закроется.
    await redline_client.db.execute("UPDATE vahta_checks SET sends = 1")
    await redline_client.db.commit()
    action = f"vn:took:{vd['check_id']}"
    # кладём в ленту сообщение с этой кнопкой, чтобы find_action его нашёл
    await redline_client.redline.feed.add("out", "vahta", "напоминание", actions=[{"label": "ok", "action": action}])
    r = await redline_client.post("/api/v1/redline/action", headers=MATRIX_H, json={"item_id": 0, "action": action})
    assert r.status == 200
    body = await r.json()
    assert body["cleared"] > 0
    assert body["items"][0]["text"]
    cur = await redline_client.db.execute("SELECT status FROM vahta_checks WHERE id = ?", (vd["check_id"],))
    row = await cur.fetchone()
    assert row["status"] == "taken"
