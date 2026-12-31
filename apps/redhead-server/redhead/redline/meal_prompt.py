"""Окно «пора внести еду» на экране RedHead (решение владельца 09.12.2026).

Когда наступает время приёма пищи, а еда с начала окна приёма ещё не внесена, экран RedHead
показывает окно поверх интерфейса: «Обед · что ел?» с кнопками «Внести», «Позже» (через 15 минут)
и «Не ел». Этот модуль решает, какой приём «висит» сейчас, и хранит ответы владельца.

Расписание:
* вахта — те же приёмы и окна, что у проверок вахты (mari/vahta/service.py: count_from …
  nag_until), окно показывается с «начала еды» смены (PROMPT_AT_VAHTA);
* дома (и в сессию) — HOME_MEALS: завтрак 8:00, обед 13:00, ужин 19:00 [решение исполнителя,
  владелец согласовал план 09.12.2026; часы подгоним].

«Внесено» — как у вахты: с начала окна приёма есть любая порция (черновик тоже), отменённые и
удалённые не считаются. Ответы «Позже» и «Не ел» — в settings (ключ KEY_STATE, JSON), отдельной
таблицы не нужно: записей максимум несколько в день, старые чистятся.

Push, когда приложение закрыто: дома — при появлении приёма, после «Позже» и дальше каждые PUSH_EVERY,
пока еду не внесли, не нажали «Не ел» или приём не кончился; ночью не повторяем (31.12.2026). На вахте push не шлём: там уже напоминает цикл вахты.
"""
from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

from redhead.food.service import FoodService
from redhead.mute import is_muted
from redhead.reminders.service import is_night
from redhead.settings_repo import Settings
from redhead.timeutil import from_iso, to_iso
from redhead.vahta.service import DAY, NIGHT, VahtaService

if TYPE_CHECKING:
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

KEY_STATE = "meal_prompt_state"   # {"<день>:<ключ>": {"status": "skipped"} | {"snooze_until": iso, "pushed": n}}
SNOOZE = timedelta(minutes=15)    # «Позже» — через 15 минут (владелец, 09.12.2026)
PUSH_EVERY = timedelta(minutes=30)  # повтор push без ответа — как у напоминаний о воде
KEEP_DAYS = 3                     # сколько дней хранить ответы в KEY_STATE
LOOP_SEC = 60                     # как часто цикл push проверяет, не пора ли


@dataclass(frozen=True)
class Slot:
    """Приём пищи для окна: start — начало окна (с него еда считается внесённой за этот приём),
    at — когда показать окно, until — когда приём кончился (дальше — следующий, окно пропадает).
    Время может переходить через полночь: at и until — ближайшие после предыдущей точки."""
    key: str
    name: str
    start: time
    at: time
    until: time


# Дома: окна как у названий порций в FoodService.meal_name_for (до 11 — завтрак, 11–16 — обед,
# 16–21 — ужин), ужин тянем до 23:30, чтобы поздний ужин тоже спросили.
HOME_MEALS = (
    Slot("h_breakfast", "Завтрак", time(5, 0), time(8, 0), time(11, 0)),
    Slot("h_lunch", "Обед", time(11, 0), time(13, 0), time(16, 0)),
    Slot("h_dinner", "Ужин", time(16, 0), time(19, 0), time(23, 30)),
)

# Вахта: когда показать окно — «начало еды» смены. Ночная — как сообщения «внеси, что ешь»
# (19:00, 0:00, 6:45); дневная — завтрак 8:00, обед 12:00 (обед 12–13), ужин 20:30 (до дедлайна 21:30).
PROMPT_AT_VAHTA = {
    "breakfast": time(8, 0), "lunch": time(12, 0), "dinner": time(20, 30),
    "n_breakfast": time(19, 0), "n_lunch": time(0, 0), "n_dinner": time(6, 45),
}


