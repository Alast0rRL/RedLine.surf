"""Проснулся ли владелец: телефон долго лежал без дела и его впервые разблокировали (01.01.2027).

Сон от часов попадает в облако, только когда открыт Mi Fitness, поэтому решаем по телефону: GET /mari/wake.
Простой сам по себе достаточен с LONG_H; от SHORT_H нужен ещё один признак. Зарядка и будильник только
добавляют уверенности: их может и не быть. Признаки «не спал» сильнее: запись еды, воды или сообщение
с другого устройства и телефон, который носили с собой.

Проверено на 211 снах июля–января: 172 длиннее 2 часов; «обычные часы» подходят 149 снам из 163,
а бодрствованию — в трети случаев; запись еды или воды внутри сна была один раз.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from redhead.settings_repo import Settings

log = logging.getLogger(__name__)

SHORT_H, LONG_H = 2.0, 4.0
MAX_H = 24.0
USUAL_DAYS, USUAL_NEED = 7, 2
EDGE_START, EDGE_END = 15 * 60, 5 * 60  # записал перед сном и сразу после пробуждения — не в счёт
MOVES_AWAKE = 2   # раз ходили с телефоном посреди простоя
KEY_LOG = "wake_log"
LOG_KEEP = 60


def decide(hours: float, *, moves: int, charged: bool, alarm: bool, usual: bool, active: bool) -> tuple[bool, str]:
    """(показывать, почему)."""
    if not SHORT_H <= hours <= MAX_H:
        return False, "простой не подходит"
    if active:
        return False, "была запись с другого устройства"
    if moves >= MOVES_AWAKE:
        return False, "телефон носили"
    if hours >= LONG_H:
        return True, "долгий простой"
    for on, why in ((usual, "обычные часы сна"), (alarm, "будильник"), (charged, "зарядка")):
        if on:
            return True, why
    return False, "простой короткий, других признаков нет"


async def _usual(db: Any, start: float, end: float) -> bool:
    """Середина простоя попадает в сон хотя бы двух раз за последнюю неделю (с запасом в час)."""
    cur = await db.execute("SELECT start_ts, end_ts FROM hc_samples WHERE kind = 'sleep' AND end_ts < ? AND end_ts >= ?",
                           (int(start), int(start - USUAL_DAYS * 86400)))
    mid, found = (start + end) / 2, 0
    for a, b in await cur.fetchall():
        found += any(int(a) - 3600 <= mid - k * 86400 <= int(b) + 3600 for k in range(USUAL_DAYS + 1))
    return found >= USUAL_NEED


async def _active(db: Any, start: float, end: float) -> bool:
    lo, hi = (datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") for t in (start + EDGE_START, end - EDGE_END))
    cur = await db.execute(
        "SELECT EXISTS(SELECT 1 FROM water_entries WHERE status = 'ok' AND created_at > ? AND created_at < ?) "
        "OR EXISTS(SELECT 1 FROM food_meals WHERE status NOT IN ('cancelled', 'deleted') AND created_at > ? AND created_at < ?) "
        "OR EXISTS(SELECT 1 FROM redline_messages WHERE direction = 'in' AND created_at > ? AND created_at < ?)", (lo, hi) * 3)
    return bool((await cur.fetchone())[0])


async def slept(settings: "Settings", idle_min: float, *, now: datetime) -> bool:
    """Есть ли от часов сон, закончившийся за время простоя телефона."""
    cur = await settings.db.execute("SELECT EXISTS(SELECT 1 FROM hc_samples WHERE kind = 'sleep' AND end_ts > ?)",
                                    (int(now.timestamp() - idle_min * 60),))
    return bool((await cur.fetchone())[0])


async def check(settings: "Settings", idle_min: float, *, now: datetime, moves: int = 0, charged: bool = False,
                alarm: bool = False) -> dict[str, Any]:
    """Ответ телефону: {"show": bool}. Решения копим, чтобы потом сверить со сном от часов."""
    end = now.timestamp()
    start = end - idle_min * 60
    hours = idle_min / 60
    usual = active = False
    if SHORT_H <= hours <= MAX_H:
        usual, active = await _usual(settings.db, start, end), await _active(settings.db, start, end)
    show, why = decide(hours, moves=moves, charged=charged, alarm=alarm, usual=usual, active=active)
    if hours >= SHORT_H:
        log.info("Пробуждение: простой %.1f ч → %s (%s)", hours, "показать" if show else "нет", why)
        try:
            old = json.loads(await settings.get(KEY_LOG) or "[]")
        except ValueError:
            old = []
        old.append({"at": int(end), "idle": round(idle_min), "moves": moves, "charged": charged, "alarm": alarm,
                    "usual": usual, "active": active, "show": show})
        await settings.set(KEY_LOG, json.dumps(old[-LOG_KEEP:]))
    return {"show": show}
