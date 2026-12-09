"""Команды RedlineDialog и кнопки POST /api/v1/redline/action на настоящей БД.

Фикстура повторяет `redline_client` из tests/test_redline.py, но подключает к диалогу все
сервисы: напоминания, вахту, шестиугольник, план и календарь-заглушку.
Проверяем результат в БД/сервисах, а не только текст ответа.
"""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timezone

import pytest

from redhead.api.server import create_app
from redhead.bot.reminder_loop import reminder_tick
from redhead.bot.vahta_loop import vahta_tick
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.service import FoodService
from redhead.hex.service import HexService
from redhead.plans.service import PlanService
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.outbox import Outbox
from redhead.redline.service import RedlineService
from redhead.reminders.service import ReminderService
from redhead.settings_repo import Settings
from redhead.vahta.service import VahtaService

TOKEN = "x" * 32
MATRIX_TOKEN = "matrix-secret-token"
MATRIX_H = {"Authorization": f"Bearer {MATRIX_TOKEN}"}
DELIVERY_H = {"Authorization": f"Bearer {TOKEN}"}
TZ = "Asia/Yekaterinburg"

# 01.11.2026 03:30 UTC = 08:30 по Екатеринбургу (UTC+5), воскресенье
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
    async def where(self, tz):
        return None


class FakeAuth:
    async def check(self, token: str):
        return "ok"

    async def close(self):
        return None


class FakePusher:
    def __init__(self):
        self.calls: list[dict] = []

    async def send(self, item_id: int, text: str, section: str | None = None) -> None:
        self.calls.append({"item_id": item_id, "text": text, "section": section})

    async def close(self):
        return None


@pytest.fixture
async def ctx(db, aiohttp_client, tmp_path):
    await seed_foods(db)
    settings = Settings(db, TZ)
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await settings.set(k, v)
    clock = Clock()
    base = FoodBase(db)
    food = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    reminders = ReminderService(db, settings, clock)
    vahta = VahtaService(db, settings, clock)
    hexes = HexService(db, settings, clock=clock)
    plans = PlanService(db, settings, clock)

    async def on_water():
        return None

    dialog = RedlineDialog(food, chat_id=111, on_water=on_water, vahta=vahta, reminders=reminders,
                           hexes=hexes, plans=plans, calendar=FakeCalendar())
    feed = RedlineFeed(db, settings.lock, clock=clock)
    redline = RedlineService(feed, FakeAuth(), FakePusher(), dialog, settings,
                             vahta=vahta, reminders=reminders)
    outbox = Outbox(settings, redline)

    async def report(day, reason):
        return None

    app = create_app(db, TOKEN, tmp_path / "media", report, db_lock=settings.lock, redline=redline,
                     monitor_state=tmp_path / "monitor.json")
    client = await aiohttp_client(app)
    client.db = db
    client.food = food
    client.settings = settings
    client.clock = clock
    client.dialog = dialog
    client.feed = feed
    client.redline = redline
    client.reminders = reminders
    client.vahta = vahta
    client.hexes = hexes
    client.plans = plans
    client.outbox = outbox
    client.media_root = tmp_path / "media"
    yield client
    await redline.auth.close()
    await redline.pusher.close()


async def post_action(client, item_id: int, action: str):
    return await client.post("/api/v1/redline/action",
                             json={"item_id": item_id, "action": action}, headers=MATRIX_H)


def flat_actions(reply) -> list[str]:
    return [a["action"] for a in (reply.actions or [])]


# ------------------------------------------------------------------ напоминания

async def test_reminder_create_weekdays_water(ctx):
    reply = await ctx.dialog.reply("напомни 09:00, 21:00 пить воду по будням")
    assert "Напоминание добавлено" in reply

    items = await ctx.reminders.list()
    assert len(items) == 1
    rem = items[0]
    assert rem.kind == "water"
    assert rem.times == ("09:00", "21:00")
    assert rem.days == "12345"
    assert rem.enabled is True
    assert rem.water_ml == 250
    assert f"rm:on:{rem.id}" in flat_actions(reply)


