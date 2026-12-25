"""Доступ только для разрешённых Telegram ID (SPEC 2, 11).

Middleware на уровне апдейта: всё от чужих ID и не из личного чата отбрасывается
до любых обработчиков. Чужим бот не отвечает; в лог пишется только ID (без текста).
"""
from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from aiogram import BaseMiddleware
from aiogram.types import TelegramObject

log = logging.getLogger(__name__)


class AccessMiddleware(BaseMiddleware):
    def __init__(self, allowed_ids: list[int]) -> None:
        self.allowed = frozenset(allowed_ids)

    async def __call__(
        self,
        handler: Callable[[TelegramObject, dict[str, Any]], Awaitable[Any]],
        event: TelegramObject,
        data: dict[str, Any],
    ) -> Any:
        user = data.get("event_from_user")
        chat = data.get("event_chat")
        if user is None or user.id not in self.allowed:
            log.info("Отклонён апдейт от чужого ID %s", user.id if user else "—")
            return None
        if chat is not None and chat.type != "private":
            log.info("Отклонён апдейт не из личного чата (%s)", chat.type)
            return None
        return await handler(event, data)

