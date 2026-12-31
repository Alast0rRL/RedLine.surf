"""Диалог раздела «Мари» в Redline (SPEC 0.36): текст → ответ, кнопки → действие.

Повторяет логику Telegram-бота (mari/bot/*_handlers.py): еда, вода, итоги, напоминания,
настройки, заметки Obsidian, шестиугольник и режим «Вахта». Кнопки — те же действия, что
callback_data бота, но хранятся в ленте (RedlineFeed.actions) и приходят в
POST /api/v1/redline/action.
"""
from __future__ import annotations

import asyncio
import logging
import re
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Awaitable, Callable
from zoneinfo import ZoneInfo

import aiohttp

from redhead import diagnostics
from redhead.bot import food_texts
from redhead.bot import reminder_texts as RT
from redhead.bot.plan_loop import split_text
from redhead.food.calc import fmt_num
from redhead.food.parse import parse_water
from redhead.food.service import FoodService, Meal
from redhead.mute import is_muted, mute_actions, mute_day, mute_forever, status_text, unmute, until_label
from redhead.reminders.service import (ALL_DAYS, WEEKDAYS, WEEKEND,
                                       ReminderService, normalize_days, parse_times)
from redhead.settings_repo import NUMBER_SETTINGS
from redhead.timeutil import fmt_date, parse_date_ru, parse_tz, skip_reminder_close
from redhead.trips import texts as trip_texts
from redhead.trips.parse import parse_manual
from redhead.trips.service import MAX_DELAY, MIN_DELAY, TripService
from redhead.vahta.service import CHECKS_BY_KEY, WATER_ML, VahtaService, night_shift_on

log = logging.getLogger(__name__)

# «Принял цинк» текстом — кнопка vn:took делает то же самое.
ZINC_REPLY = "принял цинк"
ZINC_WORDS = {"цинк", "принял цинк", "приняла цинк", "выпил цинк", "выпила цинк", "цинк принял",
              "цинк выпил", "✅ принял цинк", "💊 принял цинк"}

NO_FOOD_TEXT = (
    "Не нашла в сообщении продуктов. Пример: «2 яйца и гречка 150 г» или «вода 300». "
    "«итоги» — сводка дня, «отмена» — убрать последнюю порцию."
)

HELP_TEXT = (
    "Я Мари.\n\n"
    "🍽 Еда — «хочу 2 яйца и гречку 150 г». Уже съели — «съел банан».\n"
    "💧 Вода — «выпил 300».\n"
    "📋 «итоги», «итоги подробно», «неделя».\n"
    "⏰ «напоминания», «напомни 9:00, 13:00 вода 250 каждый день».\n"
    "🔕 «мут» — тише: «мут день» (на ночной смене — до конца смены), «мут навсегда», «размут».\n"
    "⛑ «вахта» — режим вахты; «домой» — сколько до дома.\n"
    "🩺 «диагностика» — состояние серверов и VPN.\n"
    "🩺 «/hex» — шестиугольник; «/sleep 23:30 07:10», «/workout сила 40», «/med».\n"
    "⚙️ «настройки», «норма 2200», «вес 70», «пол м», «вода цель 2500», «план 08:00».\n"
    "🕘 «пояс +3», «город Москва», «/addfood Название; ккал; Б; Ж; У».\n"
    "🧳 Поездки — пришлите PDF-билет; «поездки», «задержка 20», «удалить поездку», "
    "«поездка поезд 12.01 14:30 - 13.01 08:15 Пенза - Москва».\n"
    "📝 «заметка: …», «в заметки: …» или /note — сохраню в Obsidian."
)

NOTE_PREFIXES = ("заметка:", "в заметки:")

_SETTING_NUMBER = {
    "норма": "kcal_goal", "калории": "kcal_goal", "ккал": "kcal_goal",
    "вес": "weight_kg", "рост": "height_cm", "возраст": "age",
    "активность": "activity", "дефицит": "deficit_pct",
    "белки": "protein_per_kg", "жиры": "fat_per_kg",
    "вода цель": "water_goal_ml", "цель по воде": "water_goal_ml",
}
_SEX = {"м": "m", "муж": "m", "мужской": "m", "ж": "f", "жен": "f", "женский": "f"}


class Reply(str):
    """Ответ диалога: текст (как str — совместимо со старыми вызовами), кнопки и картинка."""

    actions: list[dict[str, str]] | None
    image: str | None
    trips: bool  # список поездок изменился — нужен push с ним
    failed: bool  # ничего не записано из-за сбоя (отправке из очереди отвечаем 422)

    def __new__(cls, text: str, actions: list[dict[str, str]] | None = None,
                image: str | None = None, trips: bool = False, failed: bool = False) -> "Reply":
        obj = super().__new__(cls, text)
        obj.actions = actions or None
        obj.image = image
        obj.trips = trips
        obj.failed = failed
        return obj

    @property
    def text(self) -> str:
        return str(self)


# «Лазанья 245 ккал на 100 г», «лазанья: 245 ккал/100г»
PACKAGE_KCAL = re.compile(r"^\s*(.+?)[\s:—–-]+(\d+(?:[.,]\d+)?)\s*ккал\s*(?:на|/|в)\s*100\s*(?:г|гр|грамм\w*|мл)?\.?\s*$", re.I)


