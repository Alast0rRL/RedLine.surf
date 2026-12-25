"""Напоминания о поездках: раз в 30 секунд. Мут напоминаний на них не действует."""
from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from redhead.trips import texts
from redhead.trips.service import TripService

if TYPE_CHECKING:
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

TICK_SEC = 30


async def trip_tick(trips: TripService, outbox: "Outbox") -> int:
    """Один проход. Возвращает, сколько напоминаний отправлено."""
    sent = 0
    for trip, code, codes in await trips.due():
        try:
            if await outbox.redline("trip", texts.reminder(code, trip), "trip", trips=await trips.push_json()):
                await trips.mark_sent(trip["id"], codes)
                sent += 1
        except Exception:  # noqa: BLE001 — ошибка одной поездки не мешает остальным
            log.exception("Ошибка напоминания о поездке %s", trip["id"])
    await trips.cleanup()
    return sent


async def trip_loop(trips: TripService, outbox: "Outbox") -> None:
    while True:
        try:
            await trip_tick(trips, outbox)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("Ошибка фоновой задачи поездок")
        await asyncio.sleep(TICK_SEC)
