"""Логирование.

Правило проекта: тексты сообщений владельца в лог не пишутся (на любом уровне) —
только ID, типы и размеры. Логи идут в stdout, на сервере их собирает journald.
"""
from __future__ import annotations

import logging
import sys


def setup_logging(level: str = "INFO") -> None:
    logging.basicConfig(
        level=getattr(logging, level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stdout,
        force=True,
    )
    # Журнал доступа aiohttp пишет пути и IP, но не заголовки (токен не попадает); приглушаем до WARNING.
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
