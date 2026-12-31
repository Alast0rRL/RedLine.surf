"""Главный экран Redline (SPEC 0.36): один ответ для «дашборда» и чистые помощники к нему.

Здесь живёт сборка большого JSON `GET /dashboard` (режим, счётчик до дома/вахты, еда, вода,
сон, мониторинг, задачи, приветственная фраза) и служебные функции, которые удобно проверять тестами
без HTTP и без сети:

* `next_water_at` — когда ждать следующий слот воды (вахта — по расписанию смены, иначе — по
  включённым напоминаниям о воде). Чистая функция: время, пояс и данные передаются аргументами.
* `greeting`, `mode_value`, `counter_block`, `food_block`, `water_block`, `monitor_block`,
  `tasks_block`, `pick_phrase` — по одной маленькой функции на кусочек ответа.

Правило экрана: любой сбой одной части не должен ронять весь ответ. Сборщик `build_dashboard`
оборачивает каждую часть в try/except, пишет причину в журнал и подставляет безопасное значение.
"""
from __future__ import annotations

import logging
import time
from collections.abc import Iterable
from datetime import date, datetime, time as dtime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from redhead import monitor as monitor_mod
from redhead.food.service import DaySummary, FoodService
from redhead.gcal import HOME, VAHTA, GoogleCalendarClient, Where
from redhead.gtasks import GoogleTasksClient, Task
from redhead.hex.health import PHASES
from redhead.hex.service import HexService
from redhead.mute import mute_block
from redhead.plans.morning import SLEEP_MAX_H, SLEEP_MIN_H
from redhead.redline.feed import RedlineFeed
from redhead.reminders.service import ReminderService
from redhead.settings_repo import Settings
from redhead.timeutil import to_iso
from redhead.trips.service import TripService
from redhead.vahta.service import KEY_PHONE_TZ, Shift, VahtaService

log = logging.getLogger(__name__)

# Кэш задач Google: экран обновляется часто, а Google Tasks — сеть. 5 минут — как просил владелец.
TASKS_TTL_SEC = 300.0
# Окно, в котором «последняя фраза Мари» ещё считается свежей для строки приветствия.
PHRASE_WINDOW = timedelta(minutes=30)  # ответ Мари висит над головой полчаса, потом — приветствие
PHRASE_MAX = 140
# Окно «недавней тревоги» мониторинга: 🔴 в ленте за это время даёт уровень «warn».
MONITOR_WARN_WINDOW = timedelta(hours=24)


# ------------------------------------------------------------------ чистые помощники

def greeting(hour: int) -> str:
    """Приветствие по местному часу владельца (0–23)."""
    if 5 <= hour < 12:
        return "Доброе утро"
    if 12 <= hour < 18:
        return "Добрый день"
    if 18 <= hour < 23:
        return "Добрый вечер"
    return "Доброй ночи"


def mode_value(vahta_on: bool, shift: Shift | None) -> str:
    """Режим экрана: home (вахта выключена), night (ночная смена), иначе vahta."""
    if not vahta_on:
        return "home"
    return "night" if shift is not None and shift.key == "night" else "vahta"


def _next_clock(local_now: datetime, t: dtime, tz: ZoneInfo) -> datetime:
    """Ближайший момент со временем t строго после local_now (переход через полночь — на следующий день)."""
    dt = datetime.combine(local_now.date(), t, tzinfo=tz)
    return dt if dt > local_now else dt + timedelta(days=1)


def _parse_hhmm(value: str) -> dtime | None:
    """«ЧЧ:ММ» → time; мусор → None (расписание могло быть испорчено в БД)."""
    try:
        hh, mm = value.split(":")
        return dtime(int(hh), int(mm))
    except (ValueError, AttributeError):
        return None


def next_water_at(now_utc: datetime, tz: ZoneInfo, *, vahta_on: bool, shift: Shift | None,
                  reminder_times: Iterable[str]) -> datetime | None:
    """Ближайший будущий слот воды в UTC (или None, если напоминаний о воде нет).

    На вахте — по расписанию воды текущей смены (Shift.water, поле deadline). Дома — по временам
    включённых напоминаний о воде. Правило «недавно пили» здесь нарочно не учитывается: экран
    показывает, когда вода придёт по расписанию, а не когда она была в последний раз.
    """
    local_now = now_utc.astimezone(tz)
    if vahta_on:
        if shift is None:
            return None
        slots: list[dtime] = [m.deadline for m in shift.water]
    else:
        slots = [t for t in (_parse_hhmm(s) for s in reminder_times) if t is not None]
    if not slots:
        return None
    best = min(_next_clock(local_now, t, tz) for t in slots)
    return best.astimezone(timezone.utc)


