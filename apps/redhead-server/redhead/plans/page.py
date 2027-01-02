"""Данные утренней страницы на телефоне (02.01.2027): те же части, что у утреннего сообщения, но числами.

Страница (apps/chat/src/redhead-site/morning) сама к API не ходит: данные ей отдаёт приложение из GET /mari/morning.
Части независимы: чего нет — null, страница этот блок не показывает.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta
from typing import Any

from redhead.gcal import Where, where_lines
from redhead.plans.morning import WEEK_DAYS
from redhead.weather import Weather

log = logging.getLogger(__name__)


def _plain(line: str) -> str:
    """«🏠 Дома: 8 дней» → «Дома: 8 дней»: на странице эмодзи нет."""
    return line.split(" ", 1)[-1].replace("🎉", "").strip()


def weather_data(weather: Any) -> dict[str, Any] | None:
    if not isinstance(weather, Weather):
        return None
    return {"min": round(weather.temp_min), "max": round(weather.temp_max), "text": _plain(weather.text).lower(),
            "wind": round(weather.wind_max / 3.6), "city": weather.city}


def totals(days: list[Any]) -> dict[str, Any]:
    """Вчера и среднее за неделю; дни без записей в среднее не берём (то же правило, что в week_lines)."""
    last = days[-1]
    fed = [d.eaten.kcal for d in days if d.eaten.kcal > 0]
    watered = [d.water_ml for d in days if d.water_ml]
    return {"kcal_goal": round(last.norms.kcal) if last.norms else None, "water_goal": last.water_goal_ml,
            "yesterday": {"kcal": round(last.eaten.kcal), "water": last.water_ml},
            "week": {"kcal": round(sum(fed) / len(fed)) if fed else None,
                     "water": round(sum(watered) / len(watered)) if watered else None}}


async def _part(name: str, build: Any) -> Any:
    try:
        return await build
    except Exception:  # noqa: BLE001 — одна часть не должна оставить без утра
        log.exception("Утренняя страница: %s", name)
        return None


async def build_page(food: Any, hexes: Any, today: date, *, night: bool, weather: Any, tasks: list[Any] | None,
                     where: Where | None, plan: str | None) -> dict[str, Any]:
    from redhead.redline.dashboard import sleep_night  # здесь, а не сверху: круговой импорт

    async def sleep() -> dict[str, Any] | None:
        return sleep_night((await hexes.sleep_days(today, today)).get(today))

    async def eaten() -> dict[str, Any]:
        return totals([await food.summary(today - timedelta(days=i)) for i in range(WEEK_DAYS, 0, -1)])

    place = where_lines(where) if where is not None and where.ok else []
    return {
        "date": today.isoformat(), "night": night,
        "sleep": await _part("сон", sleep()) if hexes is not None else None,
        "totals": await _part("итоги", eaten()) if food is not None else None,
        "weather": weather_data(weather),
        "place": _plain(place[0]) if place else None,
        "tasks": None if tasks is None else [
            {"title": t.title, "overdue": t.overdue, "due": t.due.isoformat() if t.due else None} for t in tasks],
        "plan": plan,
    }
