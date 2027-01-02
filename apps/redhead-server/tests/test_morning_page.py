"""Данные утренней страницы: plans/page.py (02.01.2027)."""
from __future__ import annotations

from datetime import date
from types import SimpleNamespace as NS

from redhead.gcal import Stay, Where, parse_where
from redhead.gtasks import Task
from redhead.plans.page import build_page, day_list, remind, terms
from redhead.weather import NoForecast, Weather

DAY = date(2027, 1, 2)


def _day(kcal: int, water: int) -> NS:
    return NS(eaten=NS(kcal=kcal), water_ml=water, water_goal_ml=2000, norms=NS(kcal=2195))


async def test_page():
    asked = []

    async def summary(day):
        asked.append(day)
        return _day(3000, 1500) if day == date(2027, 1, 1) else _day(2000, 500) if day == date(2026, 12, 31) else _day(0, 0)

    async def sleep_days(a, b):
        return {DAY: {"start": 1367, "end": 484, "minutes": 553, "source": "watch", "quality": {"deep": 51}}}

    page = await build_page(
        NS(summary=summary), NS(sleep_days=sleep_days), DAY, night=False, plan=None,
        weather=Weather(-20.3, -15.6, 0, 0, 3, 11, "Пыть-Ях"),
        tasks=[Task("Ногти", DAY), Task("Чертить", date(2027, 1, 1), True)],
        where=Where(DAY, current=Stay("ДОМ", date(2026, 12, 26), date(2027, 1, 9))))
    assert (asked[0], asked[-1], len(asked)) == (date(2026, 12, 26), date(2027, 1, 1), 7)
    assert page["totals"] == {"kcal_goal": 2195, "water_goal": 2000, "yesterday": {"kcal": 3000, "water": 1500},
                              "week": {"kcal": 2500, "water": 1000}}
    assert page["sleep"]["start"] == "22:47" and page["sleep"]["minutes"] == 553
    assert page["weather"] == {"min": -20, "max": -16, "text": "пасмурно", "now": None, "sky": "cloud",
                               "wet": 0, "wind": 3, "city": "Пыть-Ях"}
    assert page["terms"][0] == {"days": 7, "label": "ещё дома", "date": "2027-01-09", "last": True}
    assert page["day"] == {"timed": [], "free": ["Ногти"], "late": ["Чертить"], "tasks_ok": True}


async def test_page_survives_failures():
    async def broken(*_):
        raise RuntimeError("нет базы")

    page = await build_page(NS(summary=broken), NS(sleep_days=broken), DAY, night=True, plan="план",
                            weather=NoForecast("Пыть-Ях"), tasks=None, where=Where(DAY, ok=False))
    assert page == {"date": "2027-01-02", "night": True, "sleep": None, "totals": None, "weather": None,
                    "terms": None, "trip": None, "day": None, "remind": [], "plan": "план"}


def _timed(title: str, day: str, a: str, b: str) -> dict:
    return {"summary": title, "start": {"dateTime": f"{day}T{a}:00+05:00"}, "end": {"dateTime": f"{day}T{b}:00+05:00"}}


def _whole(title: str, first: str, end: str) -> dict:
    return {"summary": title, "start": {"date": first}, "end": {"date": end}}


EVENTS = [
    _whole("ДОМ", "2026-12-26", "2027-01-10"), _whole("Сессия", "2027-01-10", "2027-01-29"),
    _timed("Билеты до Питера ", "2027-01-02", "14:15", "15:15"), _timed("Стирка", "2027-01-02", "10:45", "11:30"),
    _timed("https://youtube.com/x", "2027-01-04", "06:30", "07:00"), _timed("Глория джинс", "2027-01-04", "10:00", "10:30"),
    _whole("Алия – день рождения", "2027-01-06", "2027-01-07"), _whole("Мегафон", "2027-01-18", "2027-01-19"),
]
TASKS = [Task("билеты до питера", DAY), Task("Ногти", DAY), Task("Чертить", date(2027, 1, 1), True)]


def test_day_and_reminders_from_calendar():
    where = parse_where(EVENTS, DAY, "Asia/Yekaterinburg")
    day = day_list(TASKS, where)
    assert [(x["time"], x["title"]) for x in day["timed"]] == [("10:45", "Стирка"), ("14:15", "Билеты до Питера")]
    assert day["free"] == ["Ногти"] and day["late"] == ["Чертить"]
    assert [(x["days"], x["title"], x["note"]) for x in remind(TASKS, where)] == [
        (8, "билеты до питера", "session"), (2, "Глория джинс", None), (4, "Алия", "birthday")]


def test_terms():
    got = lambda w: [(t["days"], t["label"]) for t in terms(w)]  # noqa: E731
    assert got(parse_where(EVENTS, DAY, "UTC")) == [(8, "до сессии"), (7, "ещё дома"), (None, "до вахты")]
    vahta = [_whole("ВАХТА", "2027-01-12", "2027-02-20")]
    assert got(parse_where([*EVENTS, *vahta], DAY, "UTC"))[2] == (10, "до вахты")
    assert got(parse_where(vahta, date(2027, 1, 20), "UTC")) == [(31, "до дома")]
    assert got(parse_where(EVENTS, date(2027, 1, 20), "UTC")) == [(8, "до конца сессии"), (None, "до вахты")]
