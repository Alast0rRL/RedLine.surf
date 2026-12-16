"""Google Календарь: где владелец (вахта/дом), дни прошло/осталось, отказы без доступа (заглушки)."""
import json
from datetime import date, datetime, timezone

from aiohttp import web

from redhead.gcal import GoogleCalendarClient, Stay, Where, home_text, parse_where, where_lines
from redhead.plans.greeting import compose_morning

TZ = "Asia/Yekaterinburg"  # UTC+5: 21.11.2026 03:00 UTC = 08:00 местного
NOW = lambda: datetime(2026, 11, 21, 3, tzinfo=timezone.utc)
TODAY = date(2026, 11, 21)


def all_day(title, first, end_exclusive, **extra):
    return {"summary": title, "start": {"date": first}, "end": {"date": end_exclusive}, **extra}


def events_payload():
    """Как в календаре владельца: долгие ВАХТА и ДОМ, однодневные напоминания и события со временем."""
    return [
        all_day("ВАХТА", "2026-11-11", "2026-12-26"),
        all_day("Спишется мегафон", "2026-12-21", "2026-12-22"),      # один день — не место
        {"summary": "Подъем", "start": {"dateTime": "2026-11-21T07:00:00+05:00"},
         "end": {"dateTime": "2026-11-21T07:30:00+05:00"}},           # со временем — не место
        all_day("ДОМ", "2026-12-26", "2027-01-12"),
        all_day("Отменено", "2026-11-20", "2026-11-30", status="cancelled"),
    ]


def test_parse_where_counts_days():
    where = parse_where(events_payload(), TODAY)
    assert where.current == Stay("ВАХТА", date(2026, 11, 11), date(2026, 12, 25))
    assert where.current.total == 45
    assert where.current.day_no(TODAY) == 11
    assert where.current.left(TODAY) == 34
    assert where.next == Stay("ДОМ", date(2026, 12, 26), date(2027, 1, 11))


def test_where_lines_vahta():
    where = parse_where(events_payload(), TODAY)
    assert where_lines(where) == ["⛑ Вахта: 11 дней · осталось 34 дня"]
    at = lambda d: where_lines(parse_where(events_payload(), d))
    assert at(date(2026, 12, 18)) == ["⛑ Вахта: 38 дней · осталась неделя"]
    assert at(date(2026, 12, 24)) == ["⛑ Вахта: 44 дня · остался 1 день"]
    assert at(date(2026, 12, 25)) == ["⛑ Последний день вахты 🎉"]


def test_where_lines_home_and_gaps():
    """Дома считаем, сколько до вахты; накануне — «Завтра на вахту»."""
    events = [all_day("ДОМ", "2026-12-26", "2027-01-12"), all_day("ВАХТА", "2027-01-12", "2027-02-26")]
    at = lambda d: where_lines(parse_where(events, d))
    assert at(date(2027, 1, 1)) == ["🏠 Дома: 7 дней · до вахты 11 дней"]
    assert at(date(2027, 1, 5)) == ["🏠 Дома: 11 дней · до вахты неделя"]
    assert at(date(2027, 1, 11)) == ["🏠 Завтра на вахту"]
    # Дом без следующей вахты в календаре — просто «осталось»
    assert at(date(2026, 12, 26))[0].startswith("🏠 Дома: 1 день")
    only_home = [all_day("ДОМ", "2026-12-26", "2027-01-12")]
    assert where_lines(parse_where(only_home, date(2027, 1, 1))) == ["🏠 Дома: 7 дней · осталось 10 дней"]
    assert where_lines(parse_where(only_home, date(2027, 1, 11))) == ["🏠 Последний день дома"]
    # Ничего сейчас не отмечено: до ближайшего периода; незнакомое название — как есть
    assert where_lines(parse_where([all_day("ВАХТА", "2026-11-24", "2026-12-01")], TODAY)) == \
        ["⛑ До вахты 3 дня (с 24.11)"]
    assert where_lines(parse_where([all_day("ВАХТА", "2026-11-22", "2026-12-01")], TODAY)) == \
        ["⛑ Завтра на вахту"]
    assert where_lines(parse_where([all_day("ПИТЕР", "2027-02-01", "2027-02-10")], TODAY)) == \
        ["📍 До «ПИТЕР» 72 дня (с 01.02)"]
    assert where_lines(parse_where([all_day("ПИТЕР", "2026-11-20", "2026-11-25")], TODAY)) == \
        ["📍 ПИТЕР: 2 дня · осталось 3 дня"]
    assert where_lines(Where(TODAY)) == []
    assert where_lines(Where(TODAY, ok=False)) == ["📍 Календарь: нет доступа"]
    assert where_lines(None) == []


def test_nested_stay_wins():
    """«ПИТЕР» внутри «ДОМ» — текущим считается более позднее (уточняющее)."""
    events = [all_day("ДОМ", "2026-11-01", "2026-12-01"), all_day("ПИТЕР", "2026-11-20", "2026-11-25")]
    assert parse_where(events, TODAY).current.title == "ПИТЕР"


