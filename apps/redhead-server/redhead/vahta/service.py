"""Режим «Вахта» (SPEC «Изменения 0.17», 0.20; решения владельца 09.11.2026 и 13.11.2026).

На вахте у владельца строгое расписание, поэтому Мари ведёт себя иначе, чем дома:
* часовой пояс сразу переключается на МСК+2 (VAHTA_TZ), при выключении возвращается прежний;
* обычные напоминания (⏰ Напоминания) стоят на паузе — их проверяет ReminderService.paused();
* две смены — дневная и ночная (переключаются кнопкой в карточке /vahta), у каждой своё расписание:
  - после дедлайна завтрака, обеда и ужина Мари проверяет, внесена ли еда. Не внесена — пишет
    каждые 15 минут (настройка «Повтор на вахте», vahta_nag_min), пока еду не внесут или не нажмут «Не ел». С началом следующего приёма пищи
    (nag_until) старая проверка молча закрывается — чтобы не ругаться за завтрак в обед;
  - в начале приёма пищи (ночная смена: 19:00, 0:00, 6:45) — одно сообщение «внеси, что ешь», без
    повторов; закрывается, как только еда внесена (SPEC 0.34, решение владельца 01.12.2026);
  - цинк — как только внесён обед смены;
  - вода — в заданные часы, повторяется каждые 15 минут, пока владелец не ответит, не запишет
    воду другим способом или не пройдёт слот; если пил за час до напоминания — не напоминает.

Межвахта — обычный режим: всё работает как раньше, проверок еды нет.

Как устроено (как у напоминаний): фоновый цикл раз в 30 секунд вызывает `due()`; наступивший
дедлайн превращается в запись `vahta_checks` (ключ — день и вид проверки: перезапуск не задваивает),
открытые записи отдаются циклу: отправить, закрыть «внесено» или закрыть «время вышло».

Ночная смена переходит через полночь, поэтому окна считаются не «в пределах одного дня», а от
начала окна (count_from) вперёд: обед ночной смены 23:00 → дедлайн 1:00 уже следующего дня.
День проверки (local_date) — день начала её окна.
Сервис ничего не знает о Telegram — логику времени проверяют тесты с подменёнными часами.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Callable
from zoneinfo import ZoneInfo

import aiosqlite

from redhead.gcal import HOME, Where
from redhead.settings_repo import Settings
from redhead.timeutil import from_iso, to_iso, utcnow

# Пояс вахты: МСК+2 = UTC+5. Екатеринбург живёт по UTC+5 круглый год, без перехода на летнее время
# (база IANA tzdata, зона Asia/Yekaterinburg).
VAHTA_TZ = "Asia/Yekaterinburg"

# Ключи в таблице settings
KEY_ON = "vahta"                 # "1" — вахта включена
KEY_PREV_TZ = "vahta_prev_tz"    # пояс до включения вахты — вернём его при выключении
KEY_SINCE = "vahta_since"        # когда включили или сменили смену (UTC ISO): дедлайны раньше не проверяем
KEY_PHONE_TZ = "phone_tz"        # пояс телефона владельца (присылает экран RedHead)
KEY_ENDED = "vahta_ended_at"     # когда выключили (UTC ISO): напоминания за время вахты не догоняем
KEY_SHIFT = "vahta_shift"        # "day" | "night" — смена (по умолчанию дневная)

# Как часто повторять напоминание, если еда не внесена или вода не выпита (SPEC 0.17) — настройка
# vahta_nag_min в /settings (по умолчанию 15 мин, SPEC 0.26). Общий интервал для всех видов проверок:
# вода повторяется так же, как еда, — новыми сообщениями.

# Вода на вахте (решение владельца 13.11.2026): стакан 250 мл; напоминать по часам; если пил
# за последний час до напоминания — не напоминать (как «не напоминать, если недавно пили» дома, SPEC 0.10).
WATER_ML = 250
WATER_SKIP = timedelta(minutes=60)   # пил за это время до напоминания — оно не приходит
WATER_WAIT = timedelta(hours=2)      # ждём ответа до следующего слота; за это время повторяем каждые vahta_nag_min


@dataclass(frozen=True)
class Meal:
    """Проверка на вахте: приём пищи, цинк или вода.

    count_from — с какого времени запись считается этой проверкой (еда — начало окна приёма, ужин
    можно съесть на базе до автобуса — поэтому окно широкое; вода — за час до напоминания);
    deadline — к какому времени еда должна быть внесена (вода — время напоминания);
    nag_until — до какого времени напоминать (дальше — следующий приём, проверка закрывается).
    Время может переходить через полночь: deadline и nag_until — ближайшие после предыдущей точки.
    kind — meal | zinc | water | start (start — одно сообщение в начале приёма пищи, без повторов).
    """
    key: str
    name: str
    count_from: time
    deadline: time
    nag_until: time
    kind: str = "meal"


@dataclass(frozen=True)
class Shift:
    """Смена вахты: своё расписание еды, цинка и воды."""
    key: str
    name: str
    meals: tuple[Meal, ...]
    zinc: Meal
    water: tuple[Meal, ...]
    starts: tuple[Meal, ...] = ()   # «внеси, что ешь» в начале приёма пищи (см. _start)

    @property
    def checks(self) -> tuple[Meal, ...]:
        return (*self.meals, self.zinc, *self.water, *self.starts)


def _zinc(key: str, lunch: Meal) -> Meal:
    """Цинк: приходит, как только внесён обед (с начала окна обеда), до конца окна обеда."""
    return Meal(key, "Цинк", lunch.count_from, lunch.count_from, lunch.nag_until, "zinc")


def _start(meal: Meal, at: time) -> Meal:
    """Сообщение в начале приёма пищи (SPEC 0.34): приходит в at, если еда с начала окна приёма ещё
    не внесена; повторов нет — их делает обычная проверка после дедлайна. Внесли еду — закрывается
    «✅ внесено»; дошли до дедлайна приёма — молча гаснет (дальше напоминает проверка самого приёма)."""
    return Meal(f"{meal.key}_start", meal.name, meal.count_from, at, meal.deadline, "start")


def _water(prefix: str, slots: tuple[time, ...]) -> tuple[Meal, ...]:
    """Слоты воды → проверки: окно «пил ли» начинается за WATER_SKIP до слота, ждём ответа WATER_WAIT."""
    out = []
    for t in slots:
        base = datetime.combine(date(2000, 1, 2), t)
        out.append(Meal(f"{prefix}water_{t:%H%M}", "Вода", (base - WATER_SKIP).time(), t,
                        (base + WATER_WAIT).time(), "water"))
    return tuple(out)


# Дневная смена (владелец, 09.11.2026): завтрак в 8:00, обед 12:00–13:00, в 20:05 автобус на квартиру.
# Дедлайны: 8:30 / 13:00 / 21:30. Ключи без префикса — как до появления смен (старые записи в базе).
_DAY_MEALS = (
    Meal("breakfast", "Завтрак", time(5, 0), time(8, 30), time(11, 0)),
    Meal("lunch", "Обед", time(11, 0), time(13, 0), time(16, 0)),
    Meal("dinner", "Ужин", time(16, 0), time(21, 30), time(23, 30)),
)
# Цинк Хелат Эвалар, 1 таблетка в день. На упаковке — «во время еды» (карточки товара в аптеках,
# напр. detmir.ru/product/index/id/6437473); владелец выбрал обед: завтрак с молочной кашей — кальций
# и фитаты мешают усвоению цинка (09.11.2026). На ночной смене — ночной обед (13.11.2026).
# Вода днём: митинг 8:30–9:00, дальше каждые 2 часа до автобуса [решение исполнителя, часы подгоним].
DAY = Shift("day", "☀️ Дневная", _DAY_MEALS, _zinc("zinc", _DAY_MEALS[1]),
            _water("", (time(9, 0), time(11, 0), time(13, 0), time(15, 0), time(17, 0), time(19, 0))))

# Ночная смена (владелец, 13.11.2026): автобус в 18:40, в 19:00 приезд и завтрак, митинг 19:45,
# смена 19:00–7:00, обед 0:00–1:00, сон 10:00–18:00 (в это время Мари молчит).
# Дедлайны: завтрак — до митинга 19:45, обед — 1:00, ужин после смены — до сна, 9:30
# [ужин и его часы — решение исполнителя, подгоним по ходу].
_NIGHT_MEALS = (
    Meal("n_breakfast", "Завтрак", time(17, 0), time(19, 45), time(23, 0)),
    Meal("n_lunch", "Обед", time(23, 0), time(1, 0), time(4, 0)),
    Meal("n_dinner", "Ужин", time(4, 0), time(9, 30), time(10, 0)),
)
# Вода ночью: после митинга (19:45) и каждые 2 часа до конца смены [решение исполнителя].
# Начало еды ночью (владелец, 01.12.2026): завтрак 19:00, обед 0:00, ужин 6:45 — сразу «внеси, что ешь»,
# не дожидаясь дедлайна. Раньше обед вносился после напоминания в 1:00, и цинк приходил только тогда.
NIGHT = Shift("night", "🌙 Ночная", _NIGHT_MEALS, _zinc("n_zinc", _NIGHT_MEALS[1]),
              _water("n_", (time(20, 0), time(22, 0), time(0, 0), time(2, 0), time(4, 0), time(6, 0))),
              (_start(_NIGHT_MEALS[0], time(19, 0)), _start(_NIGHT_MEALS[1], time(0, 0)),
               _start(_NIGHT_MEALS[2], time(6, 45))))

SHIFTS = {DAY.key: DAY, NIGHT.key: NIGHT}

# Ночная смена: утренняя сводка и план приходят, когда владелец просыпается (сон 10:00–18:00,
# решение владельца 13.11.2026), а не утром, когда он ложится спать.
NIGHT_PLAN_TIME = "18:00"


async def night_shift_on(settings: Settings) -> bool:
    """Включена вахта и выбрана ночная смена. Для других модулей (план, сводка), которым не нужен
    весь VahtaService: читает те же ключи settings."""
    return await settings.get(KEY_ON) == "1" and await settings.get(KEY_SHIFT) == NIGHT.key
CLOSED_STATUSES = ("eaten", "skipped", "expired", "taken")  # taken — цинк принят / вода выпита
# Все виды проверок обеих смен (по ключу из vahta_checks.meal)
CHECKS_BY_KEY = {m.key: m for s in SHIFTS.values() for m in s.checks}
MEALS_BY_KEY = {m.key: m for s in SHIFTS.values() for m in s.meals}


def _next_at(start: datetime, t: time) -> datetime:
    """Ближайший момент со временем t не раньше start (переход через полночь — на следующий день)."""
    dt = datetime.combine(start.date(), t, tzinfo=start.tzinfo)
    return dt if dt >= start else dt + timedelta(days=1)


def window(meal: Meal, day: date, tz: ZoneInfo) -> tuple[datetime, datetime, datetime]:
    """Начало окна, дедлайн и конец напоминаний для проверки дня day (день начала окна)."""
    start = datetime.combine(day, meal.count_from, tzinfo=tz)
    deadline = _next_at(start, meal.deadline)
    return start, deadline, _next_at(deadline, meal.nag_until)


@dataclass(frozen=True)
class Check:
    id: int
    local_date: str
    meal: str
    status: str
    sends: int
    next_at: datetime | None
    message_id: int | None


@dataclass(frozen=True)
class Outgoing:
    """Что циклу сделать с проверкой: send — прислать напоминание (и убрать кнопки у прошлого),
    eaten — еда внесена (вода записана), закрыть; expire — время вышло, закрыть молча."""
    action: str
    check: Check
    meal: Meal


@dataclass(frozen=True)
class Stats:
    """Итоги вахты за период (по закрытым проверкам, SPEC 0.21).

    Еда: on_time — внесено к сроку (проверка закрылась без единого напоминания), late — внесено
    после напоминаний, skipped — «Не ел», missed — так и не внесено. Цинк: принят из всех дней,
    когда приходило напоминание. Вода: drank — «✅ Выпил» по напоминанию, self — записал сам
    (до напоминания или вместо ответа), missed — пропустил или не ответил.
    """
    on_time: int = 0
    late: int = 0
    skipped: int = 0
    missed: int = 0
    zinc_taken: int = 0
    zinc_total: int = 0
    water_drank: int = 0
    water_self: int = 0
    water_missed: int = 0


def _check(r: aiosqlite.Row) -> Check:
    return Check(r["id"], r["local_date"], r["meal"], r["status"], r["sends"],
                 from_iso(r["next_at"]) if r["next_at"] else None, r["message_id"])


class VahtaService:
    def __init__(self, db: aiosqlite.Connection, settings: Settings,
                 clock: Callable[[], datetime] = utcnow) -> None:
        self.db = db
        self.settings = settings
        self.lock = settings.lock  # общая блокировка записи в БД
        self.clock = clock

    # ------------------------------------------------------------------ вкл / выкл, смена
    async def is_on(self) -> bool:
        return await self.settings.get(KEY_ON) == "1"

    async def prev_tz(self) -> str | None:
        return await self.settings.get(KEY_PREV_TZ)

    async def set_phone_tz(self, name: str) -> str:
        """Телефон сообщил свой пояс. Дома переходим на него (вахта живёт по VAHTA_TZ, вернёмся после неё).
        Возвращает действующий пояс. Напоминания, чьё время при сдвиге оказалось в прошлом, не догоняем."""
        await self.settings.set(KEY_PHONE_TZ, name)
        current, now = await self.settings.tz(), self.clock()
        if await self.is_on() or now.astimezone(ZoneInfo(name)).utcoffset() == now.astimezone(ZoneInfo(current)).utcoffset():
            return current
        await self.settings.set(KEY_ENDED, to_iso(now))
        await self.settings.set("tz", name)
        return name

    async def home_by_calendar(self, where: Where | None) -> bool:
        """В календаре уже «ДОМ», а вахту забыли выключить — выключаем. Включили её сами уже дома
        (после начала «ДОМ») — не трогаем."""
        if where is None or not where.ok or where.current is None or where.current.title.strip().upper() != HOME:
            return False
        since = await self.settings.get(KEY_SINCE)
        if since and from_iso(since).astimezone(ZoneInfo(await self.settings.tz())).date() >= where.current.first:
            return False
        return await self.disable() is not None

    async def shift(self) -> Shift:
        return SHIFTS.get(await self.settings.get(KEY_SHIFT) or DAY.key, DAY)

    async def enable(self) -> bool:
        """Включить вахту: запомнить пояс, переключиться на VAHTA_TZ. False — уже была включена."""
        if await self.is_on():
            return False
        await self.settings.set(KEY_PREV_TZ, await self.settings.tz())
        await self.settings.set(KEY_SINCE, to_iso(self.clock()))
        await self.settings.set("tz", VAHTA_TZ)
        await self.settings.set(KEY_ON, "1")
        return True

    async def disable(self) -> list[Check] | None:
        """Выключить вахту: вернуть прежний пояс, закрыть открытые проверки.
        Возвращает закрытые проверки (у их сообщений бот убирает кнопки); None — вахта и так выключена."""
        if not await self.is_on():
            return None
        await self.settings.set(KEY_ON, "0")
        await self.settings.set(KEY_ENDED, to_iso(self.clock()))
        await self.settings.set("tz", await self.settings.get(KEY_PHONE_TZ) or await self.prev_tz()
                                or self.settings.default_tz)
        return await self._close_open()

    async def set_shift(self, key: str) -> list[Check] | None:
        """Сменить смену. Открытые проверки прошлой смены закрываются молча (их возвращаем — бот уберёт
        кнопки), уже прошедшие дедлайны новой смены не проверяем (как при включении вахты).
        None — эта смена уже выбрана."""
        if key not in SHIFTS:
            raise ValueError("неизвестная смена")
        if (await self.shift()).key == key:
            return None
        await self.settings.set(KEY_SHIFT, key)
        if not await self.is_on():
            return []
        await self.settings.set(KEY_SINCE, to_iso(self.clock()))
        return await self._close_open()

    async def _close_open(self) -> list[Check]:
        closed = []
        for c in await self._open():
            done = await self.close(c.id, "expired")
            if done is not None:
                closed.append(done)
        return closed

    # ------------------------------------------------------------------ проверки
    async def get(self, check_id: int) -> Check | None:
        cur = await self.db.execute("SELECT * FROM vahta_checks WHERE id = ?", (check_id,))
        r = await cur.fetchone()
        return _check(r) if r else None

    async def _open(self) -> list[Check]:
        cur = await self.db.execute("SELECT * FROM vahta_checks WHERE status = 'open' ORDER BY id")
        return [_check(r) for r in await cur.fetchall()]

    async def _done(self, meal: Meal, start: datetime) -> bool:
        """Выполнено ли с начала окна start.
        Вода — есть запись воды (удалённые не считаются). Еда и цинк — внесена любая порция; черновик
        тоже считается (владелец еду внёс, подтвердится сама); отменённые и удалённые — нет.
        Сравнение «дата время» строкой: local_date — YYYY-MM-DD, local_time — HH:MM, порядок совпадает."""
        if meal.kind == "water":
            cur = await self.db.execute(
                "SELECT 1 FROM water_entries WHERE status = 'ok' AND created_at >= ? LIMIT 1", (to_iso(start),))
        else:
            cur = await self.db.execute(
                "SELECT 1 FROM food_meals WHERE local_date || ' ' || local_time >= ? "
                "AND status NOT IN ('cancelled', 'deleted') LIMIT 1", (start.strftime("%Y-%m-%d %H:%M"),))
        return await cur.fetchone() is not None

    async def _insert(self, day: date, meal: Meal, now: datetime) -> None:
        await self.db.execute(
            "INSERT OR IGNORE INTO vahta_checks(local_date, meal, status, next_at, created_at) "
            "VALUES (?, ?, 'open', ?, ?)", (day.isoformat(), meal.key, to_iso(now), to_iso(now)))

    async def due(self) -> list[Outgoing]:
        """Что пора сделать прямо сейчас. Ничего не отправляет. Вахта выключена — ничего."""
        if not await self.is_on():
            return []
        now = self.clock()
        tz = ZoneInfo(await self.settings.tz())
        shift = await self.shift()
        today = now.astimezone(tz).date()
        since_raw = await self.settings.get(KEY_SINCE)
        since = from_iso(since_raw) if since_raw else now
        # 1. Наступившие дедлайны → проверки. Вчерашний день — для окон через полночь (ночная смена).
        #    Дедлайн раньше включения вахты или смены не проверяем (включил в 10:00 — за завтрак
        #    не ругаемся), после nag_until — уже поздно.
        async with self.lock:
            for day in (today - timedelta(days=1), today):
                for meal in (*shift.meals, *shift.water, *shift.starts):
                    _, deadline, until = window(meal, day, tz)
                    if deadline <= now < until and deadline >= since:
                        await self._insert(day, meal, now)
                # Цинк: за обед внесена еда, окно обеда ещё не кончилось → напоминание (раз в день)
                start, _, until = window(shift.zinc, day, tz)
                if start <= now < until and await self._done(shift.zinc, start):
                    await self._insert(day, shift.zinc, now)
            await self.db.commit()
        # 2. Открытые проверки: еда внесена (вода записана) → закрыть; время вышло → закрыть; пора → напомнить
        out = []
        for c in await self._open():
            meal = CHECKS_BY_KEY.get(c.meal)
            if meal is None or meal not in shift.checks:  # убрали из расписания или другая смена — закрываем
                out.append(Outgoing("expire", c, meal or Meal(c.meal, c.meal, time(0), time(0), time(0))))
                continue
            start, _, until = window(meal, date.fromisoformat(c.local_date), tz)
            # Цинк сам не закрывается: ждём «✅ Принял» или «Пропустить»
            if meal.kind != "zinc" and await self._done(meal, start):
                out.append(Outgoing("eaten", c, meal))
            elif now >= until:
                out.append(Outgoing("expire", c, meal))
            elif meal.kind == "start" and c.sends > 0:
                continue  # начало еды — одно сообщение, без повторов: ждём еду или дедлайн приёма
            elif c.next_at is not None and c.next_at <= now:
                out.append(Outgoing("send", c, meal))
        return out

    async def stats(self, first: date, last: date) -> Stats:
        """Итоги вахты за дни first…last (день проверки — день начала её окна). Открытые не считаются."""
        cur = await self.db.execute(
            "SELECT meal, status, sends FROM vahta_checks WHERE local_date BETWEEN ? AND ? AND status != 'open'",
            (first.isoformat(), last.isoformat()))
        n: dict[str, int] = {}

        def add(key: str) -> None:
            n[key] = n.get(key, 0) + 1

        for meal_key, status, sends in await cur.fetchall():
            meal = CHECKS_BY_KEY.get(meal_key)
            if meal is None or meal.kind == "start":  # начало еды — не проверка, в итоги не идёт
                continue
            if meal.kind == "zinc":
                add("zinc_total")
                if status == "taken":
                    add("zinc_taken")
            elif meal.kind == "water":
                add({"taken": "water_drank", "eaten": "water_self"}.get(status, "water_missed"))
            elif status == "eaten":
                add("on_time" if sends == 0 else "late")
            else:
                add("skipped" if status == "skipped" else "missed")
        return Stats(**n)

    async def mark_sent(self, check_id: int, message_id: int | None) -> Check | None:
        """Сообщение отправлено: следующее — через vahta_nag_min минут. Общее правило и для воды: она
        повторяется новыми сообщениями, пока владелец не ответит, не запишет воду другим способом
        или не пройдёт nag_until (тогда проверка молча закроется в due()).
        Новый интервал из /settings действует со следующего повтора: уже назначенный не переносим."""
        nxt = to_iso(self.clock() + timedelta(minutes=await self.settings.vahta_nag_min()))
        async with self.lock:
            # Статус проверяем в самом UPDATE: владелец мог нажать «Не ел», пока сообщение уходило
            cur = await self.db.execute(
                "UPDATE vahta_checks SET sends = sends + 1, next_at = ?, message_id = COALESCE(?, message_id) "
                "WHERE id = ? AND status = 'open'", (nxt, message_id, check_id))
            await self.db.commit()
            if not cur.rowcount:
                return None
        return await self.get(check_id)

    async def open_zinc(self) -> Check | None:
        """Открытая проверка цинка текущей смены (пришло «выпей цинк», ответа ещё нет) или None."""
        shift = await self.shift()
        for c in await self._open():
            if c.meal == shift.zinc.key:
                return c
        return None

    async def open_due(self) -> list[Check]:
        """Открытые проверки цинка/воды, по которым уже ушло напоминание (sends >= 1).
        Для всплывающего окна на главном экране: цинк первым, потом вода, затем по id."""
        out = []
        for c in await self._open():
            meal = CHECKS_BY_KEY.get(c.meal)
            if meal is None or meal.kind not in ("zinc", "water") or c.sends < 1:
                continue
            out.append(c)
        out.sort(key=lambda c: (0 if CHECKS_BY_KEY[c.meal].kind == "zinc" else 1, c.id))
        return out

    async def close_meal(self, day: date, key: str, status: str) -> Check | None:
        """Закрыть открытую проверку приёма key за день day (окно «пора внести еду» в RedHead:
        «Не ел» там = «🙅 Не ел» здесь). None — такой открытой проверки нет."""
        cur = await self.db.execute(
            "SELECT id FROM vahta_checks WHERE local_date = ? AND meal = ? AND status = 'open'",
            (day.isoformat(), key))
        row = await cur.fetchone()
        return await self.close(row["id"], status) if row is not None else None

    async def close(self, check_id: int, status: str) -> Check | None:
        """Закрыть проверку: eaten | skipped | expired | taken. None — уже закрыта или не найдена."""
        if status not in CLOSED_STATUSES:
            raise ValueError("неизвестный статус проверки")
        async with self.lock:
            cur = await self.db.execute(
                "UPDATE vahta_checks SET status = ?, next_at = NULL, closed_at = ? WHERE id = ? AND status = 'open'",
                (status, to_iso(self.clock()), check_id))
            await self.db.commit()
            if not cur.rowcount:
                return None
        return await self.get(check_id)