async def test_reminder_bad_format_creates_nothing(ctx):
    reply = await ctx.dialog.reply("напомни ерунда")
    assert "Формат" in reply
    assert await ctx.reminders.list() == []


async def test_reminders_list_toggle_confirm_delete(ctx):
    rem = await ctx.reminders.create("water", "Выпей воды", ["09:00"], "1234567")
    listing = await ctx.dialog.reply("напоминания")
    actions = flat_actions(listing)
    assert f"rm:on:{rem.id}" in actions and f"rm:del:{rem.id}" in actions

    # rm:on выключает напоминание
    answer = await ctx.dialog.handle_action(f"rm:on:{rem.id}")
    assert answer is not None and any(a.startswith("rm:on:") for a in flat_actions(answer))
    assert (await ctx.reminders.get(rem.id)).enabled is False

    # rm:del — только подтверждение, запись пока жива
    confirm = await ctx.dialog.handle_action(f"rm:del:{rem.id}")
    assert confirm is not None and f"rm:delok:{rem.id}" in flat_actions(confirm)
    assert await ctx.reminders.get(rem.id) is not None

    # rm:delok удаляет
    deleted = await ctx.dialog.handle_action(f"rm:delok:{rem.id}")
    assert deleted is not None and "Удалено" in deleted
    assert await ctx.reminders.list() == []


# ------------------------------------------------------------------ напоминания: кнопки rv:*

async def test_reminder_tick_and_rv_buttons(ctx):
    await ctx.reminders.create("water", "Выпей воды", ["09:00", "21:00"], "1234567")
    # понедельник 09:05 местного (UTC+5) — слот 09:00 наступил
    ctx.clock.t = datetime(2026, 11, 2, 4, 5, tzinfo=timezone.utc)
    await reminder_tick(ctx.reminders, outbox=ctx.outbox)

    items = [x for x in await ctx.feed.list(0, 50) if x["kind"] == "reminder"]
    assert len(items) == 1
    item = items[0]
    actions = [a["action"] for a in item["actions"]]
    assert any(a.startswith("rv:d:") for a in actions)
    assert any(a.startswith("rv:z:") for a in actions)
    assert any(a.startswith("rv:s:") for a in actions)
    event_id = int(next(a for a in actions if a.startswith("rv:d:")).split(":")[2])

    # rv:d для воды: вода записана, событие закрыто
    r = await post_action(ctx, item["id"], f"rv:d:{event_id}")
    assert r.status == 200
    assert (await ctx.food.summary(await ctx.food.today())).water_ml == 250
    cur = await ctx.db.execute("SELECT status FROM reminder_events WHERE id = ?", (event_id,))
    assert (await cur.fetchone())[0] == "done"

    # повторное нажатие по тому же событию — уже не актуально
    r = await post_action(ctx, item["id"], f"rv:d:{event_id}")
    assert r.status == 409

    # 21:00 — второе событие; rv:z переводит его в snoozed
    ctx.clock.t = datetime(2026, 11, 2, 16, 5, tzinfo=timezone.utc)
    await reminder_tick(ctx.reminders, outbox=ctx.outbox)
    items = [x for x in await ctx.feed.list(0, 100) if x["kind"] == "reminder"]
    second = items[-1]
    z = next(a for a in (a["action"] for a in second["actions"]) if a.startswith("rv:z:"))
    r = await post_action(ctx, second["id"], z)
    assert r.status == 200
    event_id = int(z.split(":")[2])
    cur = await ctx.db.execute("SELECT status, next_at FROM reminder_events WHERE id = ?", (event_id,))
    row = await cur.fetchone()
    assert row["status"] == "snoozed" and row["next_at"] is not None


# ------------------------------------------------------------------ вахта: vh:* и vn:*

