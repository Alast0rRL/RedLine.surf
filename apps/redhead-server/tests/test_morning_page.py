"""Данные утренней страницы: plans/page.py (02.01.2027)."""
from __future__ import annotations

from datetime import date
from types import SimpleNamespace as NS

from redhead.gcal import Stay, Where
from redhead.gtasks import Task
from redhead.plans.page import build_page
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
    assert page["weather"] == {"min": -20, "max": -16, "text": "пасмурно", "wind": 3, "city": "Пыть-Ях"}
    assert page["place"].startswith("Дома: 8 дней")
    assert page["tasks"][1] == {"title": "Чертить", "overdue": True, "due": "2027-01-01"}


async def test_page_survives_failures():
    async def broken(*_):
        raise RuntimeError("нет базы")

    page = await build_page(NS(summary=broken), NS(sleep_days=broken), DAY, night=True, plan="план",
                            weather=NoForecast("Пыть-Ях"), tasks=None, where=Where(DAY, ok=False))
    assert page == {"date": "2027-01-02", "night": True, "sleep": None, "totals": None, "weather": None,
                    "place": None, "tasks": None, "plan": "план"}
