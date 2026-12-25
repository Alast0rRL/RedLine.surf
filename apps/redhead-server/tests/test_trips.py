"""Поездки: разбор билетов (выдуманные данные), напоминания, задержка, удаление, API и команды."""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import aiohttp
import pytest

from redhead.api.server import create_app
from redhead.bot.trip_loop import trip_tick
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.service import FoodService
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.outbox import Outbox
from redhead.redline.service import RedlineService
from redhead.settings_repo import Settings
from redhead.trips.parse import parse_manual, parse_text, parse_ticket
from redhead.trips.service import TripService

MATRIX_H = {"Authorization": "Bearer matrix-secret-token"}
NOW = datetime(2026, 12, 26, 9, 0, tzinfo=timezone.utc)

RZHD = [
    "ОАО «РЖД» Электронный билет / Контрольный купон № 70012345678901",
    "Дата оформления 20.12.2026 18:45",
    "Пассажир: ИВАНОВ ИВАН  Документ: паспорт 56 04 123456  Дата рождения 01.02.1990",
    "ПОЕЗД 049Й ВАГОН 07 МЕСТО 015",
    "ПЕНЗА 1 — МОСКВА КАЗАНСКАЯ",
    "Отправление 12.01.2027 14:30",
    "Прибытие 13.01.2027 08:15",
    "Время отправления и прибытия местное",
]
UTAIR = [
    "Utair Маршрутная квитанция электронного билета / Itinerary receipt",
    "Номер билета 298 2400123456   Дата выписки / Date of issue 20DEC26",
    "Пассажир IVANOV IVAN  Дата рождения 01.02.1990  Паспорт 5604 123456",
    "Рейс / Flight UT 455",
    "Откуда / From: Тюмень, Рощино (TJM)",
    "Куда / To: Сургут (SGC)",
    "Вылет / Departure 15 янв 2027 07:05",
    "Прилет / Arrival 15 янв 2027 08:30",
    "Место / Seat 12A",
]


def make_pdf(lines: list[str]) -> bytes:
    """Минимальный PDF с кириллицей: коды глифов = коды Unicode, обратная таблица в ToUnicode."""
    chars = sorted(set("".join(lines)))
    cmap = ("/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def\n"
            "1 begincodespacerange <0000> <FFFF> endcodespacerange\n"
            + "".join(f"1 beginbfchar <{ord(c):04X}> <{ord(c):04X}> endbfchar\n" for c in chars)
            + "endcmap end end")
    content = "".join(
        f"BT /F1 10 Tf 40 {800 - 16 * i} Td <{''.join(f'{ord(c):04X}' for c in line)}> Tj ET\n"
        for i, line in enumerate(lines))
    stream = lambda s: f"<< /Length {len(s)} >>\nstream\n{s}\nendstream"  # noqa: E731
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R "
        "/Resources << /Font << /F1 5 0 R >> >> >>",
        stream(content),
        "<< /Type /Font /Subtype /Type0 /BaseFont /T /Encoding /Identity-H "
        "/DescendantFonts [6 0 R] /ToUnicode 7 0 R >>",
        "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /T /CIDSystemInfo "
        "<< /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 >>",
        stream(cmap),
    ]
    out, offsets = b"%PDF-1.5\n", []
    for i, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{body}\nendobj\n".encode("ascii")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{o:010d} 00000 n \n" for o in offsets).encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode()
    return out


def test_parse_rzhd_pdf():
    t = parse_ticket(make_pdf(RZHD), NOW)
    assert (t.kind, t.number, t.carriage, t.seat) == ("train", "049Й", "07", "015")
    assert (t.from_name, t.to_name) == ("Пенза 1", "Москва Казанская")
    assert t.depart_at.isoformat() == "2027-01-12T14:30:00+03:00"
    assert t.arrive_at.isoformat() == "2027-01-13T08:15:00+03:00"


def test_parse_utair_pdf():
    t = parse_ticket(make_pdf(UTAIR), NOW)
    assert (t.kind, t.number, t.seat) == ("flight", "UT-455", "12A")
    assert (t.from_name, t.to_name) == ("Тюмень", "Сургут")
    assert t.depart_at.isoformat() == "2027-01-15T07:05:00+05:00"
    assert t.arrive_at.isoformat() == "2027-01-15T08:30:00+05:00"


def test_parse_table_layout_and_moscow_mark():
    t = parse_text("Поезд № 105М\nВагон Место\n03 21\nОтправление Прибытие\n"
                   "05.01.2027 23:50 МСК 06.01.2027 11:10 МСК\nЕкатеринбург - Пермь", NOW)
    assert (t.number, t.carriage, t.seat) == ("105М", "03", "21")
    assert t.depart_at.isoformat() == "2027-01-05T23:50:00+03:00"
    assert t.arrive_at.isoformat() == "2027-01-06T11:10:00+03:00"


