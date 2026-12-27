"""Сборка бота: Bot, Dispatcher, обработчики."""
from __future__ import annotations

import logging

from aiogram import Bot, Dispatcher, Router
from aiogram.client.default import DefaultBotProperties
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.client.telegram import TelegramAPIServer
from aiogram.filters import Command, CommandStart
from aiogram.types import ErrorEvent, Message

from ginger.access import AccessMiddleware
from ginger.inbox.service import InboxService
from ginger.mari import Mari, mari_router

log = logging.getLogger(__name__)

HELP_TEXT = "Присылай что угодно: текст, фото, видео, голосовые — сохраню в Obsidian."


def create_bot(token: str, api_base: str = "", is_local: bool = False) -> Bot:
    """api_base пусто — api.telegram.org; is_local — сервер с --local, файлы читаются с диска."""
    session = (
        AiohttpSession(api=TelegramAPIServer.from_base(api_base, is_local=is_local))
        if api_base else AiohttpSession()
    )
    return Bot(token=token, session=session, default=DefaultBotProperties(parse_mode=None))


async def cmd_help(message: Message) -> None:
    await message.answer(HELP_TEXT)


async def to_obsidian(message: Message, inbox: InboxService) -> None:
    await inbox.accept(message)


async def on_error(event: ErrorEvent) -> bool:
    # Только тип ошибки: трассировка может содержать фрагменты текста сообщений или токен
    log.error("Ошибка обработки апдейта %s: %s", event.update.update_id, type(event.exception).__name__)
    return True


def create_dispatcher(allowed_ids: list[int], inbox: InboxService, mari: Mari | None = None) -> Dispatcher:
    dp = Dispatcher(inbox=inbox)
    dp.update.outer_middleware(AccessMiddleware(allowed_ids))
    dp.errors.register(on_error)
    router = Router(name="ginger")
    if mari:  # без токена RedHead бот только складывает заметки
        dp.include_router(mari_router(mari))
    else:
        router.message.register(cmd_help, CommandStart())
        router.message.register(cmd_help, Command("help"))
    router.message.register(to_obsidian)
    dp.include_router(router)
    return dp
