"""План на день и утреннее приветствие (SPEC «Изменения 0.13», решение владельца 18.11.2026).

Big Pickle в конце вечернего кайдзена может прислать текст плана на завтра (POST /plan, api/server.py).
Раньше утром уходили два сообщения: сводка и отдельно текст плана из заметки Obsidian; если плана
не было, приходило «Плана на сегодня нет». Теперь зависимость от заметки убрана: место по
календарю, погода, сон, задачи и итоги вчера/за неделю идут ОДНИМ сообщением (plans/greeting.py;
с SPEC 0.24 — без вступления модели). Пришедший POST /plan текст больше не отправляется отдельно: он добавляется в конце
под «🗒 План из кайдзена:». Сообщение «Плана на сегодня нет» больше не создаётся совсем
(команда /plan по-прежнему отвечает им на запрос владельца).

Что и когда (всё — по текущему поясу владельца, настройка tz, команды /tz и /пояс):

* morning — утреннее сообщение в время плана (send_time из запроса или plan_time, по умолчанию 07:30),
  один раз в день, в окне NOTICE_GRACE — или сразу с опоздавшим планом. Погода и задачи запрашиваются
  одновременно, с таймаутом 8 с; ошибки просто убирают соответствующую строку. Собранное сообщение
  кэшируется до mark_sent: если Redline или БД недоступны, следующий проход не дёргает модель
  и сеть повторно. Кэш сбрасывается при смене текста плана — иначе мог уйти устаревший план;
* kaizen  — «КАЙДЗЕН!! 😈»: с 22:00 до полуночи нет плана на завтра, один раз за вечер.
  На вахте (settings «vahta» = «1») это напоминание не приходит вовсе;
* tasks_ЧЧММ — список задач после обеда и в конце дня (SPEC 0.30): часы — TASK_LISTS_* по режиму
  (дом / дневная / ночная смена), один раз, в окне NOTICE_GRACE;
* sleep   — сон отдельной строкой, если в приветствии его не было (часы прислали позже). Сразу, как
  появился, в любое время того же дня (решение владельца 21.11.2026, SPEC 0.24: «пусть сон
  пересылается, как только появится»; раньше днём — только до 18:00).

Ночная смена вахты (SPEC 0.21): владелец спит 10:00–18:00, поэтому приветствие приходит в
NIGHT_PLAN_TIME (18:00) — вместо plan_time и send_time из запроса. Сон за день (10:00–18:00) часы
присылают позже (около 23:00) — досылка до конца суток покрывает и этот случай.

Погода, задачи и календарь вводятся в конструктор (как morning): тесты подменяют их заглушками.
Если сводка или сборка текста упала, уходит короткое приветствие с погодой и задачами; кайдзен
и досылка сна от этого не зависят. В Outgoing хранится версия плана (текст + updated_at): mark_sent
помечает только ту версию, которая реально была отправлена, и не теряет новую, пришедшую в паузе.
Сервис ничего не отправляет — только отвечает «что пора» и записывает «отправлено» (как напоминания).
"""
from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import aiosqlite

from redhead.gcal import Where
from redhead.gtasks import Task
from redhead.plans.greeting import PLAN_HEADER, compose_morning, tasks_digest
from redhead.plans.page import build_page
from redhead.settings_repo import DEFAULTS, Settings
from redhead.timeutil import record_now, to_iso, utcnow
from redhead.vahta.service import NIGHT_PLAN_TIME, night_shift_on
from redhead.weather import NoForecast, Weather

log = logging.getLogger(__name__)

KAIZEN_TEXT = "КАЙДЗЕН!! 😈"
NO_PLAN_TEXT = "Утреннего сообщения сегодня ещё не было"  # только ответ /plan, сам не рассылается
UPDATED_PREFIX = "🔄 Обновлённый план\n\n"
KAIZEN_AT = time(22, 0)                # с этого времени вечером ждём план на завтра
NOTICE_GRACE = timedelta(hours=2)      # окно утреннего сообщения после времени плана (как у напоминаний)
MAX_PLAN_CHARS = 12000                 # предел текста плана: 3 сообщения Redline; JSON влезает в 64 КБ
VAHTA_KEY = "vahta"                    # ключ settings из VahtaService.KEY_ON (импорт не нужен: только чтение)
MORNING_TIMEOUT_SEC = 8                # сводка из локальной БД, но всё равно не вешаем цикл на ней
WEATHER_TIMEOUT_SEC = 25               # не держим утро из-за погоды; больше бюджета for_settings (8 геокодинг + 15)
TASKS_TIMEOUT_SEC = 8                  # и из-за медленного Google Tasks
CALENDAR_TIMEOUT_SEC = 8               # и Google Календаря