@pytest.mark.parametrize("text", [
    "Отправление Прибытие\n12.01.2027 13.01.2027\n14:30 08:15",
    "12.01.2027 13.01.2027\n14:30 08:15",
    "Отправление 14:30 12.01.2027 Прибытие 08:15 13.01.2027",
    "14:30 12.01.2027 08:15 13.01.2027",
])
def test_parse_column_and_time_first_layouts(text):
    t = parse_text("Поезд 049Й\n" + text + "\nПенза - Москва", NOW)
    assert t.depart_at.isoformat() == "2027-01-12T14:30:00+03:00"
    assert t.arrive_at.isoformat() == "2027-01-13T08:15:00+03:00"


def test_parse_no_departure():
    assert parse_text("Паспорт 5604 123456, дата рождения 01.02.1990", NOW) is None
    assert parse_ticket(b"%PDF-1.4 broken", NOW) is None


def test_parse_manual():
    t = parse_manual("поездка поезд 12.01 14:30 - 13.01 08:15 Пенза - Москва", NOW)
    assert (t.kind, t.from_name, t.to_name, t.number) == ("train", "Пенза", "Москва", "")
    assert t.depart_at.isoformat() == "2027-01-12T14:30:00+03:00"
    assert t.arrive_at.isoformat() == "2027-01-13T08:15:00+03:00"
    f = parse_manual("поездка самолёт UT455 15.01 07:05 Тюмень → Сургут", NOW)
    assert (f.kind, f.number, f.arrive_at) == ("flight", "UT455", None)
    assert parse_manual("поездка куда-нибудь", NOW) is None


class Clock:
    t = NOW

    def __call__(self):
        return self.t


class FakeLLM:
    configured = False


class FakeAuth:
    owner_mxid = "@o:x"

    async def check(self, token):
        return token == "matrix-secret-token"


class FakePusher:
    def __init__(self):
        self.calls = []

    async def send(self, item_id, text, section=None, trips=None):
        self.calls.append({"text": text, "section": section, "trips": trips})


@pytest.fixture
async def ctx(db, aiohttp_client, tmp_path):
    await seed_foods(db)
    settings = Settings(db, "Europe/Moscow")
    clock = Clock()
    clock.t = NOW
    base = FoodBase(db)
    food = FoodService(db, settings, base, FoodEstimator(db, base, FakeLLM(), settings.lock), clock)
    trips = TripService(db, settings.lock, tmp_path / "tickets", clock=clock)
    dialog = RedlineDialog(food, chat_id=1, trips=trips)
    redline = RedlineService(RedlineFeed(db, settings.lock, clock=clock), FakeAuth(), FakePusher(), dialog,
                             settings, trips=trips)

    async def report(day, reason):
        return None

    app = create_app(db, "x" * 32, tmp_path / "media", report, db_lock=settings.lock, redline=redline)
    client = await aiohttp_client(app)
    client.clock, client.trips, client.redline, client.dialog = clock, trips, redline, dialog
    client.settings, client.tickets = settings, tmp_path / "tickets"
    return client


async def pushed(ctx, count: int) -> dict:
    """Push о поездке уходит фоновой задачей — дождаться нужного по счёту."""
    async with asyncio.timeout(5):
        while len(ctx.redline.pusher.calls) < count:
            await asyncio.sleep(0.01)
    return ctx.redline.pusher.calls[count - 1]


async def upload(ctx, data: bytes):
    form = aiohttp.FormData()
    form.add_field("file", data, filename="t.pdf", content_type="application/pdf")
    return await ctx.post("/api/v1/redline/ticket", data=form, headers=MATRIX_H)


async def test_api_upload_get_delay_delete(ctx):
    pdf = make_pdf(RZHD)
    resp = await upload(ctx, pdf)
    assert resp.status == 200
    mine, answer = (await resp.json())["items"]
    assert (mine["direction"], mine["text"], answer["direction"]) == ("in", "🎫 Билет", "out")
    assert "049Й" in answer["text"] and "123456" not in answer["text"]
    assert [a["label"] for a in answer["actions"]] == ["Задержка +10 мин", "Задержка +30 мин", "Удалить поездку"]

    push = await pushed(ctx, 1)
    assert push["section"] == "trip"
    [trip] = json.loads(push["trips"])
    assert set(trip) == {"id", "kind", "number", "carriage", "seat", "from", "to", "depart_at",
                         "arrive_at", "delay_min", "ticket_url"}
    assert trip["ticket_url"] == f"/mari/ticket/{trip['id']}"

    dash = await (await ctx.get("/api/v1/redline/dashboard", headers=MATRIX_H)).json()
    assert dash["trips"] == [trip]
    got = await ctx.get(f"/api/v1/redline/ticket/{trip['id']}", headers=MATRIX_H)
    assert got.status == 200 and await got.read() == pdf
    assert (await ctx.get(f"/api/v1/redline/ticket/{trip['id']}")).status == 401

    async def post(body):
        return await ctx.post("/api/v1/redline/trip", json=body, headers=MATRIX_H)

    delayed = (await (await post({"id": trip["id"], "action": "delay", "minutes": 30})).json())["trips"][0]
    assert delayed["depart_at"] == "2027-01-12T15:00:00+03:00"
    assert delayed["arrive_at"] == "2027-01-13T08:45:00+03:00" and delayed["delay_min"] == 30
    assert (await post({"id": trip["id"], "action": "delay", "minutes": 2000})).status == 400
    assert (await post({"id": 999, "action": "delete"})).status == 404
    assert (await (await post({"id": trip["id"], "action": "delete"})).json()) == {"trips": []}
    assert (await pushed(ctx, 3))["trips"] == "[]"
    assert list(ctx.tickets.iterdir()) == []