async def test_vahta_card_actions_and_checks(ctx):
    card = await ctx.dialog.reply("вахта")
    actions = flat_actions(card)
    assert "vh:on" in actions and "vh:night" in actions and "vh:stats" in actions

    shell = await ctx.feed.add("out", "reply", "кнопки")
    assert (await post_action(ctx, shell["id"], "vh:on")).status == 200
    assert await ctx.vahta.is_on() is True
    assert (await post_action(ctx, shell["id"], "vh:night")).status == 200
    assert (await ctx.vahta.shift()).key == "night"
    stats = await post_action(ctx, shell["id"], "vh:stats")
    assert stats.status == 200 and "Итоги недели" in (await stats.json())["items"][0]["text"]

    ctx.clock.t = datetime(2026, 11, 1, 15, 5, tzinfo=timezone.utc)
    await vahta_tick(ctx.vahta, outbox=ctx.outbox)
    fed = [x for x in await ctx.feed.list(0, 100) if x["kind"] == "vahta"]
    assert fed
    drink = next((x, a) for x in fed for a in (x["actions"] or [])
                 if a["action"].startswith("vn:drink:"))
    water_item, water_action = drink
    r = await post_action(ctx, water_item["id"], water_action["action"])
    assert r.status == 200
    assert (await ctx.food.summary(DAY)).water_ml == 250
    water_check = await ctx.vahta.get(int(water_action["action"].split(":")[2]))
    assert water_check is not None and water_check.status == "taken"

    skip = None
    for x in fed:
        for a in x["actions"] or []:
            if a["action"].startswith("vn:skip:"):
                check = await ctx.vahta.get(int(a["action"].split(":")[2]))
                if check is not None and not check.meal.endswith("_start"):
                    skip = (x, a)
                    break
        if skip:
            break
    assert skip is not None
    skip_item, skip_action = skip
    check_id = int(skip_action["action"].split(":")[2])
    assert (await post_action(ctx, skip_item["id"], skip_action["action"])).status == 200
    check = await ctx.vahta.get(check_id)
    assert check is not None and check.status == "skipped"


# ------------------------------------------------------------------ еда: m:* и w:add

async def test_meal_card_scale_delete_and_water(ctx):
    reply = await ctx.dialog.reply("гречка 150 г")
    assert "ккал" in reply
    actions = flat_actions(reply)
    assert any(a.startswith("m:del:") for a in actions)
    assert any(a.startswith("m:x:") for a in actions)
    assert "w:add:250" in actions

    entries = await ctx.food.day_entries(DAY)
    assert entries
    meal_id = entries[0].meal_id
    original = (await ctx.food.get_meal(meal_id)).total.kcal
    assert original > 0

    shell = await ctx.feed.add("out", "reply", "кнопки еды")
    r = await post_action(ctx, shell["id"], f"m:x:{meal_id}:0.5")
    assert r.status == 200
    scaled = (await ctx.food.get_meal(meal_id)).total.kcal
    assert abs(scaled - original / 2) <= 1  # ккал хранятся целыми, половинка округляется

    r = await post_action(ctx, shell["id"], "w:add:250")
    assert r.status == 200
    assert (await ctx.food.summary(DAY)).water_ml == 250

    r = await post_action(ctx, shell["id"], f"m:del:{meal_id}")
    assert r.status == 200
    cur = await ctx.db.execute("SELECT status FROM food_meals WHERE id = ?", (meal_id,))
    assert (await cur.fetchone())[0] == "deleted"
    assert await ctx.food.day_entries(DAY) == []


# ------------------------------------------------------------------ обзор, план, дом

async def test_week_today_plan_home_do_not_fail(ctx):
    week = await ctx.dialog.reply("неделя")
    today = await ctx.dialog.reply("итоги подробно")
    plan = await ctx.dialog.reply("план")
    home = await ctx.dialog.reply("домой")
    for reply in (week, today, plan, home):
        assert reply and "внутренняя ошибка" not in reply
    assert "Итоги" in week or "недел" in week.lower()
    assert "Утреннего сообщения" in plan
    assert "Календарь" in home