# Списки задач после обеда и в конце дня (SPEC 0.30): (время, заголовок).
AFTER_LUNCH, DAY_END = "📋 После обеда", "📋 Конец дня"
TASK_LISTS_HOME = ((time(14, 0), AFTER_LUNCH), (time(21, 0), DAY_END))
TASK_LISTS_DAY = ((time(13, 0), AFTER_LUNCH), (time(20, 0), DAY_END))   # обед 12–13, автобус 20:05
TASK_LISTS_NIGHT = ((time(1, 0), AFTER_LUNCH), (time(6, 0), DAY_END))   # обед 0–1; 6:00 назвал владелец
TASKS_RETRY = timedelta(minutes=15)    # столько ждём Google, потом пишем «нет доступа»

# «7:30», «07:30», «7.30» → «07:30»
_HHMM_RE = re.compile(r"^\s*(\d{1,2})[:.](\d{2})\s*$")


def parse_hhmm(value: str) -> str:
    """Время «ЧЧ:ММ» в виде «07:30». Ошибка — ValueError с понятным текстом."""
    m = _HHMM_RE.match(value or "")
    if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
        raise ValueError("время нужно в виде ЧЧ:ММ, например 07:30")
    return f"{int(m.group(1)):02d}:{m.group(2)}"


def _to_time(hhmm: str) -> time:
    h, m = hhmm.split(":")
    return time(int(h), int(m))


@dataclass(frozen=True)
class Outgoing:
    """Что прислать: kind — plan | kaizen | morning | sleep | tasks_ЧЧММ; day — дата записи (см. mark_sent);
    text — текст; also — какие ещё отметки поставить при отправке (сводка с сном закрывает и «sleep»);
    with_plan — в этом сообщении есть план кайдзена: при отправке отметить plan.sent_at;
    plan_text/plan_updated_at — версия плана из БД, чтобы не отметить более новую запись."""
    kind: str
    day: date
    text: str
    also: tuple[str, ...] = ()
    with_plan: bool = False
    plan_text: str | None = None
    plan_updated_at: str | None = None


@dataclass(frozen=True)
class SaveResult:
    """Итог сохранения плана. status: queued — в очереди; updated — заменил уже пришедший план,
    придёт с пометкой «обновлённый»; already_sent — тот же текст уже пришёл, ничего не меняли.
    send_at — когда план придёт по текущим настройкам (локальное время владельца)."""
    status: str
    send_at: datetime