async def test_api_upload_rejects_and_unrecognised(ctx):
    assert (await upload(ctx, b"not a pdf")).status == 400
    assert (await upload(ctx, b"%PDF-" + b"0" * (10 * 1024 * 1024))).status == 400
    resp = await upload(ctx, make_pdf(["Просто документ"]))
    assert "поездка поезд" in (await resp.json())["items"][1]["text"]
    assert await ctx.trips.upcoming() == []


async def test_commands_and_actions(ctx):
    reply = await ctx.dialog.reply("поездка поезд 12.01 14:30 - 13.01 08:15 Пенза - Москва")
    assert reply.trips and "Пенза → Москва" in reply
    trip_id = (await ctx.trips.upcoming())[0]["id"]
    assert "Пенза" in await ctx.dialog.reply("поездки")
    await ctx.dialog.reply("задержка 20")
    assert (await ctx.trips.upcoming())[0]["delay_min"] == 20
    assert "Формат" in await ctx.dialog.reply("поездка на море")  # не уходит в разбор еды

    resp = await ctx.post("/api/v1/redline/action", headers=MATRIX_H,
                          json={"item_id": 0, "action": f"tr:delay:{trip_id}:10"})
    assert resp.status == 200
    assert (await ctx.trips.get(trip_id))["delay_min"] == 30
    assert (await pushed(ctx, 1))["section"] == "trip"
    await ctx.dialog.reply("удалить поездку")
    assert await ctx.trips.upcoming() == []
    assert await ctx.dialog.handle_action(f"tr:del:{trip_id}") is None


async def test_reminders_timing_delay_restart(ctx):
    outbox = Outbox(ctx.settings, ctx.redline)
    await ctx.settings.set("mute_until", "forever")
    calls = ctx.redline.pusher.calls
    await ctx.dialog.reply("поездка поезд 28.12 15:00 - 29.12 09:00 Пенза - Москва")
    depart = datetime(2026, 12, 28, 12, 0, tzinfo=timezone.utc)
    arrive = datetime(2026, 12, 29, 6, 0, tzinfo=timezone.utc)

    async def tick(at):
        ctx.clock.t = at
        before = len(calls)
        await trip_tick(ctx.trips, outbox)
        return [c["text"].split("\n")[0] for c in calls[before:]]

    assert await tick(depart - timedelta(hours=25)) == []
    assert "сутки" in (await tick(depart - timedelta(hours=24)))[0]
    assert await tick(depart - timedelta(hours=23)) == []
    # после задержки непосланные напоминания пересчитываются
    await ctx.trips.delay((await ctx.trips.upcoming())[0]["id"], 30)
    assert await tick(depart - timedelta(hours=3)) == []
    # «перезапуск»: новый сервис над той же БД
    ctx.trips = TripService(ctx.trips.db, ctx.trips.lock, ctx.tickets, clock=ctx.clock)
    assert "пора выезжать" in (await tick(depart - timedelta(hours=2, minutes=30)))[0]
    assert await tick(depart - timedelta(minutes=30)) == []  # для поезда нет «за 60 минут»
    assert "40 минут" in (await tick(depart - timedelta(minutes=10)))[0]
    assert "15 минут" in (await tick(arrive + timedelta(minutes=15)))[0]
    assert calls[-1]["section"] == "trip" and json.loads(calls[-1]["trips"])
    assert await tick(arrive + timedelta(minutes=20)) == []


async def test_reminders_past_skipped_flight_and_cleanup(ctx):
    outbox = Outbox(ctx.settings, ctx.redline)
    data = parse_manual("поездка самолет 26.12 14:00 - 26.12 16:00 Москва - Казань", NOW)
    await ctx.trips.add(data, b"%PDF-x")  # до вылета 2 часа: 24 ч и 3 ч уже прошли
    assert await trip_tick(ctx.trips, outbox) == 0
    ctx.clock.t = NOW + timedelta(hours=1, minutes=1)
    assert await trip_tick(ctx.trips, outbox) == 1
    assert "Регистрация" in ctx.redline.pusher.calls[-1]["text"]
    ctx.clock.t = NOW + timedelta(days=8)
    await trip_tick(ctx.trips, outbox)
    assert list(ctx.tickets.iterdir()) == [] and await ctx.trips.upcoming() == []
