"""Напоминания: настройки, расписание и срабатывания (SPEC 7.4).

Как это работает. Фоновый цикл раз в 30 секунд вызывает `due()`:
1. для каждого включённого напоминания смотрит слоты (время) вчера и сегодня по ТЕКУЩЕМУ поясу
   владельца — поэтому смена пояса (/tz) сдвигает ближайшие срабатывания сама, без пересчёта;
2. наступивший слот, для которого ещё нет записи, превращается в срабатывание (`reminder_events`).
   Ключ записи — (напоминание, день, время): перезапуск бота не теряет и не задваивает;
3. срабатывания, у которых подошло `next_at`, отдаются циклу: отправить (первый раз, повтор,
   после «отложить») или закрыть как `missed` (пришло следующее такое же, наступила ночь).
Повторы идут без предела, пока владелец не ответит или не внесёт еду/воду (его решение 31.12.2026).
Цикл отправляет сообщение и сообщает об этом `mark_sent()`; ответы кнопками — `answer()`.

Сервис ничего не знает о Telegram: так логику времени легко проверять тестами с подменёнными часами.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, replace
from datetime import date, datetime, time, timedelta
from typing import Callable
from zoneinfo import ZoneInfo

import aiosqlite

from redhead.settings_repo import Settings
from redhead.timeutil import from_iso, to_iso, utcnow
from redhead.vahta.service import KEY_ENDED as VAHTA_ENDED, KEY_ON as VAHTA_ON

# Типы напоминаний: значок и текст по умолчанию (в мастере его можно сменить)
KINDS: dict[str, tuple[str, str]] = {
    "food": ("🍽", "Время поесть"),
    "water": ("💧", "Выпей воды"),
    "workout": ("🏋", "Время тренировки"),
    "custom": ("🔔", ""),
}

# Повторы: проигнорировал — через 30 минут снова (SPEC 0.9). Предел в 3 раза владелец отменил 31.12.2026:
# повторяем до ответа. repeat_max осталось в базе как признак: 0 — без повторов, больше нуля — до ответа.
DEFAULT_REPEAT_EVERY_MIN = 30
DEFAULT_REPEAT_MAX = 3
DEFAULT_SNOOZE_MIN = 15
DEFAULT_WATER_ML = 250
# Вода: не напоминать, если за столько минут до времени напоминания уже пили (SPEC 0.10)
DEFAULT_SKIP_IF_WATER_MIN = 60
SKIP_IF_WATER_CHOICES = (0, 30, 60, 90, 120)  # 0 — правило выключено

# Окно опоздания: сервер был выключен, и время напоминания прошло больше 2 часов назад —
# не отправляем, а пишем missed (иначе после включения пришла бы пачка старых напоминаний).
# Идея — REMINDER_GRACE_MINUTES из v1 (app/notifications.py).
GRACE = timedelta(hours=2)

# Ночью не повторяем (31.12.2026): в 23:00 неотвеченное закрывается, утром всё начинается заново.
# Первое сообщение в самим владельцем заданное время («напомни 23:30 …») приходит и ночью.
NIGHT_FROM, NIGHT_TO = time(23, 0), time(5, 0)


def is_night(local: datetime) -> bool:
    return local.time() >= NIGHT_FROM or local.time() < NIGHT_TO


# Пределы ввода (данные приходят от пользователя и с кнопок, которые можно подделать)
MAX_TIMES = 10
MAX_REMINDERS = 50  # иначе список не влезет в одно сообщение Telegram (4096 символов)
MAX_TEXT = 200
REPEAT_EVERY_RANGE = (5, 240)
REPEAT_MAX_RANGE = (0, 10)
SNOOZE_RANGE = (5, 240)
WATER_RANGE = (50, 2000)

OPEN = ("pending", "snoozed")
# not_needed — вода: недавно пили, напоминание не отправлялось (SPEC 0.10)
CLOSED = ("done", "skipped", "missed", "not_needed")

ALL_DAYS = "1234567"
WEEKDAYS = "12345"
WEEKEND = "67"

_TIME_RE = re.compile(r"^(\d{1,2})[:.](\d{2})$")


def parse_times(text: str) -> list[str]:
    """«9:00, 13.30 18:00» → ["09:00", "13:30", "18:00"]: без повторов, по возрастанию.

    Ошибка — ValueError с понятным текстом (уходит владельцу).
    """
    parts = [p for p in re.split(r"[\s,;]+", text.strip()) if p]
    if not parts:
        raise ValueError("не нашла время — пример: 9:00 или 9:00, 13:30")
    out = set()
    for p in parts:
        m = _TIME_RE.match(p)
        if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
            raise ValueError(f"«{p[:10]}» — не время; пример: 9:00")
        out.add(f"{int(m.group(1)):02d}:{m.group(2)}")
    if len(out) > MAX_TIMES:
        raise ValueError(f"не больше {MAX_TIMES} времён в одном напоминании")
    return sorted(out)


def normalize_days(days: str) -> str:
    """Оставить только цифры 1–7, без повторов, по порядку. Пусто — ValueError."""
    out = "".join(sorted({d for d in days if d in ALL_DAYS}))
    if not out:
        raise ValueError("нужно выбрать хотя бы один день")
    return out


@dataclass(frozen=True)
class Reminder:
    id: int
    kind: str
    text: str
    times: tuple[str, ...]
    days: str
    enabled: bool
    repeat_every_min: int
    repeat_max: int
    snooze_min: int
    water_ml: int | None
    active_from: datetime
    skip_if_water_min: int = DEFAULT_SKIP_IF_WATER_MIN

    @property
    def icon(self) -> str:
        return KINDS.get(self.kind, KINDS["custom"])[0]

    @property
    def repeats(self) -> bool:
        """Повторять ли до ответа."""
        return self.repeat_every_min > 0 and self.repeat_max > 0


@dataclass(frozen=True)
class Event:
    id: int
    reminder_id: int
    local_date: str
    slot: str
    status: str
    sends: int
    next_at: datetime | None
    message_id: int | None
    snoozes: int = 0  # сколько раз откладывали (для статистики)


@dataclass(frozen=True)
class Outgoing:
    """Что циклу сделать со срабатыванием: send — отправить сообщение (и убрать кнопки у
    предыдущего), expire — закрыть как «без ответа» (убрать кнопки, ничего не присылать)."""
    action: str
    event: Event
    reminder: Reminder


def _reminder(r: aiosqlite.Row) -> Reminder:
    return Reminder(r["id"], r["kind"], r["text"], tuple(t for t in r["times"].split(",") if t), r["days"],
                    bool(r["enabled"]), r["repeat_every_min"], r["repeat_max"], r["snooze_min"], r["water_ml"],
                    from_iso(r["active_from"]), r["skip_if_water_min"])


def _event(r: aiosqlite.Row) -> Event:
    return Event(r["id"], r["reminder_id"], r["local_date"], r["slot"], r["status"], r["sends"],
                 from_iso(r["next_at"]) if r["next_at"] else None, r["message_id"], r["snoozes"])


def _clamp(value: int, bounds: tuple[int, int], name: str) -> int:
    low, high = bounds
    if not low <= value <= high:
        raise ValueError(f"{name}: от {low} до {high}")
    return value


class ReminderService:
    def __init__(self, db: aiosqlite.Connection, settings: Settings,
                 clock: Callable[[], datetime] = utcnow) -> None:
        self.db = db
        self.settings = settings
        self.lock = settings.lock  # общая блокировка записи в БД (как у еды и входящих)
        self.clock = clock

    async def _tz(self) -> ZoneInfo:
        return ZoneInfo(await self.settings.tz())

    async def today(self) -> date:
        return self.clock().astimezone(await self._tz()).date()

    # ------------------------------------------------------------------ настройки напоминаний
    async def list(self) -> list[Reminder]:
        cur = await self.db.execute("SELECT * FROM reminders WHERE deleted_at IS NULL ORDER BY times, id")
        return [_reminder(r) for r in await cur.fetchall()]

    async def get(self, reminder_id: int) -> Reminder | None:
        cur = await self.db.execute("SELECT * FROM reminders WHERE id = ? AND deleted_at IS NULL", (reminder_id,))
        r = await cur.fetchone()
        return _reminder(r) if r else None

    async def create(self, kind: str, text: str, times: list[str], days: str,
                     repeat_every_min: int = DEFAULT_REPEAT_EVERY_MIN, repeat_max: int = DEFAULT_REPEAT_MAX,
                     snooze_min: int = DEFAULT_SNOOZE_MIN, water_ml: int | None = None,
                     skip_if_water_min: int = DEFAULT_SKIP_IF_WATER_MIN) -> Reminder:
        if kind not in KINDS:
            raise ValueError("неизвестный тип напоминания")
        if len(await self.list()) >= MAX_REMINDERS:
            raise ValueError(f"не больше {MAX_REMINDERS} напоминаний — удалите ненужные")
        text = " ".join(text.split())[:MAX_TEXT] or KINDS[kind][1]
        if not text:
            raise ValueError("нужен текст напоминания")
        times = parse_times(",".join(times))
        days = normalize_days(days)
        if repeat_every_min:
            _clamp(repeat_every_min, REPEAT_EVERY_RANGE, "интервал повтора, мин")
        _clamp(repeat_max, REPEAT_MAX_RANGE, "число повторов")
        _clamp(snooze_min, SNOOZE_RANGE, "отложить на, мин")
        if skip_if_water_min not in SKIP_IF_WATER_CHOICES:
            raise ValueError("окно «недавно пили»: 0, 30, 60, 90 или 120 минут")
        if kind == "water":
            water_ml = _clamp(water_ml or DEFAULT_WATER_ML, WATER_RANGE, "объём воды, мл")
        else:
            water_ml = None
        now = to_iso(self.clock())
        async with self.lock:
            cur = await self.db.execute(
                "INSERT INTO reminders(kind, text, times, days, repeat_every_min, repeat_max, snooze_min, water_ml, "
                "skip_if_water_min, active_from, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (kind, text, ",".join(times), days, repeat_every_min, repeat_max, snooze_min, water_ml,
                 skip_if_water_min, now, now, now))
            await self.db.commit()
            new_id = cur.lastrowid
        return await self.get(new_id)

    async def update(self, reminder_id: int, **fields) -> Reminder | None:
        """Изменить поля: text, times (list), days, enabled, repeat_every_min, repeat_max, snooze_min, water_ml.

        Смена времени, дней или включение сдвигает active_from на «сейчас»: прошедшие сегодня слоты
        не отправляются задним числом.
        """
        rem = await self.get(reminder_id)
        if rem is None:
            return None
        sets: dict[str, object] = {}
        if "text" in fields:
            text = " ".join(str(fields["text"]).split())[:MAX_TEXT]
            if not text:
                raise ValueError("нужен текст напоминания")
            sets["text"] = text
        if "times" in fields:
            sets["times"] = ",".join(parse_times(",".join(fields["times"])))
        if "days" in fields:
            sets["days"] = normalize_days(str(fields["days"]))
        if "enabled" in fields:
            sets["enabled"] = 1 if fields["enabled"] else 0
        if "repeat_every_min" in fields:
            every = int(fields["repeat_every_min"])
            sets["repeat_every_min"] = _clamp(every, REPEAT_EVERY_RANGE, "интервал повтора, мин") if every else 0
        if "repeat_max" in fields:
            sets["repeat_max"] = _clamp(int(fields["repeat_max"]), REPEAT_MAX_RANGE, "число повторов")
        if "snooze_min" in fields:
            sets["snooze_min"] = _clamp(int(fields["snooze_min"]), SNOOZE_RANGE, "отложить на, мин")
        if "skip_if_water_min" in fields:
            value = int(fields["skip_if_water_min"])
            if value not in SKIP_IF_WATER_CHOICES:
                raise ValueError("окно «недавно пили»: 0, 30, 60, 90 или 120 минут")
            sets["skip_if_water_min"] = value
        if "water_ml" in fields and rem.kind == "water":
            sets["water_ml"] = _clamp(int(fields["water_ml"]), WATER_RANGE, "объём воды, мл")
        if not sets:
            return rem
        now = to_iso(self.clock())
        if {"times", "days"} & sets.keys() or (sets.get("enabled") == 1 and not rem.enabled):
            sets["active_from"] = now
        sets["updated_at"] = now
        async with self.lock:
            cols = ", ".join(f"{k} = ?" for k in sets)
            await self.db.execute(f"UPDATE reminders SET {cols} WHERE id = ?", (*sets.values(), reminder_id))
            await self.db.commit()
        return await self.get(reminder_id)

    async def delete(self, reminder_id: int) -> Reminder | None:
        rem = await self.get(reminder_id)
        if rem is None:
            return None
        async with self.lock:
            await self.db.execute("UPDATE reminders SET deleted_at = ? WHERE id = ?", (to_iso(self.clock()), reminder_id))
            await self.db.commit()
        return rem

    # ------------------------------------------------------------------ срабатывания
    async def _reminder_any(self, reminder_id: int) -> Reminder | None:
        """Напоминание, даже удалённое (для истории и закрытия старых срабатываний)."""
        cur = await self.db.execute("SELECT * FROM reminders WHERE id = ?", (reminder_id,))
        r = await cur.fetchone()
        return _reminder(r) if r else None

    async def get_event(self, event_id: int) -> Event | None:
        cur = await self.db.execute("SELECT * FROM reminder_events WHERE id = ?", (event_id,))
        r = await cur.fetchone()
        return _event(r) if r else None

    async def _create_events(self, now: datetime, tz: ZoneInfo) -> None:
        """Наступившие слоты вчера и сегодня → записи срабатываний (по одной на слот)."""
        today = now.astimezone(tz).date()
        created = to_iso(now)
        # После вахты слоты, пришедшиеся на вахту, не догоняем (как active_from при включении напоминания)
        ended_raw = await self.settings.get(VAHTA_ENDED)
        vahta_ended = from_iso(ended_raw) if ended_raw else None
        for rem in await self.list():
            if not rem.enabled:
                continue
            active_from = max(rem.active_from, vahta_ended) if vahta_ended else rem.active_from
            for day in (today - timedelta(days=1), today):
                if str(day.isoweekday()) not in rem.days:
                    continue
                for slot in rem.times:
                    hh, mm = map(int, slot.split(":"))
                    # Локальное время слота → UTC (zoneinfo сам учитывает переход на летнее время)
                    due = datetime.combine(day, time(hh, mm), tzinfo=tz)
                    if due > now or due < active_from:
                        continue
                    cur = await self.db.execute(
                        "SELECT 1 FROM reminder_events WHERE reminder_id = ? AND local_date = ? AND slot = ?",
                        (rem.id, day.isoformat(), slot))
                    if await cur.fetchone():
                        continue  # уже есть — решение о нём принято раньше
                    if now - due > GRACE:
                        status = "missed"
                    elif await self._drank_recently(rem, due, now):
                        status = "not_needed"
                    else:
                        status = "pending"
                    await self.db.execute(
                        "INSERT OR IGNORE INTO reminder_events(reminder_id, local_date, slot, status, next_at, "
                        "created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (rem.id, day.isoformat(), slot, status, created if status == "pending" else None,
                         created, created if status == "not_needed" else None))
        await self.db.commit()

    async def _drank_recently(self, rem: Reminder, due: datetime, now: datetime) -> bool:
        """Вода: была ли запись воды за skip_if_water_min минут до времени напоминания (или после него,
        но до этой проверки — бот проверяет раз в 30 с). Удалённые записи не считаются."""
        if rem.kind != "water" or not rem.skip_if_water_min:
            return False
        since = due - timedelta(minutes=rem.skip_if_water_min)
        cur = await self.db.execute(
            "SELECT 1 FROM water_entries WHERE status = 'ok' AND created_at >= ? AND created_at <= ? LIMIT 1",
            (to_iso(since), to_iso(now)))
        return await cur.fetchone() is not None

    async def water_logged(self) -> list[tuple[Event, Reminder]]:
        """Воду записали другим способом («💧 Вода», «выпил 300»): ждущие напоминания о воде
        закрываются как выполненные (SPEC 0.10). Вода при этом второй раз не добавляется.
        Возвращает закрытые срабатывания — у их сообщений бот убирает кнопки."""
        cur = await self.db.execute(
            "SELECT e.id FROM reminder_events e JOIN reminders r ON r.id = e.reminder_id "
            "WHERE r.kind = 'water' AND e.status IN ('pending', 'snoozed')")
        out = []
        for (event_id,) in await cur.fetchall():
            ev = await self._close(event_id, "done")
            if ev is not None:
                rem = await self._reminder_any(ev.reminder_id)
                if rem is not None:
                    out.append((ev, rem))
        return out

    async def paused(self) -> bool:
        """Обычные напоминания на паузе: включена вахта (SPEC 0.17)."""
        return await self.settings.get(VAHTA_ON) == "1"

    async def due(self) -> list[Outgoing]:
        """Что пора сделать прямо сейчас (см. описание модуля). Ничего не отправляет."""
        now = self.clock()
        tz = await self._tz()
        if await self.paused():
            # Вахта (SPEC 0.17): новые срабатывания не создаём, а ждущие ответа закрываем «без ответа»
            # (у их сообщений цикл уберёт кнопки) — после вахты старые повторы не всплывут
            cur = await self.db.execute(
                "SELECT * FROM reminder_events WHERE status IN ('pending', 'snoozed') ORDER BY id")
            out = []
            for r in await cur.fetchall():
                rem = await self._reminder_any(r["reminder_id"])
                if rem is not None:
                    out.append(Outgoing("expire", _event(r), rem))
            return out
        async with self.lock:
            await self._create_events(now, tz)
        cur = await self.db.execute(
            "SELECT * FROM reminder_events WHERE status IN ('pending', 'snoozed') AND next_at IS NOT NULL "
            "AND next_at <= ? ORDER BY next_at, id", (to_iso(now),))
        out = []
        night = is_night(now.astimezone(tz))
        for r in await cur.fetchall():
            ev = _event(r)
            rem = await self._reminder_any(ev.reminder_id)
            if rem is None:
                continue
            if await self._recorded_since(rem, ev):
                await self._close(ev.id, "done")
                continue
            # Слот всё ещё в расписании: время сменили с 9:00 на 9:15 — старое 9:00 больше не повторяем
            active = rem.enabled and ev.slot in rem.times and await self.get(rem.id) is not None
            # Окно опоздания и при отправке: Telegram или бот были недоступны дольше 2 часов —
            # старое напоминание не присылаем, а закрываем «без ответа»
            fresh = now - ev.next_at <= GRACE
            first = ev.status == "snoozed" or ev.sends == 0  # этого момента владелец просил сам
            again = rem.repeats and not night
            if active and fresh and (first or again) and not await self._superseded(rem, ev):
                out.append(Outgoing("send", ev, rem))
            else:
                # Пришло следующее такое же, наступила ночь или день кончился, напоминание выключили/удалили или сменили время
                out.append(Outgoing("expire", ev, rem))
        return out

    async def _recorded_since(self, rem: Reminder, ev: Event) -> bool:
        """Еду или воду внесли после срабатывания (в том числе из очереди без интернета) — напоминать не о чем."""
        source = {"food": ("food_meals", "status NOT IN ('cancelled', 'deleted')"),
                  "water": ("water_entries", "status = 'ok'")}.get(rem.kind)
        if source is None:
            return False
        cur = await self.db.execute(
            f"SELECT 1 FROM {source[0]} WHERE {source[1]} AND created_at >= "
            "(SELECT created_at FROM reminder_events WHERE id = ?) LIMIT 1", (ev.id,))
        return await cur.fetchone() is not None

    async def _superseded(self, rem: Reminder, ev: Event) -> bool:
        """Есть более новое ждущее напоминание о том же (о воде и еде — из любого списка, своё — из того же).
        Повторяем только его: без предела повторов к вечеру копилось бы по десятку напоминаний о воде сразу."""
        cur = await self.db.execute(
            "SELECT 1 FROM reminder_events e JOIN reminders r ON r.id = e.reminder_id "
            "WHERE e.status IN ('pending', 'snoozed') AND r.enabled = 1 AND r.deleted_at IS NULL "
            "AND (r.id = ? OR (r.kind = ? AND r.kind IN ('water', 'food'))) "
            "AND (e.local_date || e.slot > ? OR (e.local_date || e.slot = ? AND e.id > ?)) LIMIT 1",
            (rem.id, rem.kind, ev.local_date + ev.slot, ev.local_date + ev.slot, ev.id))
        return await cur.fetchone() is not None

    async def mark_sent(self, event_id: int, message_id: int | None) -> Event | None:
        """Сообщение отправлено: считаем его и назначаем следующее действие.

        Повторы включены — следующее действие через интервал.
        Повторов нет — ждём ответа до конца дня срабатывания, потом missed.
        """
        ev = await self.get_event(event_id)
        if ev is None or ev.status not in OPEN:
            return None
        rem = await self._reminder_any(ev.reminder_id)
        now = self.clock()
        if rem is not None and rem.repeats:
            nxt = now + timedelta(minutes=rem.repeat_every_min)
        else:
            tz = await self._tz()
            nxt = datetime.combine(date.fromisoformat(ev.local_date) + timedelta(days=1), time(0, 0), tzinfo=tz)
            nxt = max(nxt, now + timedelta(minutes=1))
        async with self.lock:
            # Статус проверяем в самом UPDATE: владелец мог ответить, пока сообщение отправлялось, —
            # закрытое срабатывание не открываем заново
            cur = await self.db.execute(
                "UPDATE reminder_events SET status = 'pending', sends = sends + 1, next_at = ?, "
                "message_id = COALESCE(?, message_id) WHERE id = ? AND status IN ('pending', 'snoozed')",
                (to_iso(nxt), message_id, event_id))
            await self.db.commit()
            if not cur.rowcount:
                return None
        return await self.get_event(event_id)

    async def expire(self, event_id: int) -> Event | None:
        """Закрыть без ответа: «пропущено автоматически» (missed)."""
        return await self._close(event_id, "missed")

    async def _close(self, event_id: int, status: str) -> Event | None:
        async with self.lock:
            cur = await self.db.execute(
                "UPDATE reminder_events SET status = ?, next_at = NULL, answered_at = ? "
                "WHERE id = ? AND status IN ('pending', 'snoozed')", (status, to_iso(self.clock()), event_id))
            await self.db.commit()
            if not cur.rowcount:
                return None
        return await self.get_event(event_id)

    async def answer(self, event_id: int, action: str) -> tuple[Event, Reminder] | None:
        """Ответ кнопкой: done | skip | snooze. None — срабатывание уже закрыто (повторное нажатие,
        старое сообщение) или не найдено.

        «Отложить» прячет напоминание: через snooze_min придёт новое сообщение, и если на
        него не ответить, повторы пойдут как у обычного срабатывания.
        """
        ev = await self.get_event(event_id)
        if ev is None:
            return None
        rem = await self._reminder_any(ev.reminder_id)
        if rem is None:
            return None
        if action == "done":
            closed = await self._close(event_id, "done")
        elif action == "skip":
            closed = await self._close(event_id, "skipped")
        elif action == "snooze":
            nxt = self.clock() + timedelta(minutes=rem.snooze_min)
            async with self.lock:
                cur = await self.db.execute(
                    "UPDATE reminder_events SET status = 'snoozed', sends = 0, snoozes = snoozes + 1, next_at = ? "
                    "WHERE id = ? AND status IN ('pending', 'snoozed')", (to_iso(nxt), event_id))
                await self.db.commit()
                ok = cur.rowcount
            closed = replace(ev, status="snoozed", sends=0, next_at=nxt, snoozes=ev.snoozes + 1) if ok else None
        else:
            return None
        return (closed, rem) if closed is not None else None

    async def day_events(self, day: date) -> list[tuple[Event, Reminder]]:
        """Срабатывания за день (для /today): по времени."""
        cur = await self.db.execute("SELECT * FROM reminder_events WHERE local_date = ? ORDER BY slot, id",
                                    (day.isoformat(),))
        out = []
        for r in await cur.fetchall():
            rem = await self._reminder_any(r["reminder_id"])
            if rem is not None:
                out.append((_event(r), rem))
        return out
