"""Диалог раздела «Мари» в Redline (SPEC 0.36): текст → ответ.

Повторяет минимальную логику Telegram-бота (mari/bot/mari_handlers.py: trigger_text/make_meal),
но без кнопок подтверждения: порция сразу подтверждается (after_meal=True), а «отмена» удаляет
последнюю подтверждённую порцию. Так в Redline нет inline-кнопок, зато есть явная отмена.
"""
from __future__ import annotations

import logging
from typing import Awaitable, Callable

from redhead.bot import food_texts
from redhead.food.parse import parse_water
from redhead.food.service import FoodService
from redhead.vahta.service import WATER_ML, VahtaService

log = logging.getLogger(__name__)

# «Принял цинк» текстом — в Redline нет inline-кнопки «✅ Принял» из Telegram (владелец, 09.12.2026).
# Экран RedHead показывает под напоминанием кнопку, которая шлёт ровно ZINC_REPLY.
ZINC_REPLY = "принял цинк"
ZINC_WORDS = {"цинк", "принял цинк", "приняла цинк", "выпил цинк", "выпила цинк", "цинк принял",
              "цинк выпил", "✅ принял цинк", "💊 принял цинк"}

# Сообщение, когда еду из текста разобрать не удалось (как в mari_handlers.make_meal)
NO_FOOD_TEXT = (
    "Не нашла в сообщении продуктов. Пример: «2 яйца и гречка 150 г» или «вода 300». "
    "«итоги» — сводка дня, «отмена» — убрать последнюю порцию."
)


class RedlineDialog:
    """Обрабатывает одно текстовое сообщение из Redline и возвращает ответ Мари."""

    def __init__(self, food: FoodService, chat_id: int,
                 on_water: Callable[[], Awaitable[None]] | None = None,
                 vahta: VahtaService | None = None) -> None:
        self.food = food
        self.chat_id = chat_id
        self.on_water = on_water
        self.vahta = vahta
        # id последней порции, созданной через Redline — чтобы «отмена» удалила именно её
        self._last_meal_id: int | None = None

    async def reply(self, text: str) -> str:
        """Разобрать текст и вернуть ответ (никогда не бросает исключение наружу)."""
        try:
            return await self._reply(text)
        except Exception:  # noqa: BLE001 — ответить владельцу понятным текстом, а не 500
            log.exception("Redline dialog: ошибка разбора сообщения")
            return "Не получилось: внутренняя ошибка, попробуйте ещё раз."

    async def _reply(self, text: str) -> str:
        low = text.strip().casefold()

        # Итоги дня — тот же короткий текст, что и в Telegram (/today кратко)
        if low in {"итоги", "сегодня", "/today"}:
            summary = await self.food.summary(await self.food.today())
            return food_texts.today_short(summary)

        # Отмена последней порции, записанной через Redline
        if low in {"отмена", "отменить", "удали", "удалить"}:
            if self._last_meal_id is None:
                return "Нечего отменять."
            meal = await self.food.delete_meal(self._last_meal_id)
            self._last_meal_id = None
            if meal is None:
                return "Нечего отменять."
            # delete_meal возвращает порцию (уже помечена deleted) с её позициями и суммой
            name = (meal.meal_name or "Порция").lower()
            return f"🗑 Удалено: {name} {meal.local_time}, {meal.total.kcal} ккал"

        # Цинк: как кнопка «✅ Принял (+250 мл воды)» в Telegram — закрыть проверку и записать стакан воды
        if low.rstrip(".!") in ZINC_WORDS:
            return await self._zinc()

        # Вода: «вода 300», «выпил 300», «250мл» и т. п. — парсер воды из общего модуля
        ml = parse_water(text)
        if ml is not None:
            water = await self.food.add_water(ml)
            # Как в mari_handlers.add_water: закрываем напоминания о воде (если есть)
            if self.on_water is not None:
                try:
                    await self.on_water()
                except Exception:  # noqa: BLE001 — вода уже записана, напоминание вторично
                    log.exception("Redline dialog: ошибка закрытия напоминаний о воде")
            summary = await self.food.summary(await self.food.today())
            return food_texts.water_added(water, summary)

        return await self._meal(text)

    async def _zinc(self) -> str:
        """Отметить цинк принятым (только на вахте, когда напоминание пришло и ещё ждёт ответа)."""
        check = await self.vahta.open_zinc() if self.vahta is not None else None
        if check is None:
            return "Цинк сейчас не ждёт ответа — напоминание приходит, когда внесён обед на вахте."
        if await self.vahta.close(check.id, "taken") is None:  # type: ignore[union-attr]
            return "💊 Цинк уже отмечен."
        await self.food.add_water(WATER_ML)  # запивают водой — как в Telegram (+250 мл)
        if self.on_water is not None:  # как после любой записи воды: ждущие напоминания о воде закрыть
            try:
                await self.on_water()
            except Exception:  # noqa: BLE001
                log.exception("Redline dialog: ошибка закрытия напоминаний о воде")
        summary = await self.food.summary(await self.food.today())
        return f"💊 Цинк принят, +{WATER_ML} мл воды (за день {summary.water_ml} мл)."

    async def _meal(self, text: str) -> str:
        # Еда: в Redline нет кнопок подтверждения, поэтому создаём порцию сразу подтверждённой
        # (after_meal=True). Ошибочный ввод отменяется командой «отмена» (удаляет последнюю порцию).
        meal = await self.food.create_meal(self.chat_id, text, after_meal=True, require_food=False)
        if meal is None:
            return NO_FOOD_TEXT
        self._last_meal_id = meal.id
        summary = await self.food.summary(await self.food.today())
        tz = await self.food.settings.tz()
        return food_texts.meal_card(meal, summary, tz)
