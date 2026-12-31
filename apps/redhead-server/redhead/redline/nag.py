"""Ждёт ли RedHead ответа про воду и еду прямо сейчас (31.12.2026).

Телефон владельца вибрирует без остановки, пока напоминание не отвечено, и каждые несколько секунд спрашивает
здесь, не ответил ли он в другом месте (Home, iPad, чат): GET /mari/nag → {"water": bool, "meal": bool}.
"""
from __future__ import annotations

from typing import TYPE_CHECKING

from redhead.mute import is_muted
from redhead.vahta.service import CHECKS_BY_KEY, VahtaService

if TYPE_CHECKING:
    from redhead.redline.meal_prompt import MealPrompt
    from redhead.settings_repo import Settings


async def waiting(settings: "Settings", meal_prompt: "MealPrompt | None", vahta: VahtaService | None) -> dict[str, bool]:
    """Есть ли неотвеченное напоминание о воде и о еде. «Отложить» и «Позже» — ответ: пока тихо."""
    if await is_muted(settings):
        return {"water": False, "meal": False}
    db = settings.db
    if vahta is not None and await vahta.is_on():
        cur = await db.execute("SELECT meal FROM vahta_checks WHERE status = 'open'")
        kinds = {CHECKS_BY_KEY[r[0]].kind for r in await cur.fetchall() if r[0] in CHECKS_BY_KEY}
        return {"water": "water" in kinds, "meal": bool(kinds & {"meal", "start"})}
    cur = await db.execute("SELECT DISTINCT r.kind FROM reminder_events e JOIN reminders r ON r.id = e.reminder_id "
                           "WHERE e.status = 'pending'")
    kinds = {r[0] for r in await cur.fetchall()}
    meal = "food" in kinds or (meal_prompt is not None and await meal_prompt.current() is not None)
    return {"water": "water" in kinds, "meal": meal}