# ------------------------------------------------------------------ настройки и продукт

async def test_settings_weight_sex_tz_and_text(ctx):
    before = await ctx.settings.norms()
    reply = await ctx.dialog.reply("вес 80")
    assert "Вес" in reply
    assert await ctx.settings.get("weight_kg") == "80"
    after = await ctx.settings.norms()
    assert after is not None and before is not None
    assert after.kcal != before.kcal  # нормы пересчитаны

    await ctx.dialog.reply("пол ж")
    assert await ctx.settings.get("sex") == "f"

    await ctx.dialog.reply("пояс Europe/Moscow")
    assert await ctx.settings.tz() == "Europe/Moscow"

    shown = await ctx.dialog.reply("настройки")
    assert "Вес: 80 кг" in shown
    assert "Пол: ж" in shown
    assert "Europe/Moscow" in shown


async def test_addfood_remembers_product(ctx):
    reply = await ctx.dialog.reply("/addfood Тест; 100; 1; 2; 3")
    assert "Запомнила" in reply
    match = await ctx.food.base.lookup("Тест")
    assert match is not None and match.food.name == "Тест"
    assert match.food.kcal == 100


# ------------------------------------------------------------------ здоровье

async def test_hex_empty_sleep_workout_med(ctx):
    empty = await ctx.dialog.reply("/hex")
    assert "данных" in empty and "кайдзен" in empty

    sleep = await ctx.dialog.reply("/sleep 23:30 07:00")
    assert "Сон" in sleep
    day = (await ctx.hexes.today()).isoformat()
    cur = await ctx.db.execute("SELECT key, value FROM hex_metrics WHERE local_date = ?", (day,))
    metrics = {r["key"]: r["value"] for r in await cur.fetchall()}
    assert metrics.get("sleep_start") == 23 * 60 + 30  # хранится в минутах от полуночи
    assert metrics.get("sleep_end") == 7 * 60

    workout = await ctx.dialog.reply("/workout сила 30")
    assert "силовая" in workout
    cur = await ctx.db.execute(
        "SELECT value FROM hex_metrics WHERE local_date = ? AND key = 'strength_min'", (day,))
    assert (await cur.fetchone())["value"] == 30

    med = await ctx.dialog.reply("/med")
    assert "Медицина" in med and "не отмечено" in med


# ------------------------------------------------------------------ заметки и медиа

async def test_note_from_dialog_visible_in_pending(ctx):
    reply = await ctx.dialog.reply("заметка: купить хлеб")
    assert "Сохранила" in reply
    r = await ctx.get("/api/v1/inbox/pending", headers=DELIVERY_H)
    assert r.status == 200
    items = (await r.json())["items"]
    assert len(items) == 1
    assert "купить хлеб" in items[0]["markdown"]


async def test_note_with_file_attachment_download(ctx):
    from aiohttp import FormData
    form = FormData()
    form.add_field("text", "Заметка с файлом")
    form.add_field("file", b"hello", filename="doc.txt", content_type="text/plain")
    r = await ctx.post("/api/v1/redline/note", data=form, headers=MATRIX_H)
    assert r.status == 200

    r = await ctx.get("/api/v1/inbox/pending", headers=DELIVERY_H)
    items = (await r.json())["items"]
    assert len(items) == 1 and items[0]["attachments"]
    att = items[0]["attachments"][0]
    assert att["status"] == "ok"

    r = await ctx.get(f"/api/v1/inbox/attachments/{att['id']}", headers=DELIVERY_H)
    assert r.status == 200
    assert await r.read() == b"hello"


async def test_media_traversal_blocked(ctx):
    r = await ctx.get("/api/v1/redline/media/../x", headers=MATRIX_H)
    assert r.status in (400, 404)


# ------------------------------------------------------------------ помощь

async def test_help_lists_commands(ctx):
    reply = await ctx.dialog.reply("помощь")
    low = reply.lower()
    for word in ("напомни", "вахта", "hex", "заметка", "настройки"):
        assert word in low
