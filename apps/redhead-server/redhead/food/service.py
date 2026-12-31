"""Сервис еды и воды (SPEC 7.2, 7.3, 7.5): всё, что меняет данные Мари в SQLite.

Каждое изменение:
* делается под общей блокировкой БД (settings.lock — та же, что у Inbox и API);
* помечает дату «грязной» — блок «# Мари» в ежедневной заметке перерисуется (SPEC 7.7);
* у позиций еды увеличивает sync_version (номер правки; раньше по нему шла выгрузка в Google Таблицу).

Статусы позиции (SPEC 8): draft → confirmed | auto_confirmed; cancelled — отменённый черновик;
deleted — мягкое удаление подтверждённой записи. В итоги дня входят только confirmed и
auto_confirmed; черновик показывается отдельно («ждёт подтверждения»).
"""
from __future__ import annotations

import logging
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import aiosqlite

from redhead.daily.dirty import mark_dirty
from redhead.food.base import Food, FoodBase
from redhead.food.calc import ZERO, Norms, Nutrients
from redhead.food.estimate import SIZES, FoodEstimator, Per100, Position, build_position, scaled, with_grams, with_range, with_size
from redhead.food.parse import ParsedItem, is_order_list
from redhead.food.textnorm import norm
from redhead.llm.client import LLMUnavailable
from redhead.settings_repo import Settings
from redhead.timeutil import from_iso, record_now, to_iso, utcnow

log = logging.getLogger(__name__)

EATEN = ("confirmed", "auto_confirmed")       # входят в итоги
VISIBLE = ("draft", "confirmed", "auto_confirmed")  # видны в /today и в блоке заметки
MAX_GRAMS = 5000  # больше 5 кг за позицию — почти наверняка опечатка


async def _night_shift(settings: Settings) -> bool:
    """Включена ночная вахта (импорт внутри — vahta зависит от food)."""
    try:
        from redhead.vahta.service import night_shift_on
        return await night_shift_on(settings)
    except Exception:  # noqa: BLE001 — название порции не должно ломать запись
        log.exception("Не прочитать режим вахты")
        return False


def meal_name_for(hhmm: str, night: bool = False) -> str:
    """Приём пищи по местному времени (решение владельца 01.11.2026, вопрос 4 плана этапа 2):
    до 11:00 — завтрак, 11–16 — обед, 16–21 — ужин, остальное — перекус.

    night — ночная вахта: окна как у проверок ночной смены (vahta/service.py, _NIGHT_MEALS):
    17–23 — завтрак, 23–4 — обед, 4–10 — ужин, 10–17 — перекус. Иначе еда в 0:14 на смене
    называлась «Завтрак», а утренняя — ещё одним «Завтраком» (баг из бота, 10.12.2026)."""
    hour = int(hhmm[:2])
    if night:
        if 17 <= hour < 23:
            return "Завтрак"
        if hour >= 23 or hour < 4:
            return "Обед"
        if 4 <= hour < 10:
            return "Ужин"
        return "Перекус"
    if hour < 11:  # как решил владелец: всё до 11:00, включая ночь
        return "Завтрак"
    if 11 <= hour < 16:
        return "Обед"
    if 16 <= hour < 21:
        return "Ужин"
    return "Перекус"


@dataclass(frozen=True)
class Entry:
    id: int
    meal_id: int
    position: int
    pos: Position
    status: str
    local_date: str
    local_time: str


@dataclass(frozen=True)
class Meal:
    id: int
    chat_id: int
    status: str
    card_message_id: int | None
    local_date: str
    local_time: str
    meal_name: str
    auto_confirm_at: datetime | None
    entries: list[Entry]

    @property
    def total(self) -> Nutrients:
        """Сумма посчитанных позиций порции (без удалённых)."""
        out = ZERO
        for e in self.entries:
            if e.pos.nutrients is not None:
                out = out + e.pos.nutrients
        return out


@dataclass(frozen=True)
class WaterEntry:
    id: int
    ml: int
    local_date: str
    local_time: str


@dataclass(frozen=True)
class DaySummary:
    day: date
    eaten: Nutrients          # подтверждено (вошло в итоги)
    drafts: Nutrients         # ждёт подтверждения
    water_ml: int
    water_goal_ml: int
    norms: Norms | None       # None — профиль не заполнен