def counter_block(where: Where | None) -> dict[str, Any]:
    """Счётчик «до дома»/«до вахты» по календарю — та же логика, что у /home и where_lines.

    Дома считаем до ближайшей вахты, на вахте (или где-то ещё) — до дома. Календарь недоступен —
    days = null, экран не ломается.
    """
    if where is None or not where.ok:
        return {"label": "до дома", "days": None}
    today = where.today
    cur = where.current
    title = cur.title.upper() if cur is not None else ""
    if title == HOME:
        nxt = where.next
        return {"label": "до вахты", "days": (nxt.first - today).days if nxt is not None else None}
    if where.home is not None:
        first: date | None = where.home.first
    elif cur is not None and title == VAHTA:
        first = cur.last + timedelta(days=1)
    else:
        first = None
    return {"label": "до дома", "days": (first - today).days if first is not None else None}


def session_block(where: Where | None) -> dict[str, Any] | None:
    """Учебная сессия по календарю (SPEC Мари 3.0, 4.1–4.2): показывается во всех режимах.

    None — календарь недоступен (ничего не знаем). state:
    * none — в календаре нет события «Сессия» → экран просит его создать;
    * upcoming — сессия впереди: days — сколько дней до первого дня;
    * active — сессия идёт: days — сколько дней до её конца (в последний день — 0).
    """
    if where is None or not where.ok:
        return None
    s = where.session
    if s is None:
        return {"state": "none", "days": None, "first": None, "last": None}
    today = where.today
    if s.first <= today:
        state, days = "active", s.left(today)
    else:
        state, days = "upcoming", (s.first - today).days
    return {"state": state, "days": days, "first": s.first.isoformat(), "last": s.last.isoformat()}


def food_block(summary: DaySummary) -> dict[str, Any]:
    """Еда за день для экрана: съедено, норма, БЖУ и черновики."""
    eaten = summary.eaten
    return {
        "kcal": eaten.kcal,
        "kcal_goal": summary.norms.kcal if summary.norms is not None else None,
        "protein": eaten.p,
        "fat": eaten.f,
        "carbs": eaten.c,
        "drafts_kcal": summary.drafts.kcal,
    }


def water_block(summary: DaySummary, next_at: datetime | None) -> dict[str, Any]:
    """Вода за день: выпито, цель и когда придёт следующее напоминание (UTC ISO или null)."""
    return {
        "ml": summary.water_ml,
        "goal_ml": summary.water_goal_ml,
        "next_at": to_iso(next_at) if next_at is not None else None,
    }


async def history_block(food: FoodService, kind: str, day: date, days: int = 7) -> dict[str, Any]:
    """История еды или воды для окна «нажал на модуль»: подробности дня `day` и итоги
    `days` дней по `day` включительно (от старых к новым) — для полосок недели.

    Еда: приёмы дня с позициями (черновики тоже, со статусом), итог съеденного и норма.
    Вода: записи дня (время, мл) и цель.
    """
    today = await food.today()
    week = await food.week(day, days)
    out: dict[str, Any] = {"kind": kind, "day": day.isoformat(), "today": today.isoformat()}
    current = week[-1]
    if kind == "water":
        out["goal_ml"] = current.water_goal_ml
        out["days"] = [{"day": s.day.isoformat(), "value": s.water_ml} for s in week]
        out["items"] = [{"id": w.id, "time": w.local_time, "ml": w.ml} for w in await food.day_water(day)]
        return out
    out["goal_kcal"] = current.norms.kcal if current.norms is not None else None
    out["days"] = [{"day": s.day.isoformat(), "value": s.eaten.kcal} for s in week]
    eaten = current.eaten
    out["total"] = {"kcal": eaten.kcal, "protein": eaten.p, "fat": eaten.f, "carbs": eaten.c,
                    "drafts_kcal": current.drafts.kcal}
    meals: dict[int, dict[str, Any]] = {}
    for e in await food.day_entries(day):
        m = meals.get(e.meal_id)
        if m is None:
            meal = await food.get_meal(e.meal_id)
            m = meals[e.meal_id] = {"id": e.meal_id, "time": e.local_time,
                                    "name": meal.meal_name if meal is not None else "",
                                    "draft": e.status not in ("confirmed", "auto_confirmed"),
                                    "kcal": 0, "items": []}
        n = e.pos.nutrients
        m["items"].append({"name": e.pos.product, "grams": round(e.pos.grams) if e.pos.grams else None,
                           "qty": e.pos.qty_text, "kcal": n.kcal if n is not None else None})
        if n is not None:
            m["kcal"] += n.kcal
    out["meals"] = list(meals.values())
    return out