def vahta_slots(shift_key: str) -> tuple[Slot, ...]:
    """Приёмы смены вахты в виде Slot: окна — как у проверок вахты, показ — PROMPT_AT_VAHTA."""
    shift = NIGHT if shift_key == NIGHT.key else DAY
    return tuple(Slot(m.key, m.name, m.count_from, PROMPT_AT_VAHTA.get(m.key, m.deadline), m.nag_until)
                 for m in shift.meals)


def _next_at(start: datetime, t: time) -> datetime:
    """Ближайший момент со временем t не раньше start (переход через полночь — на следующий день)."""
    dt = datetime.combine(start.date(), t, tzinfo=start.tzinfo)
    return dt if dt >= start else dt + timedelta(days=1)


def slot_window(slot: Slot, day: date, tz: ZoneInfo) -> tuple[datetime, datetime, datetime]:
    """Начало окна, момент показа и конец приёма для дня day (день начала окна)."""
    start = datetime.combine(day, slot.start, tzinfo=tz)
    at = _next_at(start, slot.at)
    return start, at, _next_at(at, slot.until)


@dataclass(frozen=True)
class Due:
    """Приём, который сейчас «висит»: окно показывается на экране."""
    day: date
    slot: Slot
    start: datetime
    at: datetime

    @property
    def state_key(self) -> str:
        return f"{self.day.isoformat()}:{self.slot.key}"

    def to_json(self) -> dict[str, Any]:
        return {"key": self.slot.key, "day": self.day.isoformat(), "name": self.slot.name,
                "at": to_iso(self.at)}