def _entry_from_row(r: aiosqlite.Row) -> Entry:
    per100 = Per100(r["kcal100"], r["p100"], r["f100"], r["c100"]) if r["kcal100"] is not None else None
    nutrients = Nutrients(r["kcal"], r["p"], r["f"], r["c"]) if r["kcal"] is not None else None
    pos = Position(r["product"], r["amount"], r["unit"], r["grams"], r["qty_text"], per100, r["piece_g"],
                   r["serving_g"], r["source"], r["food_id"], nutrients, r["source_url"],
                   r["low_g"], r["high_g"], r["note"])
    return Entry(r["id"], r["meal_id"], r["position"], pos, r["status"], r["local_date"], r["local_time"])


class FoodService:
    def __init__(self, db: aiosqlite.Connection, settings: Settings, base: FoodBase,
                 estimator: FoodEstimator, clock: Callable[[], datetime] = utcnow) -> None:
        self.db = db
        self.settings = settings
        self.base = base
        self.estimator = estimator
        self.lock = settings.lock
        self.clock = clock

    # ------------------------------------------------------------------ время
    def now(self) -> datetime:
        """Часы записи: время оффлайн-записи из контекста запроса, иначе реальное время."""
        return record_now(self.clock)

    async def local_now(self) -> tuple[str, str]:
        """(дата YYYY-MM-DD, время ЧЧ:ММ) по текущему поясу владельца."""
        local = self.now().astimezone(ZoneInfo(await self.settings.tz()))
        return local.date().isoformat(), local.strftime("%H:%M")

    async def today(self) -> date:
        return date.fromisoformat((await self.local_now())[0])

    async def _touched(self, *days: str) -> None:
        """Пометить даты для ежедневной заметки. Вызывается под блокировкой; mark_dirty коммитит."""
        for d in sorted(set(days)):
            await mark_dirty(self.db, date.fromisoformat(d))

    # ------------------------------------------------------------------ чтение
    async def get_meal(self, meal_id: int) -> Meal | None:
        cur = await self.db.execute("SELECT * FROM food_meals WHERE id = ?", (meal_id,))
        m = await cur.fetchone()
        if m is None:
            return None
        cur = await self.db.execute(
            "SELECT * FROM food_entries WHERE meal_id = ? AND status != 'deleted' ORDER BY position", (meal_id,))
        entries = [_entry_from_row(r) for r in await cur.fetchall()]
        auto = from_iso(m["auto_confirm_at"]) if m["auto_confirm_at"] else None
        return Meal(m["id"], m["chat_id"], m["status"], m["card_message_id"], m["local_date"], m["local_time"],
                    m["meal_name"], auto, entries)

    async def get_entry(self, entry_id: int) -> Entry | None:
        cur = await self.db.execute("SELECT * FROM food_entries WHERE id = ?", (entry_id,))
        r = await cur.fetchone()
        return _entry_from_row(r) if r else None

    async def day_entries(self, day: date) -> list[Entry]:
        """Видимые позиции дня по времени (черновики тоже — со своим статусом)."""
        cur = await self.db.execute(
            f"SELECT * FROM food_entries WHERE local_date = ? AND status IN ({','.join('?' * len(VISIBLE))}) "
            "ORDER BY local_time, meal_id, position", (day.isoformat(), *VISIBLE))
        return [_entry_from_row(r) for r in await cur.fetchall()]

    async def day_water(self, day: date) -> list[WaterEntry]:
        cur = await self.db.execute(
            "SELECT id, ml, local_date, local_time FROM water_entries WHERE local_date = ? AND status = 'ok' "
            "ORDER BY local_time, id", (day.isoformat(),))
        return [WaterEntry(r[0], r[1], r[2], r[3]) for r in await cur.fetchall()]

    async def summary(self, day: date) -> DaySummary:
        eaten, drafts = ZERO, ZERO
        for e in await self.day_entries(day):
            if e.pos.nutrients is None:
                continue
            if e.status in EATEN:
                eaten = eaten + e.pos.nutrients
            else:
                drafts = drafts + e.pos.nutrients
        water = sum(w.ml for w in await self.day_water(day))
        return DaySummary(day, eaten, drafts, water, await self.settings.water_goal_ml(),
                          await self.settings.norms())

    async def week(self, end: date, days: int = 7) -> list[DaySummary]:
        """Итоги за `days` дней по `end` включительно, от старых к новым (для /week)."""
        return [await self.summary(end - timedelta(days=i)) for i in range(days - 1, -1, -1)]

    # ------------------------------------------------------------------ создание
    async def create_meal(self, chat_id: int, text: str, after_meal: bool,
                          require_food: bool = False) -> Meal | None:
        """Порция из текста. До еды — черновик с автоподтверждением; после еды («съел») —
        сразу подтверждена (SPEC 7.3 п. 7: «тот же поток без ожидания»).
        None — в тексте не нашлось продуктов.

        require_food — текст пришёл без кнопки «🍽 Еда», только со словом-сигналом. Тогда
        «хочу в отпуск» не должно стать едой: нужна хотя бы одна позиция, найденная в базе или
        оценённая моделью. Иначе None — и сообщение уходит в Obsidian, как обычная заметка."""
        # Модель может думать десятки секунд — оцениваем ДО блокировки БД
        positions = await self.estimator.estimate(text)
        if not positions:
            return None
        if require_food and not any(p.source in ("base", "web", "ref", "llm") for p in positions):
            return None
        meal = await self._store_meal(chat_id, positions, after_meal)
        if not is_order_list(text):  # вес упаковки из заказа — не порция владельца
            await self._learn(p for p in positions if p.amount and p.grams == p.amount or p.qty_text.startswith("≈"))
        return meal

    async def _learn(self, positions: Iterable[Position]) -> None:
        """Запомнить названный владельцем вес как его обычную порцию этого продукта."""
        rows = [(norm(p.product), p.grams, to_iso(self.now())) for p in positions
                if p.grams and p.per100 is not None and norm(p.product)
                and (p.serving_g or p.qty_text.startswith("≈"))]  # штучное («яйцо») считаем штуками
        if not rows:
            return
        async with self.lock:
            await self.db.executemany("INSERT OR REPLACE INTO food_portions(name_norm, grams, updated_at) "
                                      "VALUES (?, ?, ?)", rows)
            await self.db.commit()

    async def create_meal_from_items(self, chat_id: int, items: list[ParsedItem],
                                     after_meal: bool) -> Meal | None:
        """Порция из готового списка продуктов — со скриншота заказа или по фото тарелки
        (решение владельца 03.11.2026). None — список пуст."""
        if not items:
            return None
        positions = await self.estimator.estimate_items(items)
        return await self._store_meal(chat_id, positions, after_meal)

    async def _store_meal(self, chat_id: int, positions: list[Position], after_meal: bool) -> Meal | None:
        day, hhmm = await self.local_now()
        now = self.now()
        status = "confirmed" if after_meal else "draft"
        auto = None if after_meal else to_iso(self.clock() + timedelta(minutes=await self.settings.auto_confirm_min()))
        night = await _night_shift(self.settings)
        async with self.lock:
            cur = await self.db.execute(
                "INSERT INTO food_meals(chat_id, status, created_at, local_date, local_time, meal_name, auto_confirm_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (chat_id, status, to_iso(now), day, hhmm, meal_name_for(hhmm, night), auto))
            meal_id = cur.lastrowid
            for i, pos in enumerate(positions):
                await self._insert_entry(meal_id, i, pos, status, day, hhmm)
            await self._touched(day)
        log.info("Порция %s: позиций %s, статус %s", meal_id, len(positions), status)
        return await self.get_meal(meal_id)

    async def _insert_entry(self, meal_id: int, position: int, pos: Position, status: str, day: str,
                            hhmm: str) -> None:
        n = pos.nutrients
        p100 = pos.per100
        now = to_iso(self.now())
        await self.db.execute(
            "INSERT INTO food_entries(meal_id, position, product, amount, unit, qty_text, grams, kcal100, p100, f100, "
            "c100, piece_g, serving_g, kcal, p, f, c, source, food_id, status, local_date, local_time, created_at, "
            "updated_at, source_url, low_g, high_g, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
            "?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (meal_id, position, pos.product, pos.amount, pos.unit, pos.qty_text, pos.grams,
             p100.kcal if p100 else None, p100.p if p100 else None, p100.f if p100 else None,
             p100.c if p100 else None, pos.piece_g, pos.serving_g,
             n.kcal if n else None, n.p if n else None, n.f if n else None, n.c if n else None,
             pos.source, pos.food_id, status, day, hhmm, now, now, pos.source_url, pos.low_g, pos.high_g, pos.note))

    async def _update_entry(self, entry_id: int, pos: Position) -> None:
        n = pos.nutrients
        p100 = pos.per100
        await self.db.execute(
            "UPDATE food_entries SET product = ?, amount = ?, unit = ?, qty_text = ?, grams = ?, kcal100 = ?, p100 = ?, f100 = ?, "
            "c100 = ?, piece_g = ?, serving_g = ?, kcal = ?, p = ?, f = ?, c = ?, source = ?, updated_at = ?, "
            "source_url = ?, low_g = ?, high_g = ?, note = ?, sync_version = sync_version + 1 WHERE id = ?",
            (pos.product, pos.amount, pos.unit, pos.qty_text, pos.grams, p100.kcal if p100 else None, p100.p if p100 else None,
             p100.f if p100 else None, p100.c if p100 else None, pos.piece_g, pos.serving_g,
             n.kcal if n else None, n.p if n else None, n.f if n else None, n.c if n else None,
             pos.source, to_iso(self.now()), pos.source_url, pos.low_g, pos.high_g, pos.note, entry_id))

    async def set_card(self, meal_id: int, message_id: int) -> None:
        """Запомнить сообщение бота с карточкой порции: его обновит автоподтверждение."""
        async with self.lock:
            await self.db.execute("UPDATE food_meals SET card_message_id = ? WHERE id = ?", (message_id, meal_id))
            await self.db.commit()

    async def norms_changed(self) -> None:
        """Профиль или цель по воде изменились — сводка «Цель/Остаток» сегодняшнего блока устарела."""
        async with self.lock:
            await self._touched((await self.local_now())[0])

    # ------------------------------------------------------------------ статусы
    async def _set_meal_status(self, meal_id: int, new: str, allowed: tuple[str, ...]) -> Meal | None:
        """Сменить статус порции и её (не удалённых) позиций. None — порция не в нужном статусе
        (например, кнопку «Добавить» нажали второй раз или после автоподтверждения)."""
        async with self.lock:
            cur = await self.db.execute(
                f"UPDATE food_meals SET status = ?, auto_confirm_at = NULL WHERE id = ? "
                f"AND status IN ({','.join('?' * len(allowed))})", (new, meal_id, *allowed))
            if not cur.rowcount:
                await self.db.commit()
                return None
            await self.db.execute(
                "UPDATE food_entries SET status = ?, updated_at = ?, sync_version = sync_version + 1 "
                "WHERE meal_id = ? AND status != 'deleted'", (new, to_iso(self.now()), meal_id))
            cur = await self.db.execute("SELECT local_date FROM food_meals WHERE id = ?", (meal_id,))
            await self._touched((await cur.fetchone())[0])
        return await self.get_meal(meal_id)

    async def confirm(self, meal_id: int) -> Meal | None:
        return await self._set_meal_status(meal_id, "confirmed", ("draft",))

    async def cancel(self, meal_id: int) -> Meal | None:
        return await self._set_meal_status(meal_id, "cancelled", ("draft",))

    async def delete_meal(self, meal_id: int) -> Meal | None:
        """Мягкое удаление подтверждённой порции целиком (кнопка «🗑 Удалить» на карточке «съел»)."""
        return await self._set_meal_status(meal_id, "deleted", EATEN)

    async def auto_confirm_due(self) -> list[Meal]:
        """Подтвердить черновики, у которых вышло время (SPEC 7.3 п. 5). Возвращает подтверждённые.

        Время хранится в БД, поэтому перезапуск бота таймер не теряет: после запуска просроченные
        черновики подтвердятся при первой же проверке."""
        cur = await self.db.execute(
            "SELECT id FROM food_meals WHERE status = 'draft' AND auto_confirm_at IS NOT NULL AND auto_confirm_at <= ?",
            (to_iso(self.now()),))
        out = []
        for (meal_id,) in await cur.fetchall():
            meal = await self._set_meal_status(meal_id, "auto_confirmed", ("draft",))
            if meal is not None:
                out.append(meal)
        return out

    # ------------------------------------------------------------------ правка порции
    async def _edit_entries(self, meal_id: int, change: Callable[[Position], Position],
                            entry_id: int | None = None) -> Meal | None:
        meal = await self.get_meal(meal_id)
        if meal is None or meal.status not in VISIBLE:
            return None
        async with self.lock:
            for e in meal.entries:
                if entry_id is None or e.id == entry_id:
                    await self._update_entry(e.id, change(e.pos))
            await self._touched(meal.local_date)
        return await self.get_meal(meal_id)

    async def scale(self, meal_id: int, factor: float) -> Meal | None:
        """Множитель всей порции: ×0,5, ×1,5 и т. п. ValueError — множитель странный или позиция
        вышла бы больше MAX_GRAMS (нажали «×2» много раз подряд)."""
        if not 0.05 <= factor <= 10:
            raise ValueError("множитель вне пределов")
        meal = await self.get_meal(meal_id)
        if meal is not None and any((e.pos.grams or 0) * factor > MAX_GRAMS for e in meal.entries):
            raise ValueError(f"позиция стала бы больше {MAX_GRAMS} г")
        return await self._edit_entries(meal_id, lambda p: scaled(p, factor))

    async def set_size(self, meal_id: int, size: str) -> Meal | None:
        """Кнопки «меньше / обычная / больше» для позиций, вес которых не был назван.
        «Обычная» запоминает эту порцию: дальше продукт без веса считается ею без вилки."""
        if size not in SIZES:
            raise ValueError("неизвестный размер порции")
        meal = await self._edit_entries(meal_id, lambda p: with_size(p, size))
        if meal is not None and size == "n":
            await self._learn(e.pos for e in meal.entries if e.pos.low_g is not None)
        return meal

    async def set_grams(self, entry_id: int, grams: float) -> Meal | None:
        if not 0 < grams <= MAX_GRAMS:
            raise ValueError(f"граммы должны быть от 1 до {MAX_GRAMS}")
        entry = await self.get_entry(entry_id)
        if entry is None or entry.status not in VISIBLE:
            return None
        await self._learn([with_grams(entry.pos, grams)])
        return await self._edit_entries(entry.meal_id, lambda p: with_grams(p, grams), entry_id)

    async def remove_entry(self, entry_id: int) -> Meal | None:
        """Убрать позицию. Черновик — позиция стирается совсем (её ещё нигде нет); подтверждённая —
        мягкое удаление (SPEC 7.3: «удаление — мягкое»). Последняя позиция → вся порция удалена/отменена.
        Возвращает порцию после правки."""
        entry = await self.get_entry(entry_id)
        if entry is None or entry.status not in VISIBLE:
            return None
        async with self.lock:
            if entry.status == "draft":
                await self.db.execute("DELETE FROM food_entries WHERE id = ?", (entry_id,))
            else:
                await self.db.execute(
                    "UPDATE food_entries SET status = 'deleted', updated_at = ?, sync_version = sync_version + 1 "
                    "WHERE id = ?", (to_iso(self.now()), entry_id))
            cur = await self.db.execute(
                "SELECT count(*) FROM food_entries WHERE meal_id = ? AND status != 'deleted'", (entry.meal_id,))
            if (await cur.fetchone())[0] == 0:
                final = "cancelled" if entry.status == "draft" else "deleted"
                await self.db.execute("UPDATE food_meals SET status = ?, auto_confirm_at = NULL WHERE id = ?",
                                      (final, entry.meal_id))
            await self._touched(entry.local_date)
        return await self.get_meal(entry.meal_id)

    async def remember(self, entry_id: int) -> Food | None:
        """«Запомнить продукт»: сохранить в базу цифры модели или найденные в интернете (SPEC 7.3).

        Web-позиция сохраняется под полным названием владельца (с брендом): следующий раз
        продукт найдётся мгновенно уже из локальной базы, без сети. Синонимы base.remember
        не поддерживает, поэтому дополнительно ничего не пишем.
        """
        entry = await self.get_entry(entry_id)
        # Только подтверждённая оценка (SPEC 7.3: «подтверждённые владельцем оценки модели»)
        if (entry is None or entry.pos.per100 is None or entry.pos.source not in ("ref", "llm", "web")
                or entry.status not in EATEN):
            return None
        p = entry.pos.per100
        async with self.lock:
            return await self.base.remember(entry.pos.product, p.kcal, p.p, p.f, p.c,
                                            entry.pos.piece_g, entry.pos.serving_g)

    async def apply_label(self, entry_id: int, kcal: float, p: float, f: float, c: float) -> tuple[Food, Meal | None] | None:
        """Цифры с этикетки (на 100 г) для позиции: пересчитать её и запомнить продукт в базе —
        дальше он считается точно и без модели. None — записи нет или она удалена."""
        async with self.lock:
            # Читаем и проверяем под блокировкой: позицию могли удалить, пока распознавалась этикетка
            entry = await self.get_entry(entry_id)
            if entry is None or entry.status not in VISIBLE:
                return None
            pos = entry.pos
            food = await self.base.remember(pos.product, kcal, p, f, c, pos.piece_g, pos.serving_g)
            new = build_position(pos.product, pos.amount, pos.unit, Per100(kcal, p, f, c), pos.piece_g,
                                 pos.serving_g, "base", food.id)
            if pos.grams and new.grams != pos.grams:
                new = with_grams(new, pos.grams)  # граммы, заданные владельцем, не теряем
            await self._update_entry(entry.id, new)
            await self._touched(entry.local_date)
        return food, await self.get_meal(entry.meal_id)

    async def package_kcal(self, name: str, kcal: float) -> tuple[Food, Meal | None]:
        """«Лазанья 245 ккал на 100 г» с упаковки: запомнить и пересчитать, если она только что записана.
        БЖУ не названы — берём их пропорции из прежней оценки продукта."""
        if not 0 < kcal <= 900:
            raise ValueError("на 100 г бывает от 1 до 900 ккал")
        day = await self.today()
        last = next((e for e in reversed(await self.day_entries(day)) if norm(e.pos.product) == norm(name)), None)
        old = last.pos.per100 if last is not None else None
        if old is None:
            try:
                pos = (await self.estimator.estimate_items([ParsedItem(name, None, None)]))[0]
            except LLMUnavailable:
                pos = None
            old = pos.per100 if pos is not None else None
        k = kcal / old.kcal if old is not None and old.kcal > 0 else 0
        values = [min(100.0, round(v * k, 1)) for v in (old.p, old.f, old.c)] if k else [0.0, 0.0, 0.0]
        if last is not None:
            result = await self.apply_label(last.id, kcal, *values)
            if result is not None:
                return result
        return await self.remember_label(name, kcal, *values), None

    async def remember_label(self, name: str, kcal: float, p: float, f: float, c: float) -> Food:
        """Этикетка без позиции: просто запомнить продукт под названием владельца."""
        async with self.lock:
            return await self.base.remember(name, kcal, p, f, c)

    # ------------------------------------------------------------------ досчитать позже
    async def recalc_pending(self) -> list[Entry]:
        """Позиции без цифр ('pending') и прикидки ('guess') — посчитать заново, если модель ответит.
        Возвращает досчитанные. Модель всё ещё недоступна — тихо ждём следующего раза."""
        cur = await self.db.execute(
            f"SELECT * FROM food_entries WHERE source IN ('pending', 'guess') AND status IN ({','.join('?' * len(VISIBLE))})",
            VISIBLE)
        done: list[Entry] = []
        for e in [_entry_from_row(r) for r in await cur.fetchall()]:
            try:
                est = await self.estimator.estimate_product(e.pos.product)
            except LLMUnavailable:
                return done
            if est is None:
                continue
            pos = build_position(est.name or e.pos.product, e.pos.amount, e.pos.unit,
                                 Per100(est.kcal, est.p, est.f, est.c), est.piece_g, est.serving_g, est.source, None)
            pos = replace(with_range(pos, est.low_g, est.high_g), note=est.note)
            pos = await self.estimator.finish(ParsedItem(pos.product, pos.amount, pos.unit), pos)
            if e.pos.qty_text.startswith(tuple(SIZES.values())):  # владелец уже выбрал размер порции — он остаётся
                pos = replace(pos, qty_text=e.pos.qty_text, serving_g=e.pos.serving_g,
                              low_g=e.pos.low_g, high_g=e.pos.high_g)
            async with self.lock:
                await self._update_entry(e.id, pos)
                await self._touched(e.local_date)
            updated = await self.get_entry(e.id)
            if updated is not None:
                done.append(updated)
        return done

    # ------------------------------------------------------------------ вода
    async def add_water(self, ml: int) -> WaterEntry:
        if not 0 < ml <= 5000:
            raise ValueError("объём должен быть от 1 до 5000 мл")
        day, hhmm = await self.local_now()
        async with self.lock:
            cur = await self.db.execute(
                "INSERT INTO water_entries(ml, local_date, local_time, created_at) VALUES (?, ?, ?, ?)",
                (ml, day, hhmm, to_iso(self.now())))
            water_id = cur.lastrowid
            await self._touched(day)
        return WaterEntry(water_id, ml, day, hhmm)

    async def delete_water(self, water_id: int) -> WaterEntry | None:
        async with self.lock:
            cur = await self.db.execute(
                "SELECT id, ml, local_date, local_time FROM water_entries WHERE id = ? AND status = 'ok'", (water_id,))
            r = await cur.fetchone()
            if r is None:
                await self.db.commit()
                return None
            await self.db.execute("UPDATE water_entries SET status = 'deleted' WHERE id = ?", (water_id,))
            await self._touched(r[2])
        return WaterEntry(r[0], r[1], r[2], r[3])