def sleep_night(rec: dict[str, Any] | None) -> dict[str, Any] | None:
    """Одна ночь для экрана: времена «ЧЧ:ММ», длительность в минутах и источник."""
    if rec is None:
        return None
    hhmm = {k: f"{rec[k] // 60:02d}:{rec[k] % 60:02d}" for k in ("start", "end")}
    return {**hhmm, "minutes": rec["minutes"], "source": rec["source"], "quality": rec.get("quality")}


def usual_sleep(nights: list[dict[str, Any]]) -> dict[str, int] | None:
    """Обычные для владельца фазы — среднее по ночам, где они есть. Меньше пяти ночей — сравнивать не с чем."""
    known = [n["quality"] for n in nights if n.get("quality")]
    if len(known) < 5:
        return None
    return {phase: round(sum(q[phase] for q in known) / len(known)) for phase in PHASES}


async def sleep_block(hexes: HexService, today: date) -> dict[str, Any]:
    """Сон для главного экрана: ночь, кончившаяся сегодня, и сколько дней данных нет."""
    night = (await hexes.sleep_days(today, today)).get(today)
    last = await hexes.last_sleep_day()
    return {"today": sleep_night(night), "last_day": last.isoformat() if last is not None else None,
            "days_missing": max((today - last).days, 0) if last is not None else None}


USUAL_DAYS = 30  # за сколько дней до ночи считать «обычно»


async def sleep_history_block(hexes: HexService, day: date, today: date, days: int = 7) -> dict[str, Any]:
    """История сна: ночь дня `day` и длительности за `days` дней по него (0 — данных нет)."""
    start = day - timedelta(days=days - 1)
    nights = await hexes.sleep_days(min(start, day - timedelta(days=USUAL_DAYS)), day)
    week = {d: n for d, n in nights.items() if d >= start}
    last = await hexes.last_sleep_day()
    return {"kind": "sleep", "day": day.isoformat(), "today": today.isoformat(),
            "goal_min": SLEEP_MIN_H * 60, "goal_max": SLEEP_MAX_H * 60,
            "days": [{"day": d.isoformat(), "value": week[d]["minutes"] if d in week else 0}
                     for d in (start + timedelta(days=n) for n in range(days))],
            "night": sleep_night(week.get(day)),
            "usual": usual_sleep([n for d, n in nights.items() if d < day]),
            "last_day": last.isoformat() if last is not None else None}


async def monitor_block(feed: RedlineFeed, monitor_state: Path | None, notify: bool,
                        now_utc: datetime) -> dict[str, Any]:
    """Мониторинг: текущие падения, уровень (ok/warn/down), последняя тревога и «когда шёл опрос».

    level = down — что-то лежит сейчас; warn — сейчас всё работает, но 🔴 в ленте был за последние
    24 часа; ok — ни того, ни другого. last_incident_at — время самой новой записи 🔴 (без ограничения
    по возрасту), чтобы клиент мог показать «последняя авария».
    """
    down: list[dict[str, Any]] = []
    last_run: float | None = None
    if monitor_state is not None:
        state = monitor_mod.load_state(monitor_state)
        raw_last = state.get("last_run")
        last_run = float(raw_last) if isinstance(raw_last, (int, float)) else None
        for key, check in (state.get("checks") or {}).items():
            if isinstance(check, dict) and check.get("down"):
                down.append({"key": key, "title": monitor_mod.TITLES.get(key, key),
                             "since": check.get("since")})
    # Самая новая тревога (🔴) в истории мониторинга. Время в БД — ISO (to_iso), сравниваем строкой.
    # Текст тревоги — «🔴 {название}: не работает с … — причина» (mari/monitor.py): название берём до «: ».
    last_incident_at: str | None = None
    last_incident_title: str | None = None
    cur = await feed.db.execute(
        "SELECT created_at, text FROM redline_messages WHERE kind = 'monitor' AND text LIKE ? "
        "ORDER BY id DESC LIMIT 1", ("🔴%",))
    row = await cur.fetchone()
    if row is not None:
        last_incident_at = row[0]
        last_incident_title = str(row[1]).removeprefix("🔴").split(": ", 1)[0].strip() or None
    warn = last_incident_at is not None and last_incident_at >= to_iso(now_utc - MONITOR_WARN_WINDOW)
    level = "down" if down else ("warn" if warn else "ok")
    return {"level": level, "down": down, "last_incident_at": last_incident_at,
            "last_incident_title": last_incident_title, "notify": notify, "last_run": last_run}