class MealPrompt:
    """Какой приём пищи ждёт записи и что ответил владелец («Позже», «Не ел»)."""

    def __init__(self, food: FoodService, settings: Settings, vahta: VahtaService | None) -> None:
        self.food = food
        self.settings = settings
        self.vahta = vahta

    # ------------------------------------------------------------------ состояние ответов
    async def _state(self) -> dict[str, dict[str, Any]]:
        raw = await self.settings.get(KEY_STATE)
        try:
            data = json.loads(raw) if raw else {}
        except ValueError:
            data = {}
        return data if isinstance(data, dict) else {}

    async def _save(self, state: dict[str, dict[str, Any]], today: date) -> None:
        """Сохранить, выбросив записи старше KEEP_DAYS (ключ начинается с даты YYYY-MM-DD)."""
        edge = (today - timedelta(days=KEEP_DAYS)).isoformat()
        fresh = {k: v for k, v in state.items() if k[:10] >= edge}
        await self.settings.set(KEY_STATE, json.dumps(fresh, ensure_ascii=False))

    # ------------------------------------------------------------------ расписание
    async def slots(self) -> tuple[Slot, ...]:
        """Приёмы текущего режима: вахта — по смене, иначе — домашние."""
        if self.vahta is not None and await self.vahta.is_on():
            return vahta_slots((await self.vahta.shift()).key)
        return HOME_MEALS

    async def _eaten_since(self, start: datetime) -> bool:
        """Внесена ли любая порция с начала окна (как VahtaService._done для еды)."""
        cur = await self.food.db.execute(
            "SELECT 1 FROM food_meals WHERE local_date || ' ' || local_time >= ? "
            "AND status NOT IN ('cancelled', 'deleted') LIMIT 1", (start.strftime("%Y-%m-%d %H:%M"),))
        return await cur.fetchone() is not None

    async def pending(self) -> Due | None:
        """Приём, окно которого пора показать, не учитывая «Позже» и «Не ел»: время пришло,
        приём не кончился, еда с начала окна не внесена. Вчерашний день — для окон через полночь."""
        now = self.food.clock()
        tz = ZoneInfo(await self.settings.tz())
        today = now.astimezone(tz).date()
        found: Due | None = None
        for day in (today - timedelta(days=1), today):
            for slot in await self.slots():
                start, at, until = slot_window(slot, day, tz)
                if at <= now < until and not await self._eaten_since(start):
                    found = Due(day, slot, start, at)  # позже начавшийся приём важнее
        return found

    async def current(self) -> Due | None:
        """Приём для окна на экране: pending без «Не ел» и без действующего «Позже»."""
        due = await self.pending()
        if due is None:
            return None
        st = (await self._state()).get(due.state_key, {})
        if st.get("status") == "skipped":
            return None
        until = st.get("snooze_until")
        if until and from_iso(until) > self.food.clock():
            return None
        return due

    # ------------------------------------------------------------------ ответы владельца
    async def _find(self, key: str, day: str) -> Due | None:
        """Ответ относится к приёму, который сейчас висит: иначе (уже внёс / приём кончился) — None."""
        due = await self.pending()
        if due is None or due.slot.key != key or due.day.isoformat() != day:
            return None
        return due

    async def snooze(self, key: str, day: str) -> datetime | None:
        """«Позже»: спрятать окно на SNOOZE. Возвращает, когда покажем снова; None — приём уже не висит."""
        due = await self._find(key, day)
        if due is None:
            return None
        until = self.food.clock() + SNOOZE
        state = await self._state()
        entry = state.setdefault(due.state_key, {})
        entry["snooze_until"] = to_iso(until)
        await self._save(state, due.day)
        return until

    async def skip(self, key: str, day: str) -> bool:
        """«Не ел»: окно до следующего приёма не показываем. На вахте закрываем и проверку вахты
        за этот приём (как кнопка «🙅 Не ел» в Telegram) — чтобы она не напоминала дальше."""
        due = await self._find(key, day)
        if due is None:
            return False
        state = await self._state()
        state.setdefault(due.state_key, {})["status"] = "skipped"
        await self._save(state, due.day)
        if self.vahta is not None and await self.vahta.is_on():
            try:
                await self.vahta.close_meal(due.day, due.slot.key, "skipped")
            except Exception:  # noqa: BLE001 — окно уже скрыто, проверка вахты вторична
                log.exception("Окно еды: не удалось закрыть проверку вахты")
        return True

    # ------------------------------------------------------------------ push (дома)
    async def push_due(self) -> Due | None:
        """Нужен ли push прямо сейчас: дома, окно на экране висит, а push за этот показ не было
        или с последнего прошло PUSH_EVERY. Показ — первое появление и каждое после «Позже». Отмечает push как отправленный."""
        if self.vahta is not None and await self.vahta.is_on():
            return None  # на вахте напоминает свой цикл
        # Мут: push окна еды не отправляем и не отмечаем.
        if await is_muted(self.settings):
            return None
        due = await self.current()
        if due is None:
            return None
        state = await self._state()
        entry = state.setdefault(due.state_key, {})
        mark = entry.get("snooze_until") or "first"
        now = self.food.clock()
        if entry.get("pushed_for") == mark:
            last = entry.get("pushed_at")
            if last and now - from_iso(last) < PUSH_EVERY:
                return None
            if is_night(now.astimezone(ZoneInfo(await self.settings.tz()))):
                return None
        entry["pushed_for"] = mark
        entry["pushed_at"] = to_iso(now)
        await self._save(state, due.day)
        return due


def push_text(due: Due) -> str:
    return f"🍽 {due.slot.name} — что ел? Внеси, пока помнишь."


async def meal_prompt_loop(prompt: MealPrompt, outbox: "Outbox") -> None:
    """Раз в минуту: дома и приём висит — push в Redline (канал как у напоминаний)."""
    while True:
        try:
            _, to_redline = await outbox.targets()
            if to_redline:
                due = await prompt.push_due()
                if due is not None:
                    # section="meal" — на Android липкое напоминание до ответа (как вода)
                    await outbox.redline("food", push_text(due), "meal")
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — цикл не должен умирать из-за одной ошибки
            log.exception("Окно еды: ошибка цикла push")
        await asyncio.sleep(LOOP_SEC)