class PlanService:
    def __init__(self, db: aiosqlite.Connection, settings: Settings,
                 clock: Callable[[], datetime] = utcnow,
                 morning: Callable[[date], Awaitable[Any]] | None = None,
                 sleep_followup: Callable[[date], Awaitable[str | None]] | None = None,
                 weather: Callable[[], Awaitable[Weather | NoForecast | None]] | None = None,
                 tasks: Callable[[str], Awaitable[list[Task] | None]] | None = None,
                 calendar: Callable[[str], Awaitable[Where | None]] | None = None) -> None:
        """morning — async «сводка на утро дня» (plans/morning.py → Morning: sleep, yesterday, week);
        sleep_followup — async «строка о сне за ночь или None»;
        weather — async «погода сегодня или None»; tasks — async «задачи по поясу tz или None»;
        calendar — async «где владелец сегодня по поясу tz (Google Календарь) или None»;
        None заглушки означают «нет данных»
        (тесты плана, незаданный город, отсутствующий токен) — сообщение всё равно уходит.
        _pending — уже собранные, но ещё не отмеченные отправки: ключ (вид, дата)."""
        self.db = db
        self.settings = settings
        self.lock = settings.lock  # общая блокировка записи в БД (как у еды и напоминаний)
        self.clock = clock         # подменяется в тестах
        self.morning = morning
        self.sleep_followup = sleep_followup
        self.weather = weather
        self.tasks = tasks
        self.calendar = calendar
        self._pending: dict[tuple[str, date], Outgoing] = {}

    async def _now_local(self) -> datetime:
        return record_now(self.clock).astimezone(ZoneInfo(await self.settings.tz()))

    async def today(self) -> date:
        return (await self._now_local()).date()

    async def plan_time(self) -> str:
        """Время плана по умолчанию из /settings; мусор в настройке → 07:30."""
        try:
            return parse_hhmm(await self.settings.get("plan_time") or DEFAULTS["plan_time"])
        except ValueError:
            return DEFAULTS["plan_time"]

    async def _time_for(self, send_time: str | None) -> str:
        """Время плана и сводки: на ночной смене вахты — всегда NIGHT_PLAN_TIME (см. описание модуля),
        иначе send_time из запроса или время плана из /settings."""
        if await night_shift_on(self.settings):
            return NIGHT_PLAN_TIME
        return send_time or await self.plan_time()

    async def save(self, day: date, text: str, send_time: str | None = None,
                   force: bool = False) -> SaveResult:
        """Сохранить план на дату. Ошибки ввода — ValueError с текстом для ответа API.

        Тот же текст, уже пришедший владельцу, без force не присылается ещё раз (Big Pickle мог
        вызвать скрипт дважды). Новый текст заменяет старый; если старый уже пришёл — новый придёт
        с пометкой «обновлённый».
        """
        text = text.strip()
        if not text:
            raise ValueError("пустой текст плана")
        if len(text) > MAX_PLAN_CHARS:
            raise ValueError(f"текст плана длиннее {MAX_PLAN_CHARS} символов")
        if send_time is not None:
            send_time = parse_hhmm(send_time)
        if day < await self.today():
            raise ValueError("дата плана уже прошла")
        now = to_iso(self.clock())
        async with self.lock:
            cur = await self.db.execute("SELECT * FROM plans WHERE local_date = ?", (day.isoformat(),))
            old = await cur.fetchone()
            if old is not None and old["sent_at"] is not None and old["text"] == text and not force:
                return SaveResult("already_sent", await self._send_at(day, old["send_time"]))
            # Прошлый план уже пришёл, а этот — другой текст (или force): помечаем «обновлённый»
            is_update = int(old is not None and old["sent_at"] is not None and old["text"] != text)
            await self.db.execute(
                "INSERT INTO plans(local_date, text, send_time, is_update, sent_at, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(local_date) DO UPDATE SET text = excluded.text, "
                "send_time = excluded.send_time, is_update = excluded.is_update, sent_at = NULL, "
                "updated_at = excluded.updated_at",
                (day.isoformat(), text, send_time, is_update, now, now))
            await self.db.commit()
        return SaveResult("updated" if is_update else "queued", await self._send_at(day, send_time))

    async def _send_at(self, day: date, send_time: str | None) -> datetime:
        tz = ZoneInfo(await self.settings.tz())
        return datetime.combine(day, _to_time(await self._time_for(send_time)), tzinfo=tz)

    async def get(self, day: date) -> aiosqlite.Row | None:
        cur = await self.db.execute("SELECT * FROM plans WHERE local_date = ?", (day.isoformat(),))
        return await cur.fetchone()

    async def _notice_sent(self, kind: str, day: date) -> bool:
        cur = await self.db.execute("SELECT 1 FROM plan_notices WHERE kind = ? AND local_date = ?",
                                    (kind, day.isoformat()))
        return await cur.fetchone() is not None

    @staticmethod
    async def _optional(call: Callable[[], Awaitable[Any]] | None, timeout: float) -> Any:
        """Внешний источник (погода, задачи, сводка): ошибка или таймаут → None, утро не падает."""
        if call is None:
            return None
        try:
            return await asyncio.wait_for(call(), timeout=timeout)
        except asyncio.CancelledError:
            raise  # остановка бота — не ошибка источника
        except Exception as exc:  # noqa: BLE001 — сеть и модель не должны ломать утро
            log.warning("Утреннее сообщение: источник недоступен: %s", type(exc).__name__)
            return None

    @staticmethod
    def _plan_signature(plan: aiosqlite.Row | None) -> tuple[str | None, str | None]:
        """Версия плана: текст + updated_at. По ним mark_sent отличит новую запись от отправленной."""
        if plan is None:
            return None, None
        updated = plan["updated_at"]
        return str(plan["text"]), str(updated) if updated is not None else None

    async def _pending_item(self, key: tuple[str, date], plan: aiosqlite.Row | None,
                            build: Callable[[], Awaitable[Outgoing]]) -> Outgoing:
        """Вернуть уже собранную отправку, пока она не отмечена; сменился план — собрать заново."""
        signature = self._plan_signature(plan)
        cached = self._pending.get(key)
        if cached is not None and (cached.plan_text, cached.plan_updated_at) == signature:
            return cached
        item = await build()
        self._pending[key] = item
        return item

    async def _parts(self, today: date) -> tuple[Any, Any, list[Task] | None, Where | None]:
        """Сводка, погода, задачи и «где я» — из чего собирается утро."""
        # Погода и задачи — одновременно и с таймаутом: сеть не должна задерживать утро.
        tz_name = await self.settings.tz()
        tasks_call = (lambda: self.tasks(tz_name)) if self.tasks else None
        calendar_call = (lambda: self.calendar(tz_name)) if self.calendar else None
        m, weather, tasks, where = await asyncio.gather(
            self._optional(lambda: self.morning(today), MORNING_TIMEOUT_SEC),
            self._optional(self.weather, WEATHER_TIMEOUT_SEC),
            self._optional(tasks_call, TASKS_TIMEOUT_SEC),
            self._optional(calendar_call, CALENDAR_TIMEOUT_SEC),
        )
        # Календарь подключён, но ответа нет (токен без области, сеть) — «нет доступа»;
        # не подключён вовсе (тесты, старый запуск) — блока «где я» просто нет.
        if self.calendar is not None and where is None:
            where = Where(today, ok=False)
        return m, weather, tasks, where

    async def _compose(self, today: date, night: bool, plan_text: str | None) -> tuple[str, bool]:
        """Текст утреннего сообщения и есть ли в нём сон."""
        return self._text(await self._parts(today), night, plan_text)

    def _text(self, parts: tuple[Any, Any, list[Task] | None, Where | None], night: bool,
              plan_text: str | None) -> tuple[str, bool]:
        m, weather, tasks, where = parts
        has_sleep = bool(getattr(m, "has_sleep", False))
        if m is None:
            log.warning("Утреннее сообщение: сводка недоступна — без сна и итогов")
        try:
            text = compose_morning(m, weather, tasks, night, plan_text, where)
        except asyncio.CancelledError:
            raise  # остановка бота — не ошибка сборки
        except Exception:  # noqa: BLE001 — приветствие не должно глушить кайдзен и сон
            log.exception("Утреннее сообщение: сборка не удалась — короткое приветствие")
            text = compose_morning(None, weather, tasks, night, plan_text, where)
            has_sleep = False
        return text, has_sleep

    async def compose_now(self, food: Any = None, hexes: Any = None, trips: Any = None) -> dict[str, Any]:
        """Утро на этот момент — для экрана после пробуждения: текст и данные страницы. Ничего не отмечает отправленным."""
        today = await self.today()
        plan = await self.get(today)
        plan_text, night = self._plan_signature(plan)[0], await night_shift_on(self.settings)
        parts = await self._parts(today)
        coming = await self._optional(trips.upcoming, TASKS_TIMEOUT_SEC) if trips is not None else None
        trip = {k: coming[0][k] for k in ("kind", "from", "to", "depart_at")} if coming else None
        return {"text": self._text(parts, night, plan_text)[0],
                "page": await build_page(food, hexes, today, night=night, weather=parts[1], tasks=parts[2],
                                         where=parts[3], plan=plan_text, trip=trip)}

    async def due(self) -> list[Outgoing]:
        """Что пора прислать прямо сейчас (см. описание модуля). Ничего не отправляет."""
        local = await self._now_local()
        today, tz = local.date(), local.tzinfo
        default_time = await self._time_for(None)
        night = await night_shift_on(self.settings)
        out: list[Outgoing] = []

        # Время приветствия — время плана; опоздавший план двигает его на своё фактическое время.
        plan = await self.get(today)
        plan_text_raw, plan_updated_at = self._plan_signature(plan)
        send_at = datetime.combine(today, _to_time(default_time), tzinfo=tz)
        plan_due = False
        plan_text: str | None = None
        if plan is not None and plan["sent_at"] is None:
            plan_at = datetime.combine(today, _to_time(await self._time_for(plan["send_time"])), tzinfo=tz)
            if local >= plan_at:
                send_at = plan_at
                plan_due = True
                prefix = UPDATED_PREFIX if plan["is_update"] else ""
                plan_text = prefix + (plan_text_raw or "")

        if self.morning is None:
            # Без сводки (тесты плана) PLAN остаётся отдельным сообщением: некуда его дописать.
            if plan_text:
                async def build_plan() -> Outgoing:
                    return Outgoing("plan", today, plan_text, plan_text=plan_text_raw,
                                    plan_updated_at=plan_updated_at)
                out.append(await self._pending_item(("plan", today), plan, build_plan))
        elif not await self._notice_sent("morning", today):
            if local >= send_at and (local < send_at + NOTICE_GRACE or plan_due):
                async def build_morning() -> Outgoing:
                    text, has_sleep = await self._compose(today, night, plan_text)
                    return Outgoing("morning", today, text, ("sleep",) if has_sleep else (),
                                    with_plan=plan_due, plan_text=plan_text_raw,
                                    plan_updated_at=plan_updated_at)

                key = ("morning", today)
                try:
                    item = await self._pending_item(key, plan, build_morning)
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001 — последняя защита: кайдзен и сон уйдут в любом случае
                    log.exception("Утреннее сообщение: не собрано — короткое приветствие")
                    item = Outgoing("morning", today, compose_morning(None, None, None, night, plan_text),
                                    with_plan=plan_due, plan_text=plan_text_raw,
                                    plan_updated_at=plan_updated_at)
                    self._pending[key] = item
                out.append(item)
        elif plan_due and plan_text:
            # Приветствие уже ушло, а план пришёл позже: досылаем только его блок, без повтора сводки.
            async def build_late_plan() -> Outgoing:
                return Outgoing("morning", today, f"{PLAN_HEADER}\n{plan_text}", with_plan=True,
                                plan_text=plan_text_raw, plan_updated_at=plan_updated_at)
            out.append(await self._pending_item(("morning", today), plan, build_late_plan))
        elif self.sleep_followup is not None and not await self._notice_sent("sleep", today):
            line = await self.sleep_followup(today)
            if line:
                out.append(Outgoing("sleep", today, line))

        out.extend(await self._due_task_lists(local, night))

        # Вечер: план на завтра не пришёл — напомнить про кайдзен. На вахте владелец занят сменой:
        # settings «vahta» читаем напрямую (ключ VahtaService.KEY_ON), без вызова сервиса и циклов импорта.
        if local.time() >= KAIZEN_AT and await self.settings.get(VAHTA_KEY) != "1" \
                and await self.get(today + timedelta(days=1)) is None \
                and not await self._notice_sent("kaizen", today):
            out.append(Outgoing("kaizen", today, KAIZEN_TEXT))
        return out

    async def _due_task_lists(self, local: datetime, night: bool) -> list[Outgoing]:
        """Списки задач, которые пора прислать. Окно — NOTICE_GRACE, как у утреннего сообщения.

        Отметка — plan_notices с видом tasks_ЧЧММ и календарной датой. Время входит в вид, чтобы
        после смены «ночная → дневная» список 6:00 не глушил список 20:00 того же числа.
        """
        if self.tasks is None:
            return []
        if night:
            slots = TASK_LISTS_NIGHT
        elif await self.settings.get(VAHTA_KEY) == "1":
            slots = TASK_LISTS_DAY
        else:
            slots = TASK_LISTS_HOME
        today = local.date()
        # Оба ночных списка — после полуночи, а смена началась вчера
        shift_day = today - timedelta(days=1) if night else today
        out: list[Outgoing] = []
        for at_time, heading in slots:
            send_at = datetime.combine(today, at_time, tzinfo=local.tzinfo)
            kind = f"tasks_{at_time:%H%M}"
            if not send_at <= local < send_at + NOTICE_GRACE or await self._notice_sent(kind, today):
                continue
            item = self._pending.get((kind, today))  # собран, но не отправлен: Google заново не дёргаем
            if item is None:
                tz_name = await self.settings.tz()
                tasks = await self._optional(lambda: self.tasks(tz_name), TASKS_TIMEOUT_SEC)
                if tasks is None and local < send_at + TASKS_RETRY:
                    continue  # сбой сети: повторим на следующем проходе
                item = Outgoing(kind, today, tasks_digest(tasks, heading, shift_day))
                self._pending[(kind, today)] = item
            out.append(item)
        return out

    async def last_morning(self) -> tuple[date, str] | None:
        """Последнее отправленное утреннее сообщение за сегодня или вчера — для /plan (SPEC 0.31).

        Вчера — ради ночной смены: приветствие приходит в 18:00, а после полуночи дата уже другая.
        """
        today = await self.today()
        cur = await self.db.execute(
            "SELECT local_date, text FROM plan_notices WHERE kind = 'morning' AND text IS NOT NULL "
            "AND local_date >= ? ORDER BY local_date DESC LIMIT 1", ((today - timedelta(days=1)).isoformat(),))
        row = await cur.fetchone()
        return (date.fromisoformat(row["local_date"]), str(row["text"])) if row else None

    async def morning_time(self) -> str:
        """Во сколько сегодня придёт утреннее сообщение («ЧЧ:ММ»; ночная смена — 18:00)."""
        return await self._time_for(None)

    async def mark_sent(self, item: Outgoing) -> None:
        """Записать отправку: план — sent_at, остальное — строки plan_notices."""
        now = to_iso(self.clock())
        async with self.lock:
            if item.kind == "plan":
                await self._mark_plan_sent(item, now)
            else:
                for kind in (item.kind, *item.also):
                    await self.db.execute(
                        "INSERT OR IGNORE INTO plan_notices(kind, local_date, sent_at) VALUES (?, ?, ?)",
                        (kind, item.day.isoformat(), now))
                if item.kind == "morning":
                    # Текст — для /plan (SPEC 0.31). Опоздавший план приходит вторым сообщением
                    # с тем же видом: дописываем его к уже сохранённому приветствию.
                    await self.db.execute(
                        "UPDATE plan_notices SET text = CASE WHEN text IS NULL THEN ? "
                        "ELSE text || char(10) || char(10) || ? END WHERE kind = 'morning' AND local_date = ?",
                        (item.text, item.text, item.day.isoformat()))
                if item.with_plan:
                    await self._mark_plan_sent(item, now)
            await self.db.commit()
        # Кэш сбрасываем только после успешной записи: если БД упала, следующий проход
        # вернёт то же сообщение и повторит mark_sent, не дёргая модель и сеть.
        self._pending.pop((item.kind, item.day), None)

    async def _mark_plan_sent(self, item: Outgoing, now: str) -> None:
        """Отметить только ту версию плана, что была в отправленном тексте.

        Между due() и отправкой Big Pickle мог прислать новый план. UPDATE по одной дате
        отметил бы его как отправленный, и владелец никогда бы его не увидел.
        """
        if item.plan_text is None:
            log.warning("План за %s: нет версии в Outgoing — отправку не помечаем", item.day)
            return
        query = "UPDATE plans SET sent_at = ? WHERE local_date = ? AND sent_at IS NULL AND text = ?"
        params: list[Any] = [now, item.day.isoformat(), item.plan_text]
        if item.plan_updated_at is not None:
            query += " AND updated_at = ?"
            params.append(item.plan_updated_at)
        cur = await self.db.execute(query, params)
        if cur.rowcount == 0:
            log.warning("План за %s изменился до отправки — оставляем новую версию в очереди", item.day)