def tasks_block(items: list[Task] | None, today: date, error: str | None) -> dict[str, Any]:
    """Задачи Google на сегодня и просроченные: плоский список для экрана + текст ошибки."""
    out: list[dict[str, Any]] = []
    for task in items or []:
        overdue = bool(task.overdue)
        days_overdue = (today - task.due).days if overdue and task.due is not None else 0
        out.append({"title": task.title,
                    "due": task.due.isoformat() if task.due is not None else None,
                    "overdue": overdue,
                    "days_overdue": days_overdue})
    return {"items": out, "error": error}


async def pick_phrase(feed: RedlineFeed, now_utc: datetime, tz: ZoneInfo) -> str:
    """Фраза над головой: последний ответ Мари владельцу (вид reply) за PHRASE_WINDOW, иначе приветствие.

    Напоминания, вахту и мониторинг сюда не берём: старое «Вода! Сейчас.» висело над головой и
    противоречило «пить через 8 мин» (жалоба владельца 08.12.2026). Срочное экран считает сам.
    """
    cur = await feed.db.execute(
        "SELECT text FROM redline_messages WHERE direction = 'out' AND kind = 'reply' "
        "AND created_at >= ? ORDER BY id DESC LIMIT 1", (to_iso(now_utc - PHRASE_WINDOW),))
    row = await cur.fetchone()
    if row is not None:
        first_line = (row[0].splitlines() or [""])[0].strip()
        if first_line:
            return first_line[:PHRASE_MAX]
    return greeting(now_utc.astimezone(tz).hour)


class TasksCache:
    """Кэш задач Google на TASKS_TTL_SEC секунд (в памяти процесса).

    Google Tasks — сеть, а `/dashboard` дёргается при каждом открытии экрана. Кэшируем и успех,
    и ошибку (None), чтобы падающий API не тормозил экран каждые несколько секунд.
    """

    def __init__(self) -> None:
        self._tz: str | None = None
        self._at: float = 0.0
        self._items: list[Task] | None = None
        self._error: str | None = None

    async def get(self, client: GoogleTasksClient | None, tz: str) -> tuple[list[Task] | None, str | None]:
        """Вернуть (задачи|None, ошибка|None), при необходимости перечитав Google Tasks."""
        now = time.monotonic()
        if self._tz == tz and now - self._at < TASKS_TTL_SEC:
            return self._items, self._error
        if client is None or not client.configured:
            items, error = None, "Google Tasks не подключены"
        else:
            items = await client.today(tz)
            error = None if items is not None else "Не удалось получить задачи из Google Tasks"
        self._tz, self._at, self._items, self._error = tz, now, items, error
        return items, error


# ------------------------------------------------------------------ сборка всего ответа

async def compute_next_water(now_utc: datetime, settings: Settings, vahta: VahtaService | None,
                             reminders: ReminderService | None) -> datetime | None:
    """Следующий слот воды с учётом текущего режима и напоминаний. Ошибки наружу не бросает."""
    tz = ZoneInfo(await settings.tz())
    vahta_on = await vahta.is_on() if vahta is not None else False
    shift = await vahta.shift() if vahta is not None else None
    times: list[str] = []
    if reminders is not None:
        for rem in await reminders.list():
            if rem.enabled and rem.kind == "water":
                times.extend(rem.times)
    return next_water_at(now_utc, tz, vahta_on=vahta_on, shift=shift, reminder_times=times)