class RedlineDialog:
    """Обрабатывает текстовое сообщение и действие кнопки из Redline."""

    def __init__(self, food: FoodService, chat_id: int,
                 on_water: Callable[[], Awaitable[None]] | None = None,
                 vahta: VahtaService | None = None,
                 reminders: ReminderService | None = None,
                 hexes=None, plans=None, calendar=None, notes=None,
                 media_dir: Path | str | None = None,
                 monitor_state: Path | None = None,
                 idp_url: str = "", idp_hook_token: str = "",
                 trips: TripService | None = None) -> None:
        self.food = food
        self.chat_id = chat_id
        self.on_water = on_water
        self.vahta = vahta
        self.reminders = reminders
        self.hexes = hexes
        self.plans = plans
        self.calendar = calendar
        self.notes = notes
        self.media_dir = Path(media_dir) if media_dir is not None else None
        self.monitor_state = Path(monitor_state) if monitor_state is not None else None
        self.trips = trips
        self.idp_url = idp_url
        self.idp_hook_token = idp_hook_token
        self._last_meal_id: int | None = None

    # ------------------------------------------------------------------ текст
    async def reply(self, text: str, require_food: bool = False) -> Reply:
        """Разобрать текст и вернуть ответ (никогда не бросает исключение наружу)."""
        changes = self.food.db.total_changes
        try:
            return await self._reply(text, require_food)
        except Exception:  # noqa: BLE001 — ответить владельцу понятным текстом, а не 500
            log.exception("Redline dialog: ошибка разбора сообщения")
            return Reply("Не получилось: внутренняя ошибка, попробуйте ещё раз.",
                         failed=self.food.db.total_changes == changes)

    async def _reply(self, text: str, require_food: bool = False) -> Reply:
        raw = text.strip()
        low = raw.casefold()

        # Заметки Obsidian — до разбора еды: «заметка: съел банан» должно остаться заметкой
        note_text = self._note_payload(raw)
        if note_text is not None:
            return await self._save_note(note_text)

        if low in {"итоги", "сегодня", "/today"}:
            summary = await self.food.summary(await self.food.today())
            return Reply(food_texts.today_short(summary))
        if low in {"итоги подробно", "/today подробно", "подробно"}:
            summary = await self.food.summary(await self.food.today())
            return Reply(food_texts.today_text(summary, bool(await self.food.day_entries(summary.day))))

        if low.startswith("/today "):
            return await self._day(low.split(maxsplit=1)[1])

        if low in {"отмена", "отменить", "удали", "удалить"}:
            return await self._cancel()

        if low.rstrip(".!") in ZINC_WORDS:
            return await self._zinc()

        command = await self._command(raw, low)
        if command is not None:
            return command

        ml = parse_water(raw)
        if ml is not None:
            return await self._water(ml)

        return await self._meal(raw, require_food)

    async def _day(self, arg: str) -> Reply:
        """«/today вчера», «/today 31.10.2026» — итоги другого дня."""
        day = await self.food.today()
        if arg == "вчера":
            day -= timedelta(days=1)
        else:
            try:
                day = parse_date_ru(arg)
            except ValueError:
                return Reply("Дата — в виде ДД.ММ.ГГГГ, например /today 31.10.2026, или /today вчера.")
        summary = await self.food.summary(day)
        return Reply(food_texts.today_text(summary, bool(await self.food.day_entries(day))))

    async def _cancel(self) -> Reply:
        if self._last_meal_id is None:
            return Reply("Нечего отменять.")
        meal = await self.food.delete_meal(self._last_meal_id)
        self._last_meal_id = None
        if meal is None:
            return Reply("Нечего отменять.")
        name = (meal.meal_name or "Порция").lower()
        return Reply(f"🗑 Удалено: {name} {meal.local_time}, {meal.total.kcal} ккал")

    async def _zinc(self) -> Reply:
        check = await self.vahta.open_zinc() if self.vahta is not None else None
        if check is None:
            return Reply("Цинк сейчас не ждёт ответа — напоминание приходит, когда внесён обед на вахте.")
        if await self.vahta.close(check.id, "taken") is None:  # type: ignore[union-attr]
            return Reply("💊 Цинк уже отмечен.")
        return await self._log_water(WATER_ML, prefix="💊 Цинк принят, ")

    async def _water(self, ml: int) -> Reply:
        water = await self.food.add_water(ml)
        await self._close_water()
        summary = await self.food.summary(await self.food.today())
        return Reply(food_texts.water_added(water, summary))

    async def _log_water(self, ml: int, prefix: str = "") -> Reply:
        water = await self.food.add_water(ml)
        await self._close_water()
        summary = await self.food.summary(await self.food.today())
        return Reply(f"{prefix}+{water.ml} мл\n{food_texts.water_line(summary)}")

    async def _close_water(self) -> None:
        if self.on_water is not None and not skip_reminder_close.get():
            try:
                await self.on_water()
            except Exception:  # noqa: BLE001 — вода уже записана, напоминание вторично
                log.exception("Redline dialog: ошибка закрытия напоминаний о воде")

    async def _meal(self, text: str, require_food: bool = False) -> Reply:
        meal = await self.food.create_meal(self.chat_id, text, after_meal=True, require_food=require_food)
        if meal is None:
            return Reply(NO_FOOD_TEXT, failed=True)
        self._last_meal_id = meal.id
        return await self.meal_reply(meal)

    async def meal_reply(self, meal: Meal) -> Reply:
        """Карточка порции с кнопками: удалить, размер порции (или ×0,5, ×1,5), +250 мл воды."""
        summary = await self.food.summary(await self.food.today())
        tz = await self.food.settings.tz()
        text = food_texts.meal_card(meal, summary, tz)
        actions = None
        if meal.status in ("draft", "confirmed", "auto_confirmed"):
            if any(e.pos.low_g for e in meal.entries):  # вес не назван — предлагаем размер порции
                size = [{"label": "Меньше", "action": f"m:p:{meal.id}:s"},
                        {"label": "Обычная", "action": f"m:p:{meal.id}:n"},
                        {"label": "Больше", "action": f"m:p:{meal.id}:l"}]
            else:
                size = [{"label": "×0,5", "action": f"m:x:{meal.id}:0.5"},
                        {"label": "×1,5", "action": f"m:x:{meal.id}:1.5"}]
            actions = [{"label": "🗑 Удалить", "action": f"m:del:{meal.id}"}, *size,
                       {"label": "💧 +250 мл", "action": "w:add:250"}]
        return Reply(text, actions)

    # ------------------------------------------------------------------ заметки
    def _note_payload(self, raw: str) -> str | None:
        low = raw.casefold()
        for prefix in NOTE_PREFIXES:
            if low.startswith(prefix):
                return raw[len(prefix):].strip()
        if low.startswith("/note"):
            return raw[5:].strip()
        return None

    async def _save_note(self, text: str) -> Reply:
        if self.notes is None:
            return Reply("Заметки сейчас не подключены.")
        if not text:
            return Reply("Напишите текст заметки после «заметка:» или /note.")
        try:
            await self.notes.add(text)
        except ValueError as exc:
            return Reply(f"Не сохранила заметку: {exc}.", failed=True)
        return Reply("📝 Сохранила в заметки")

    # ------------------------------------------------------------------ команды
    async def _command(self, raw: str, low: str) -> Reply | None:
        cmd, _, arg = raw.partition(" ")
        cmd_low = cmd.casefold()
        rest = arg.strip()

        trip = await self._trip_command(raw, low)
        if trip is not None:
            return trip

        if low in {"напоминания", "/reminders", "напоминания:", "/напоминания"}:
            return await self._reminders_list()
        if low.startswith(("напомни ", "напомни ", "/remind ")):
            return await self._add_reminder(raw)

        mute = await self._mute_command(low)
        if mute is not None:
            return mute

        if low in {"вахта", "/vahta", "режим вахта"}:
            return await self._vahta_card()
        if low in {"домой", "дом", "/home", "/дом"}:
            return await self._home()
        if low in {"план", "/plan", "план на день"}:
            return await self._plan()
        if low in {"неделя", "/week"}:
            days = await self.food.week(await self.food.today())
            return Reply(food_texts.week_text(days))
        if low in {"шестиугольник", "/hex"}:
            return await self._hex()

        if cmd_low in {"/sleep", "/workout", "/med"}:
            return await self._health_command(cmd_low, rest)

        if low in {"настройки", "/settings", "⚙️ настройки"}:
            return await self._settings_text()
        changed = await self._setting_change(raw, low)
        if changed is not None:
            return changed
        if cmd_low in {"/tz", "/пояс"}:
            return await self._tz(rest)
        if low.startswith("часовой пояс "):
            return await self._tz(raw[len("часовой пояс "):])
        if low.startswith("пояс "):
            return await self._tz(raw[len("пояс "):])
        if cmd_low in {"/city", "/город"}:
            return await self._city(rest)
        if low.startswith(("город ", "город:")):
            return await self._city(raw.split(" ", 1)[1] if " " in raw else "")
        if cmd_low == "/addfood":
            return await self._addfood(rest)

        package = PACKAGE_KCAL.match(raw)
        if package is not None:
            return await self._package_kcal(package[1], float(package[2].replace(",", ".")))

        if low in {"диагностика", "диагностика серверов", "статус серверов", "что с впн",
                    "что с серверами", "впн", "/диагностика"}:
            return await self._diagnostics()

        if low in {"помощь", "/help", "help", "/start"}:
            return Reply(HELP_TEXT)
        return None

    # ------------------------------------------------------------------ поездки
    async def _trip_command(self, raw: str, low: str) -> Reply | None:
        words = low.replace("ё", "е").split()
        if not words:
            return None
        head = words[0].rstrip(":,.!?")
        delay = re.fullmatch(r"задержка(?:\s+([+-]?\d{1,4})(?:\s*мин\w*)?)?", low)
        delete = low.rstrip(".!") in {"удалить поездку", "удали поездку"}
        if not (delay or delete or head in {"поездка", "поездки"}):
            return None
        if self.trips is None:
            return Reply("Поездки сейчас не подключены.")
        if delay or delete:
            if delay and delay.group(1) is None:
                return Reply("Напишите, на сколько минут: «задержка 20».")
            upcoming = await self.trips.upcoming()
            if not upcoming:
                return Reply("Ближайших поездок нет.")
            if delete:
                return await self._trip_delete(upcoming[0]["id"])
            return await self._trip_delay(upcoming[0]["id"], int(delay.group(1)))
        if low in {"поездки", "поездка"}:
            upcoming = await self.trips.upcoming()
            if not upcoming:
                return Reply("Поездок нет. Пришлите PDF-билет или напишите: " + trip_texts.MANUAL_HELP)
            return Reply("\n\n".join(trip_texts.card(t) for t in upcoming), trip_texts.actions(upcoming[0]["id"]))
        data = parse_manual(raw, self.trips.clock())
        if data is None:
            return Reply("Не поняла поездку. Формат: " + trip_texts.MANUAL_HELP)
        trip = await self.trips.add(data)
        return Reply("Поездку добавила.\n" + trip_texts.card(trip), trip_texts.actions(trip["id"]), trips=True)

    async def _trip_delay(self, trip_id: int, minutes: int) -> Reply | None:
        if not MIN_DELAY <= minutes <= MAX_DELAY:
            return Reply(f"Задержка — от {MIN_DELAY} до {MAX_DELAY} минут.")
        trip = await self.trips.delay(trip_id, minutes)  # type: ignore[union-attr]
        if trip is None:
            return None
        return Reply("Учла задержку.\n" + trip_texts.card(trip), trip_texts.actions(trip_id), trips=True)

    async def _trip_delete(self, trip_id: int) -> Reply | None:
        trip = await self.trips.delete(trip_id)  # type: ignore[union-attr]
        if trip is None:
            return None
        return Reply("🗑 Поездку удалила: " + trip_texts.title(trip), trips=True)

    async def _action_trip(self, action: str) -> Reply | None:
        match = re.fullmatch(r"tr:(?:delay:(\d{1,18}):(-?\d{1,4})|del:(\d{1,18}))", action)
        if self.trips is None or match is None:
            return None
        if match.group(3):
            return await self._trip_delete(int(match.group(3)))
        return await self._trip_delay(int(match.group(1)), int(match.group(2)))

    async def _mute_command(self, low: str) -> Reply | None:
        settings = self.food.settings
        now = self.food.clock()
        if low in {"мут", "/mute", "тише", "не напоминай"}:
            muted = await is_muted(settings, now=now)
            return Reply(await status_text(settings, now=now), mute_actions(muted))
        if low in {"мут день", "мут на день", "тише сегодня", "/mute day"}:
            until = await mute_day(settings, now=now)
            night = await night_shift_on(settings)
            text = await self._muted_until_text(until, night)
            return Reply(text, mute_actions(True))
        if low in {"мут навсегда", "мут бессрочно", "/mute forever"}:
            await mute_forever(settings)
            return Reply("🔕 Не напоминаю, пока не включите", mute_actions(True))
        if low in {"размут", "включи напоминания", "/unmute"}:
            was = await unmute(settings)
            text = "🔔 Снова напоминаю" if was else "🔔 Напоминания и так включены"
            return Reply(text, mute_actions(False))
        return None

    async def _muted_until_text(self, until: datetime, night: bool) -> str:
        tz = ZoneInfo(await self.food.settings.tz())
        when = until_label(until, self.food.clock(), tz)
        suffix = " (конец смены)" if night else ""
        return f"🔕 Не напоминаю до {when}{suffix}"

    async def _reminders_list(self) -> Reply:
        if self.reminders is None:
            return Reply("Напоминания сейчас не подключены.")
        items = await self.reminders.list()
        paused = await self.reminders.paused()
        text = RT.list_text(items, paused) + "\n\n" + await status_text(self.food.settings)
        return Reply(text, RT.list_actions(items))

    async def _add_reminder(self, raw: str) -> Reply:
        if self.reminders is None:
            return Reply("Напоминания сейчас не подключены.")
        payload = re.sub(r"^(?:напомни(?:ть)?|/remind)\s+", "", raw, flags=re.IGNORECASE)
        m = re.match(r"^((?:\d{1,2}[:.]\d{2})(?:\s*[,;]\s*\d{1,2}[:.]\d{2})*)\s*(.*)$", payload)
        if not m:
            return Reply("Формат: «напомни 9:00, 13:00 вода 250 каждый день». "
                         "Можно: по будням, по выходным, пн,ср,пт.")
        try:
            times = parse_times(m.group(1))
        except ValueError as exc:
            return Reply(f"Не поняла время: {exc}.")
        tail = m.group(2).strip()
        days = ALL_DAYS
        patterns = [
            (r"\s*(?:каждый день|ежедневно|каждый)\s*$", ALL_DAYS),
            (r"\s*(?:по будням|будни|будням)\s*$", WEEKDAYS),
            (r"\s*(?:по выходным|выходные|выходным)\s*$", WEEKEND),
        ]
        for pattern, value in patterns:
            if re.search(pattern, tail, re.IGNORECASE):
                tail = re.sub(pattern, "", tail, flags=re.IGNORECASE).strip()
                days = value
                break
        else:
            m_days = re.search(r"\s*((?:(?:пн|вт|ср|чт|пт|сб|вс|1|2|3|4|5|6|7)[,\s]+)+)\s*$",
                               tail, re.IGNORECASE)
            if m_days:
                tail = tail[:m_days.start()].strip()
                names = {"пн": "1", "вт": "2", "ср": "3", "чт": "4", "пт": "5", "сб": "6", "вс": "7"}
                days = "".join(names.get(w.casefold(), w) for w in re.findall(r"пн|вт|ср|чт|пт|сб|вс|\d",
                                                                             m_days.group(1),
                                                                             re.IGNORECASE))
                try:
                    days = normalize_days(days)
                except ValueError:
                    days = ALL_DAYS
        kind = "custom"
        if re.search(r"вод", tail, re.IGNORECASE):
            kind = "water"
        elif re.search(r"ед|поесть|завтрак|обед|ужин", tail, re.IGNORECASE):
            kind = "food"
        elif re.search(r"трениров", tail, re.IGNORECASE):
            kind = "workout"
        text = tail or {"water": "Вода", "food": "Поесть", "workout": "Тренировка"}.get(kind, "Напоминание")
        try:
            rem = await self.reminders.create(kind, text, times, days,
                                              water_ml=250 if kind == "water" else None)
        except ValueError as exc:
            return Reply(f"Не получилось сохранить напоминание: {exc}.", failed=True)
        return Reply("✅ Напоминание добавлено.\n\n" + RT.card_text(rem), RT.card_actions(rem))

    async def _vahta_card(self) -> Reply:
        if self.vahta is None:
            return Reply("Режим вахты не подключён.")
        from redhead.vahta.texts import card_actions, card_text
        on, shift = await self.vahta.is_on(), await self.vahta.shift()
        return Reply(card_text(on, await self.vahta.prev_tz(), shift,
                               await self.vahta.settings.vahta_nag_min()),
                     card_actions(on, shift))

    async def _home(self) -> Reply:
        from redhead.gcal import home_text
        where = await self.calendar.where(await self.food.settings.tz()) if self.calendar else None
        return Reply(home_text(where))

    async def _plan(self) -> Reply:
        if self.plans is None:
            return Reply("План сейчас не подключён.")
        last = await self.plans.last_morning()
        if last is not None:
            day, text = last
            if day != await self.plans.today():
                text = f"Утреннее сообщение за {day:%d.%m}:\n\n{text}"
            return Reply("\n\n".join(split_text(text)))
        plan = await self.plans.get(await self.plans.today())
        if plan is None:
            return Reply("Утреннего сообщения сегодня ещё не было — придёт в "
                         f"{await self.plans.morning_time()}.")
        return Reply("\n\n".join(split_text(plan["text"])))

    async def _settings_text(self) -> Reply:
        settings = self.food.settings
        lines = ["⚙️ Настройки", ""]
        sex = await settings.get("sex")
        lines.append("Пол: " + {"m": "м", "f": "ж"}.get(sex, "не задан"))
        for key, spec in NUMBER_SETTINGS.items():
            if not spec.shown:
                continue
            value = await settings.get(key)
            shown = "не задано" if value is None else f"{value} {spec.unit}".strip()
            lines.append(f"{spec.label}: {shown}")
        norms = await settings.norms()
        if norms is None:
            lines.append("Норма не посчитана: задайте пол, возраст, рост, вес или норму ккал.")
        elif norms.p is None:
            lines.append(f"Норма в день: {norms.kcal} ккал (вручную).")
        else:
            lines.append(f"Норма в день: {norms.kcal} ккал, белки {fmt_num(norms.p)} г, "
                         f"жиры {fmt_num(norms.f)} г, углеводы {fmt_num(norms.c)} г.")
        plan_time = await settings.get("plan_time") or "07:30"
        lines += ["", f"План на день: {plan_time}", f"Часовой пояс: {await settings.tz()}"]
        lines += ["", "Примеры: «вес 70», «пол м», «норма 2200», «вода цель 2500», «план 08:00», "
                      "«пояс +3», «город Москва»."]
        return Reply("\n".join(lines))

    async def _setting_change(self, raw: str, low: str) -> Reply | None:
        m = re.match(r"^(пол)\s+(.+)$", low)
        if m:
            sex = _SEX.get(m.group(2).strip().rstrip("."))
            if sex is None:
                return Reply("Пол: «пол м» или «пол ж».")
            await self.food.settings.set("sex", sex)
            await self.food.norms_changed()
            return Reply(f"✅ Пол: {'мужской' if sex == 'm' else 'женский'}. Норма пересчитана.")

        m = re.match(r"^(план)\s+(\d{1,2}[:.]\d{2})$", low)
        if m:
            from redhead.plans.service import parse_hhmm
            try:
                value = parse_hhmm(m.group(2))
            except ValueError as exc:
                return Reply(f"Не поняла время: {exc}.")
            await self.food.settings.set("plan_time", value)
            return Reply(f"✅ План на день будет приходить в {value}.")

        for phrase, key in _SETTING_NUMBER.items():
            m = re.match(rf"^{re.escape(phrase)}\s+([-+]?\d+(?:[.,]\d+)?)$", low)
            if not m:
                continue
            spec = NUMBER_SETTINGS[key]
            try:
                value = float(m.group(1).replace(",", "."))
            except ValueError:
                return Reply(f"{spec.label}: нужно число, например {spec.label.lower()} 70.")
            if not spec.low <= value <= spec.high:
                return Reply(f"{spec.label}: от {spec.low:g} до {spec.high:g} {spec.unit}.".replace(" .", "."))
            stored = str(int(value)) if spec.integer else f"{value:g}"
            await self.food.settings.set(key, stored)
            if key in {"kcal_goal", "weight_kg", "height_cm", "age", "activity", "deficit_pct",
                       "protein_per_kg", "fat_per_kg"}:
                await self.food.norms_changed()
            return Reply(f"✅ {spec.label}: {stored} {spec.unit}".rstrip())
        return None

    async def _tz(self, value: str) -> Reply:
        name = value.strip()
        settings = self.food.settings
        if not name:
            now = datetime.now(ZoneInfo(await settings.tz()))
            return Reply(f"Часовой пояс: {await settings.tz()} (сейчас {now:%H:%M %d.%m.%Y}). "
                         "Сменить: «пояс Europe/Moscow» или «пояс +3».")
        try:
            name = parse_tz(name)
        except ValueError as exc:
            return Reply(f"Не поняла часовой пояс: {exc}. Примеры: Europe/Moscow, +5.")
        await settings.set("tz", name)
        now = datetime.now(ZoneInfo(name))
        offset = now.strftime("%z")
        return Reply(f"✅ Часовой пояс: {name} (UTC{offset[:3]}:{offset[3:]}), сейчас {now:%H:%M}.")

    async def _city(self, value: str) -> Reply:
        from redhead.weather import geocode, save_city, stored_city
        settings = self.food.settings
        name = value.strip()
        if not name:
            city = await stored_city(settings)
            return Reply(f"Город для погоды: {city.title()}" if city else "Город не задан — «город Москва».")
        city = await geocode(name)
        if city is None:
            return Reply("Не нашла такой город. Например: «город Москва».")
        await save_city(settings, city)
        return Reply(f"✅ Город для погоды: {city.title()}")

    async def _addfood(self, value: str) -> Reply:
        usage = ("Формат: /addfood Название; ккал; белки; жиры; углеводы — на 100 г. "
                 "Например: /addfood Йогурт АктиБио; 75; 2,7; 1,5; 12,5")
        parts = [p.strip() for p in value.split(";")]
        if len(parts) != 5:
            return Reply(usage)
        try:
            kcal, p, f, c = (float(v.replace(",", ".")) for v in parts[1:])
        except ValueError:
            return Reply(usage)
        if not parts[0] or not (0 <= kcal <= 950 and 0 <= p <= 100 and 0 <= f <= 100 and 0 <= c <= 100):
            return Reply(usage)
        try:
            saved = await self.food.remember_label(parts[0], kcal, p, f, c)
        except ValueError as exc:
            return Reply(f"Не получилось: {exc}. {usage}", failed=True)
        return Reply(f"✅ Запомнила: {saved.name} на 100 г: {fmt_num(kcal)} ккал, "
                     f"Б {fmt_num(p)} · Ж {fmt_num(f)} · У {fmt_num(c)}")

    async def _package_kcal(self, name: str, kcal: float) -> Reply:
        """«Лазанья 245 ккал на 100 г» — цифры с упаковки."""
        name = name[:1].upper() + name[1:]
        try:
            saved, meal = await self.food.package_kcal(name, kcal)
        except ValueError as exc:
            return Reply(f"Не получилось: {exc}.", failed=True)
        head = f"✅ Запомнила: {saved.name}, {fmt_num(kcal)} ккал на 100 г"
        if meal is None:
            return Reply(head)
        card = await self.meal_reply(meal)
        return Reply(f"{head}. Пересчитала.\n\n{card.text}", card.actions)

    async def _diagnostics(self) -> Reply:
        """Сводка состояния серверов и VPN."""
        try:
            data = await diagnostics.run_cached(self.monitor_state)
            return Reply(diagnostics.text(data))
        except Exception:  # noqa: BLE001 — команда не должна падать
            log.exception("Redline dialog: диагностика не удалась")
            return Reply("Не получилось собрать диагностику, попробуйте позже.")

    # ------------------------------------------------------------------ шестиугольник
    async def _hex(self) -> Reply:
        if self.hexes is None:
            return Reply("Шестиугольник сейчас не подключён.")
        report = await self.hexes.report()
        if report.weakest() is None:
            return Reply("За последние 7 дней данных для шестиугольника пока нет.\n"
                         "Их присылает вечерний кайдзен; вручную — /sleep, /workout, /med.")
        text = _format_report(report)
        if self.media_dir is None:
            return Reply(text)
        try:
            from redhead.hex.chart import render_png
            png = await asyncio.to_thread(render_png, report)
        except ImportError:
            return Reply(text + "\n\n(картинки пока нет: на сервере не установлен matplotlib)")
        stamp = self.hexes.clock().astimezone(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")[:19]
        name = f"hex-{stamp}.png"
        self.media_dir.mkdir(parents=True, exist_ok=True)
        await asyncio.to_thread((self.media_dir / name).write_bytes, png)
        return Reply(text, image=name)

    async def _health_command(self, command: str, rest: str) -> Reply:
        if self.hexes is None:
            return Reply("Ручной ввод здоровья сейчас не подключён.")
        args, day = _split_date(rest.split())
        if command == "/sleep":
            return await self._sleep(args, day)
        if command == "/workout":
            return await self._workout(args, day)
        return await self._med(args, day)

    async def _sleep(self, args: list[str], day: date | None) -> Reply:
        help_text = ("Сон: /sleep ЧЧ:ММ ЧЧ:ММ — когда лёг и когда встал, например /sleep 23:30 07:10.")
        if len(args) != 2:
            return Reply(help_text)
        day = day or await self.hexes.today()
        try:
            await self.hexes.save_metrics(day, {"sleep_start": args[0], "sleep_end": args[1]}, "manual")
            from redhead.hex.service import parse_value
            minutes = int(parse_value("sleep_end", args[1]) - parse_value("sleep_start", args[0])) % 1440
        except ValueError as exc:
            return Reply(f"Не записала: {exc}.\n\n{help_text}", failed=True)
        return Reply(f"😴 Сон за {fmt_date(day)}: {args[0]} → {args[1]}, "
                     f"{minutes // 60} ч {minutes % 60:02d} мин. Шестиугольник — /hex")

    async def _workout(self, args: list[str], day: date | None) -> Reply:
        kinds = {"сила": ("strength_min", True), "силовая": ("strength_min", True),
                 "силовые": ("strength_min", True), "кардио": ("cardio_moderate_min", True),
                 "умеренное": ("cardio_moderate_min", True), "интенсив": ("cardio_vigorous_min", True),
                 "интенсивное": ("cardio_vigorous_min", True), "шаги": ("steps", False)}
        help_text = "Активность: /workout сила 40, /workout кардио 30, /workout шаги 9000."
        if len(args) != 2 or args[0].casefold() not in kinds:
            return Reply(help_text)
        key, add = kinds[args[0].casefold()]
        day = day or await self.hexes.today()
        try:
            value = float(args[1].replace(",", "."))
            if value <= 0:
                raise ValueError("нужно число больше нуля")
            if add:
                total = await self.hexes.add_minutes(day, key, value)
            else:
                await self.hexes.save_metrics(day, {key: value}, "manual")
                total = value
        except ValueError as exc:
            return Reply(f"Не записала: {exc}.\n\n{help_text}", failed=True)
        what = {"strength_min": "силовая", "cardio_moderate_min": "кардио умеренное",
                "cardio_vigorous_min": "кардио интенсивное", "steps": "шаги"}[key]
        unit = "" if key == "steps" else " мин"
        return Reply(f"🏋 {fmt_date(day)}: {what} — {total:g}{unit} за день. Шестиугольник — /hex")

    async def _med(self, args: list[str], day: date | None) -> Reply:
        from redhead.hex.score import MED_ITEMS
        if not args:
            med = await self.hexes.med()
            today = await self.hexes.today()
            lines = ["🩺 Медицина (проверять раз в год):"]
            for key, (label, words) in MED_ITEMS.items():
                last = med.get(key)
                if last is None:
                    state = "не отмечено"
                else:
                    state = fmt_date(last) + (" ⚠️ больше года назад" if (today - last).days > 365 else "")
                lines.append(f"• {label} ({words[0]}) — {state}")
            lines.append("\nОтметить: /med давление, /med терапевт оак 15.10.2026")
            return Reply("\n".join(lines))
        keys, unknown = [], []
        for word in args:
            found = next((k for k, (_, words) in MED_ITEMS.items() if word in words or word == k), None)
            if found is None:
                unknown.append(word)
            else:
                keys.append(found)
        if unknown:
            names = ", ".join(words[0] for _, words in MED_ITEMS.values())
            return Reply(f"Не знаю: {', '.join(unknown)}. Можно: {names}.")
        day = day or await self.hexes.today()
        try:
            await self.hexes.set_med({k: day for k in keys})
        except ValueError as exc:
            return Reply(f"Не записала: {exc}.", failed=True)
        labels = ", ".join(MED_ITEMS[k][0] for k in dict.fromkeys(keys))
        return Reply(f"🩺 Отмечено на {fmt_date(day)}: {labels}.")

    # ------------------------------------------------------------------ кнопки
    async def handle_action(self, action: str) -> Reply | None:
        """Выполнить действие кнопки. None — действие устарело или неизвестно (API вернёт 409)."""
        try:
            if action.startswith("tr:"):
                return await self._action_trip(action)
            if action.startswith("mu:"):
                return await self._action_mute(action)
            if action.startswith("rv:"):
                return await self._action_reminder(action)
            if action.startswith("vn:"):
                return await self._action_vahta(action)
            if action.startswith("m:"):
                return await self._action_meal(action)
            if action.startswith("w:add:"):
                return await self._action_water(action)
            if action.startswith("rm:"):
                return await self._action_reminder_card(action)
            if action.startswith("vh:"):
                return await self._action_vahta_card(action)
            if action.startswith("id:"):
                return await self._action_idp(action)
        except ValueError as exc:
            return Reply(f"Не получилось: {exc}.")
        return None

    async def _action_mute(self, action: str) -> Reply | None:
        settings = self.food.settings
        if action == "mu:day":
            until = await mute_day(settings)
            night = await night_shift_on(settings)
            return Reply(await self._muted_until_text(until, night), mute_actions(True))
        if action == "mu:forever":
            await mute_forever(settings)
            return Reply("🔕 Не напоминаю, пока не включите", mute_actions(True))
        if action == "mu:off":
            was = await unmute(settings)
            text = "🔔 Снова напоминаю" if was else "🔔 Напоминания и так включены"
            return Reply(text, mute_actions(False))
        return None

    async def _action_reminder(self, action: str) -> Reply | None:
        if self.reminders is None:
            return None
        parts = action.split(":")
        if len(parts) != 3 or parts[1] not in {"d", "z", "s"}:
            return None
        try:
            event_id = int(parts[2])
        except ValueError:
            return None
        res = await self.reminders.answer(event_id, {"d": "done", "z": "snooze", "s": "skip"}[parts[1]])
        if res is None:
            return None
        ev, rem = res
        tz = await self.reminders.settings.tz()
        if parts[1] == "d" and rem.kind == "water" and rem.water_ml:
            reply = await self._log_water(rem.water_ml)
            return Reply(f"{reply}\n\n{RT.answered_text(rem, ev, tz)}")
        if parts[1] == "d" and rem.kind == "food":
            return Reply(f"{RT.answered_text(rem, ev, tz)}\n\nНапишите, что съели.")
        return Reply(RT.answered_text(rem, ev, tz))

    async def _action_vahta(self, action: str) -> Reply | None:
        if self.vahta is None:
            return None
        from redhead.bot.vahta_loop import closed_text
        parts = action.split(":")
        if len(parts) != 3 or parts[1] not in {"eat", "skip", "took", "drink"}:
            return None
        try:
            check_id = int(parts[2])
        except ValueError:
            return None
        check = await self.vahta.get(check_id)
        if check is None or check.status != "open":
            return None
        meal = CHECKS_BY_KEY.get(check.meal)
        if parts[1] == "eat":
            if meal is None or meal.kind not in ("meal", "start"):
                return None
            return Reply("🍽 Напишите, что съели — записано будет автоматически.")
        if parts[1] == "skip":
            if await self.vahta.close(check.id, "skipped") is None:
                return None
            return Reply(closed_text(meal, "skipped") if meal else "Пропущено.")
        if parts[1] == "took":
            if meal is None or meal.kind != "zinc":
                return None
            if await self.vahta.close(check.id, "taken") is None:
                return None
            water = await self._log_water(WATER_ML)
            return Reply(f"{closed_text(meal, 'taken')}\n\n{water}")
        if parts[1] == "drink":
            if meal is None or meal.kind != "water":
                return None
            if await self.vahta.close(check.id, "taken") is None:
                return None
            water = await self._log_water(WATER_ML)
            return Reply(f"{closed_text(meal, 'taken')}\n\n{water}")
        return None

    async def _action_meal(self, action: str) -> Reply | None:
        parts = action.split(":")
        if len(parts) not in (3, 4):
            return None
        try:
            meal_id = int(parts[2])
        except ValueError:
            return None
        if parts[1] == "del":
            meal = await self.food.delete_meal(meal_id)
            if meal is None:
                return None
            summary = await self.food.summary(await self.food.today())
            return Reply(food_texts.meal_card(meal, summary, await self.food.settings.tz()))
        if parts[1] == "p" and len(parts) == 4:
            meal = await self.food.set_size(meal_id, parts[3])
            return None if meal is None else await self.meal_reply(meal)
        if parts[1] == "x" and len(parts) == 4:
            try:
                factor = float(parts[3].replace(",", "."))
            except ValueError:
                return None
            meal = await self.food.scale(meal_id, factor)
            if meal is None:
                return None
            return await self.meal_reply(meal)
        return None

    async def _action_water(self, action: str) -> Reply | None:
        try:
            ml = int(action.split(":")[2])
        except (IndexError, ValueError):
            return None
        return await self._water(ml)

    async def _action_reminder_card(self, action: str) -> Reply | None:
        if self.reminders is None:
            return None
        parts = action.split(":")
        if len(parts) != 3:
            return None
        try:
            reminder_id = int(parts[2])
        except ValueError:
            return None
        rem = await self.reminders.get(reminder_id)
        if rem is None:
            return None
        if parts[1] == "open":
            return Reply(RT.card_text(rem), RT.card_actions(rem))
        if parts[1] == "on":
            updated = await self.reminders.update(rem.id, enabled=not rem.enabled)
            if updated is None:
                return None
            return Reply(RT.card_text(updated), RT.card_actions(updated))
        if parts[1] == "del":
            return Reply(f"Удалить напоминание «{rem.text}»?",
                         [{"label": "🗑 Да, удалить", "action": f"rm:delok:{rem.id}"},
                          {"label": "Нет", "action": f"rm:open:{rem.id}"}])
        if parts[1] == "delok":
            deleted = await self.reminders.delete(rem.id)
            if deleted is None:
                return None
            items = await self.reminders.list()
            paused = await self.reminders.paused()
            return Reply(f"🗑 Удалено: {RT.title(rem)}\n\n{RT.list_text(items, paused)}",
                         RT.list_actions(items))
        return None

    async def _action_vahta_card(self, action: str) -> Reply | None:
        if self.vahta is None:
            return None
        from redhead.vahta.texts import card_actions, card_text, stats_text
        name = action.split(":", 1)[1]
        if name == "stats":
            days = await self.food.week(await self.food.today())
            st = await self.vahta.stats(days[0].day, days[-1].day)
            return Reply(stats_text(days, st))
        if name == "on":
            await self.vahta.enable()
        elif name == "off":
            await self.vahta.disable()
        elif name in ("day", "night"):
            await self.vahta.set_shift(name)
        else:
            return None
        on, shift = await self.vahta.is_on(), await self.vahta.shift()
        return Reply(card_text(on, await self.vahta.prev_tz(), shift,
                               await self.vahta.settings.vahta_nag_min()),
                     card_actions(on, shift))

    async def _action_idp(self, action: str) -> Reply | None:
        """Кнопка входа в Redline ID: передать выбранный ответ серверу авторизации."""
        parts = action.split(":")
        if len(parts) != 3:
            return None
        _, login_id, answer = parts
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", login_id) or not (
            answer == "no" or re.fullmatch(r"\d{2}", answer)
        ):
            return None
        if not self.idp_url or not self.idp_hook_token:
            return None
        url = f"{self.idp_url.rstrip('/')}/auth/api/idp/decide"
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as session:
                async with session.post(url, json={"id": login_id, "answer": answer},
                                        headers={"Authorization": f"Bearer {self.idp_hook_token}"}) as resp:
                    if resp.status == 404:
                        return Reply("Запрос входа устарел")
                    if resp.status != 200:
                        log.warning("Redline ID: ответ decide — HTTP %s", resp.status)
                        return Reply("Не удалось связаться с Redline ID")
                    try:
                        data = await resp.json()
                    except Exception:  # noqa: BLE001 — сервер ответил не JSON
                        return Reply("Не удалось связаться с Redline ID")
        except Exception:  # noqa: BLE001 — сеть не должна ломать обработку кнопки
            log.exception("Redline ID: не удалось отправить ответ")
            return Reply("Не удалось связаться с Redline ID")
        status = data.get("status") if isinstance(data, dict) else None
        if status == "approved":
            return Reply("✅ Вход подтверждён")
        if status == "denied":
            return Reply("⛔ Вход отклонён")
        return Reply("Не удалось связаться с Redline ID")


