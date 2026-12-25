"""Фоновый мониторинг redline (SPEC 0.35): раз в минуту — проверки из monitor.py,
при изменениях — сообщение владельцу. Сертификаты — раз в сутки.

Всё уходит в Redline через outbox: при включённых уведомлениях — push, при выключенных —
тихая запись в раздел «Мониторинг». Если Redline не настроен или отправка не удалась,
несказанное копится в state["unsent"] и уходит на следующем удачном проходе.

Включается MONITOR_ENABLED=true в .env (на ноутбуке и в тестах выключен).
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING

from redhead import monitor

if TYPE_CHECKING:
    from redhead.redline.outbox import Outbox

log = logging.getLogger(__name__)

TICK_SEC = 60
CERT_EVERY_SEC = 86400
HEADER = "🛰 Мониторинг redline"


async def monitor_tick(state_path: Path, now: float | None = None,
                       checks: Callable[[], Awaitable[dict[str, str | None]]] = monitor.run_checks,
                       certs: Callable[[], Awaitable[list[str]]] = monitor.check_certs,
                       outbox: "Outbox | None" = None,
                       tz: str | None = None) -> int:
    """Один проход. Возвращает, сколько сообщений отправлено (для тестов)."""
    now = time.time() if now is None else now
    state = monitor.load_state(state_path)
    msgs = monitor.evaluate(state, await checks(), now, tz)
    if now - state.get("cert_checked", 0) > CERT_EVERY_SEC:
        state["cert_checked"] = now
        warn = await certs()
        if warn:
            msgs.append("🔐 Сертификаты скоро истекают или не читаются:\n" + "\n".join(warn))
    text = "\n".join(x for x in (state.get("unsent", ""), *msgs) if x)
    has_redline = outbox is not None and outbox.has_redline
    sent = 0
    if text and has_redline and outbox is not None:
        message = f"{HEADER}\n{text}"
        notify = await outbox.monitor_notify()
        # При включённых уведомлениях — запись + push; при выключенных — только история без push.
        ok = await outbox.redline("monitor", message) if notify else await outbox.record("monitor", message)
        if ok:
            state.pop("unsent", None)
            sent = 1 if notify else 0
        else:
            state["unsent"] = text[-3500:]
    elif text:
        # Redline не настроен — оставляем в буфере, чтобы не потерять
        state["unsent"] = text[-3500:]
    monitor.save_state(state_path, state)
    return sent


async def monitor_loop(state_path: Path, outbox: "Outbox | None" = None) -> None:
    log.info("Мониторинг redline включён, состояние: %s", state_path)
    while True:
        try:
            tz = await outbox.settings.tz() if outbox is not None else None  # пояс владельца
            await monitor_tick(state_path, outbox=outbox, tz=tz)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 — цикл не должен умирать из-за одной ошибки
            log.exception("Ошибка фоновой задачи мониторинга")
        await asyncio.sleep(TICK_SEC)