def _default_water() -> dict[str, Any]:
    return {"ml": 0, "goal_ml": 0, "next_at": None}


def _default_monitor() -> dict[str, Any]:
    return {"level": "ok", "down": [], "last_incident_at": None, "last_incident_title": None,
            "notify": True, "last_run": None}


async def build_dashboard(*, food: FoodService, settings: Settings, vahta: VahtaService | None,
                          reminders: ReminderService | None, calendar: GoogleCalendarClient | None,
                          tasks: GoogleTasksClient | None, tasks_cache: TasksCache, feed: RedlineFeed,
                          monitor_state: Path | None, trips: TripService | None = None,
                          hexes: HexService | None = None) -> dict[str, Any]:
    """Собрать ответ `GET /dashboard`. Каждая часть в своём try/except — экран не падает целиком."""
    now = food.clock()
    tz = ZoneInfo(await settings.tz())

    # Режим и смена вахты (нужны и для воды). Сбой не должен ронять экран — считаем «дома».
    vahta_on, shift = False, None
    if vahta is not None:
        try:
            vahta_on, shift = await vahta.is_on(), await vahta.shift()
        except Exception:  # noqa: BLE001
            log.exception("Dashboard: не удалось прочитать режим вахты")

    # Еда за день (источник и для блока воды).
    summary: DaySummary | None = None
    try:
        summary = await food.summary(await food.today())
        food_part = food_block(summary)
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось собрать еду")
        food_part = {"kcal": 0, "kcal_goal": None, "protein": None, "fat": None, "carbs": None,
                     "drafts_kcal": 0}

    # Вода: сводка дня + ближайшее напоминание.
    try:
        base_summary = summary if summary is not None else await food.summary(await food.today())
        water_part = water_block(base_summary, await compute_next_water(now, settings, vahta, reminders))
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось собрать воду")
        water_part = _default_water()

    # Сон за эту ночь: без сервиса показателей или при сбое — null.
    sleep_part = None
    if hexes is not None:
        try:
            sleep_part = await sleep_block(hexes, await food.today())
        except Exception:  # noqa: BLE001
            log.exception("Dashboard: не удалось собрать сон")

    # Счётчик до дома/вахты — по календарю (сеть), может быть недоступен.
    try:
        where = await calendar.where(await settings.tz()) if calendar is not None else None
        counter_part = counter_block(where)
        session_part = session_block(where)
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось прочитать календарь")
        counter_part = {"label": "до дома", "days": None}
        session_part = None

    # Мониторинг: файл состояния + история тревог из ленты.
    try:
        notify = await settings.get("monitor_notify") != "off"
        monitor_part = await monitor_block(feed, monitor_state, notify, now)
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось собрать мониторинг")
        monitor_part = _default_monitor()

    # Задачи Google (кэш 5 минут).
    try:
        today = now.astimezone(tz).date()
        items, error = await tasks_cache.get(tasks, await settings.tz())
        tasks_part = tasks_block(items, today, error)
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось собрать задачи")
        tasks_part = {"items": [], "error": "Не удалось получить задачи"}

    # Фраза приветствия: свежий ответ Мари или приветствие по часу.
    try:
        phrase_part = await pick_phrase(feed, now, tz)
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось выбрать фразу")
        phrase_part = greeting(now.astimezone(tz).hour)

    # Мут напоминаний (переключатель «Напоминания» на экране).
    try:
        mute_part = await mute_block(settings, now)
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось прочитать мут")
        mute_part = {"state": "on", "label": "Включены"}

    try:
        trips_part = await trips.upcoming() if trips is not None else []
    except Exception:  # noqa: BLE001
        log.exception("Dashboard: не удалось прочитать поездки")
        trips_part = []

    phone_tz = await settings.get(KEY_PHONE_TZ)

    return {
        "trips": trips_part,
        "mode": mode_value(vahta_on, shift),
        "mute": mute_part,
        "phone_tz": phone_tz,
        "counter": counter_part,
        "session": session_part,
        "food": food_part,
        "water": water_part,
        "sleep": sleep_part,
        "monitor": monitor_part,
        "tasks": tasks_part,
        "phrase": phrase_part,
    }
