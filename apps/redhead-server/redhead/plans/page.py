"""Данные утренней страницы на телефоне (02.01.2027): те же части, что у утреннего сообщения, но числами.

Страница (apps/chat/src/redhead-site/morning) сама к API не ходит: данные ей отдаёт приложение из GET /mari/morning.
Части независимы: чего нет — null, страница этот блок не показывает.
"""
from __future__ import annotations

import logging
import re
from datetime import date, timedelta
from typing import Any

from redhead.gcal import HOME, VAHTA, Where
from redhead.plans.morning import WEEK_DAYS
from redhead.weather import Weather

log = logging.getLogger(__name__)


TICKET_DAYS = 14  # за сколько дней до сессии напоминать о билетах из задач
BIRTHDAY = re.compile(r"(?i)\s*[–—-]\s*день рождения\s*$")


def _key(title: str) -> str:
    return " ".join(title.split()).casefold()


def _sky(code: int) -> str:
    if code in (71, 73, 75, 77, 85, 86):
        return "snow"
    if code >= 51:
        return "rain"
    return "sun" if code in (0, 1) else "cloud"


def terms(where: Where | None) -> list[dict[str, Any]] | None:
    """Сроки плитками: сессия, дом, вахта. days=None — даты в календаре нет. Календарь недоступен → None."""
    if where is None or not where.ok:
        return None
    today, current = where.today, where.current

    def until(day: date, label: str) -> dict[str, Any]:
        return {"days": (day - today).days, "label": label, "date": day.isoformat(), "last": False}

    def left(day: date, label: str) -> dict[str, Any]:
        return {"days": (day - today).days, "label": label, "date": day.isoformat(), "last": True}

    found = []
    if s := where.session:
        found.append(until(s.first, "до сессии") if s.first > today else left(s.last, "до конца сессии"))
    place = current.title.strip().upper() if current else None
    if place == HOME:
        found.append(left(current.last, "ещё дома"))  # type: ignore[union-attr]
    elif where.home:
        found.append(until(where.home.first, "до дома"))
    elif place == VAHTA:
        found.append(until(current.last + timedelta(days=1), "до дома"))  # type: ignore[union-attr]
    if place != VAHTA:
        v = where.vahta
        found.append(until(v.first, "до вахты") if v else {"days": None, "label": "до вахты", "date": None, "last": False})
    return found


def day_list(tasks: list[Any] | None, where: Where | None) -> dict[str, Any] | None:
    """Дела дня. Времени у задач Google нет, но задача со временем видна в календаре событием с тем же именем."""
    if tasks is None and (where is None or not where.ok):
        return None
    events = [e for e in where.events if e.day == where.today and not BIRTHDAY.search(e.title)] if where else []
    timed = [{"time": e.time, "title": e.title} for e in events if e.time]
    shown = {_key(e["title"]) for e in timed}
    free = [e.title for e in events if not e.time]
    free += [t.title for t in tasks or [] if not t.overdue and _key(t.title) not in {*shown, *map(_key, free)}]
    return {"timed": timed, "free": free, "late": [t.title for t in tasks or [] if t.overdue], "tasks_ok": tasks is not None}


def remind(tasks: list[Any] | None, where: Where | None) -> list[dict[str, Any]]:
    """«Не забудь»: билеты перед сессией, дни рождения и события ближайшей недели."""
    if where is None or not where.ok:
        return []
    found = []
    if where.session and 0 < (days := (where.session.first - where.today).days) <= TICKET_DAYS:
        found += [{"days": days, "title": t.title, "note": "session", "date": None, "time": None}
                  for t in tasks or [] if "билет" in t.title.casefold()][:1]
    for e in where.events:
        birthday = BIRTHDAY.search(e.title) is not None
        if (e.day == where.today and not birthday) or e.title.startswith(("http://", "https://")):
            continue
        found.append({"days": (e.day - where.today).days, "title": BIRTHDAY.sub("", e.title),
                      "note": "birthday" if birthday else None, "date": e.day.isoformat(), "time": e.time})
    return found


def weather_data(weather: Any) -> dict[str, Any] | None:
    if not isinstance(weather, Weather):
        return None
    return {"min": round(weather.temp_min), "max": round(weather.temp_max), "text": weather.text.split(" ", 1)[-1].lower(),
            "now": round(weather.now) if weather.now is not None else None, "sky": _sky(weather.code),
            "wet": round(weather.precip_prob),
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
                     where: Where | None, plan: str | None,
                     trip: dict[str, Any] | None = None) -> dict[str, Any]:
    from redhead.redline.dashboard import sleep_night  # здесь, а не сверху: круговой импорт

    async def sleep() -> dict[str, Any] | None:
        return sleep_night((await hexes.sleep_days(today, today)).get(today))

    async def eaten() -> dict[str, Any]:
        return totals([await food.summary(today - timedelta(days=i)) for i in range(WEEK_DAYS, 0, -1)])

    return {
        "date": today.isoformat(), "night": night,
        "sleep": await _part("сон", sleep()) if hexes is not None else None,
        "totals": await _part("итоги", eaten()) if food is not None else None,
        "weather": weather_data(weather),
        "terms": terms(where),
        "trip": trip,
        "day": day_list(tasks, where),
        "remind": remind(tasks, where),
        "plan": plan,
    }
