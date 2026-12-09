"""Фоновые задачи еды: автоподтверждение черновиков и «досчитать позже» (SPEC 7.3 п. 5, 5.3).

Свой простой цикл, а не планировщик: время автоподтверждения лежит в БД (food_meals.auto_confirm_at),
поэтому перезапуск ничего не теряет и не дублирует — после запуска просроченные черновики
подтвердятся при первой проверке.

Сообщения уходят только в Redline через outbox.redline("food", ...).
"""
from __future__ import annotations

import asyncio
import logging
from datetime import date
from typing import TYPE_CHECKING

from redhead.bot import food_texts as T
from redhead.food.service import FoodService
from redhead.timeutil import fmt_date

if TYPE_CHECKING:
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

TICK_SEC = 30          # как часто проверять черновики (SPEC 7.4 советует 20–30 с для таких циклов)
RECALC_EVERY_SEC = 300  # как часто пробовать досчитать позиции без цифр (модель была недоступна)


async def food_tick(food: FoodService, recalc: bool, outbox: "Outbox | None" = None) -> None:
    """Один проход: подтвердить просроченные черновики и, если пора, досчитать позиции."""
    today = await food.today()
    for meal in await food.auto_confirm_due():
        log.info("Порция %s автоподтверждена", meal.id)
        # Черновик вчерашнего вечера подтверждается уже сегодня — укажем, где его искать
        day = date.fromisoformat(meal.local_date)
        where = "сегодня" if day == today else fmt_date(day)
        if outbox is not None:
            await outbox.redline(
                "food",
                f"⏰ Подтвердила сама (прошло время): {meal.meal_name.lower()} {meal.local_time}, "
                f"{meal.total.kcal} ккал. Изменить или удалить — итоги за {where}.",
            )
    if not recalc:
        return
    done = await food.recalc_pending()
    if not done or outbox is None:
        return
    lines = ["🤖 Досчитала (модель снова доступна):"] + [f"• {T.entry_line(e)}" for e in done]
    await outbox.redline("food", "\n".join(lines))


async def food_loop(food: FoodService, outbox: "Outbox | None" = None) -> None:
    ticks_per_recalc = max(1, RECALC_EVERY_SEC // TICK_SEC)
    n = 0
    while True:
        try:
            await food_tick(food, recalc=n % ticks_per_recalc == 0, outbox=outbox)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — цикл не должен умирать из-за одной ошибки
            log.exception("Ошибка фоновой задачи еды")
        n += 1
        await asyncio.sleep(TICK_SEC)