def test_greeting_includes_where():
    where = parse_where(events_payload(), TODAY)
    lines = compose_morning(None, None, [], False, where=where).splitlines()
    assert lines[:2] == ["☀️ Доброе утро!", "⛑ Вахта: 11 дней · осталось 34 дня"]


class FakeGoogle:
    def __init__(self, events_status=200, pages=1):
        self.events_status, self.pages = events_status, pages
        self.calls = []

    async def token(self, request):
        return web.json_response({"access_token": "access-1", "expires_in": 3600})

    async def events(self, request):
        self.calls.append(dict(request.query))
        if self.events_status != 200:
            return web.json_response({"error": {"code": 403}}, status=self.events_status)
        items = events_payload()
        if self.pages == 2 and "pageToken" not in request.query:
            return web.json_response({"items": items[3:], "nextPageToken": "p2"})
        if self.pages == 2:
            return web.json_response({"items": items[:3]})
        return web.json_response({"items": items})


async def make_client(aiohttp_server, tmp_path, monkeypatch, **kwargs):
    fake = FakeGoogle(**kwargs)
    app = web.Application()
    app.router.add_post("/token", fake.token)
    app.router.add_get("/calendar/v3/calendars/primary/events", fake.events)
    srv = await aiohttp_server(app)
    monkeypatch.setattr("redhead.gcal.EVENTS_URL", str(srv.make_url("/calendar/v3/calendars/primary/events")))
    token_path = tmp_path / "token.json"
    token_path.write_text(json.dumps({
        "client_id": "cid", "client_secret": "sec", "refresh_token": "ref",
        "token_uri": str(srv.make_url("/token")),
    }), encoding="utf-8")
    return fake, GoogleCalendarClient(token_path, clock=NOW)


async def test_client_where_and_params(aiohttp_server, tmp_path, monkeypatch):
    fake, client = await make_client(aiohttp_server, tmp_path, monkeypatch, pages=2)
    where = await client.where(TZ)
    assert where.current.title == "ВАХТА" and where.next.title == "ДОМ"
    params = fake.calls[0]
    assert params["timeMin"] == "2026-11-21T00:00:00+05:00"
    assert params["timeMax"] == "2027-03-21T00:00:00+05:00"
    assert params["singleEvents"] == "true" and params["orderBy"] == "startTime"
    assert fake.calls[1]["pageToken"] == "p2"


async def test_client_no_access(aiohttp_server, tmp_path, monkeypatch):
    # Старый токен только с tasks.readonly → 403 → None
    _, client = await make_client(aiohttp_server, tmp_path, monkeypatch, events_status=403)
    assert await client.where(TZ) is None
    assert await GoogleCalendarClient(None, clock=NOW).where(TZ) is None


def test_home_text():
    """SPEC 0.30: /home считает до первого дня дома."""
    said = lambda events, d: home_text(parse_where(events, d))
    events = events_payload()
    assert said(events, TODAY) == "🏠 До дома 35 дней (26.12)"
    assert said(events, date(2026, 12, 25)) == "🏠 Завтра домой (26.12) 🎉"
    assert said(events, date(2026, 12, 26)) == "🏠 Вы уже дома"
    vahta = all_day("ВАХТА", "2026-11-11", "2026-12-26")
    assert said([vahta], TODAY) == "🏠 До дома 35 дней (26.12)"                # «ДОМ» не отмечен
    piter = all_day("ПИТЕР", "2026-12-26", "2026-12-30")
    home = all_day("Дом", "2026-12-30", "2027-01-10")
    assert said([vahta, piter, home], TODAY) == "🏠 До дома 39 дней (30.12)"  # через Питер
    assert "Не вижу" in said([], TODAY)
    assert home_text(None) == home_text(Where(TODAY, ok=False)) == "📍 Календарь: нет доступа"


def timed(title, start, end, **extra):
    return {"summary": title, "start": {"dateTime": start}, "end": {"dateTime": end}, **extra}


def test_parse_where_timed_session_single_day():
    # Владелец поставил сессию со временем (не «на весь день») — она тоже должна находиться.
    tomorrow = "2026-11-22T10:00:00+05:00"
    tomorrow_end = "2026-11-22T14:00:00+05:00"
    where = parse_where([timed("Сессия", tomorrow, tomorrow_end)], TODAY, TZ)
    assert where.session == Stay("Сессия", date(2026, 11, 22), date(2026, 11, 22))
    assert where.current is None  # сессия не подменяет место


def test_parse_where_timed_session_multiday_and_lowercase():
    where = parse_where([timed("зимняя сессия", "2026-11-22T09:00:00+05:00",
                               "2026-11-24T18:00:00+05:00")], TODAY, TZ)
    assert where.session == Stay("зимняя сессия", date(2026, 11, 22), date(2026, 11, 24))


def test_parse_where_timed_session_midnight_end_exclusive():
    # Конец ровно в 00:00 — это уже следующий день по календарю, не включаем его.
    where = parse_where([timed("Сессия", "2026-11-22T10:00:00+05:00",
                               "2026-11-23T00:00:00+05:00")], TODAY, TZ)
    assert where.session == Stay("Сессия", date(2026, 11, 22), date(2026, 11, 22))