def _format_report(report) -> str:
    """Подпись /hex: оси с баллами и частями, слабое место и шаг на неделю."""
    from redhead.hex.score import TIPS
    lines = [f"Шестиугольник за {report.start:%d.%m}–{fmt_date(report.end)}"]
    empty = [a.label for a in report.axes if a.score is None]
    for axis in report.axes:
        if axis.score is None:
            continue
        lines += ["", f"{axis.label} — {axis.score}"]
        for part in axis.parts:
            if part.score is None:
                lines.append(f"  · {part.label} — нет данных")
            else:
                fact = f": {part.detail}" if part.detail else ""
                lines.append(f"  · {part.label} {part.score:.0f}{fact}")
    if empty:
        lines += ["", f"Нет данных: {', '.join(label.lower() for label in empty)}"]
    weak = report.weakest()
    if weak:
        axis, part = weak
        lines += ["", f"Слабое место: {axis.label.lower()} — {part.label}.",
                  f"Шаг на неделю: {TIPS.get(part.key, 'подтяни эту часть')}."]
    return "\n".join(lines)


def _split_date(args: list[str]) -> tuple[list[str], date | None]:
    """Последнее слово ДД.ММ.ГГГГ — дата; иначе сегодня."""
    if args:
        try:
            return args[:-1], parse_date_ru(args[-1])
        except ValueError:
            pass
    return args, None
