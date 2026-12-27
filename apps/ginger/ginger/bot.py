"""Сборка бота: Bot, Dispatcher, обработчики."""
from __future__ import annotations

import logging

from aiogram import Bot, Dispatcher, Router
from aiogram.client.default import DefaultBotProperties
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.client.telegram import TelegramAPIServer
from aiogram.filters import Command, CommandStart
from aiogram.types import ErrorEvent, Message, ReplyKeyboardRemove

from ginger.access import AccessMiddleware
from ginger.inbox.service import InboxService

log = logging.getLogger(__name__)

HELP_TEXT = "Присылай что угодно: текст, фото, видео, голосовые — сохраню в Obsidian."


def create_bot(token: str, api_base: str = "", is_local: bool = False) -> Bot:
    """api_base пусто — api.telegram.org; is_local — сервер с --local, файлы читаются с диска."""
    session = (
        AiohttpSession(api=TelegramAPIServer.from_base(api_base, is_local=is_local))
        if api_base else AiohttpSession()
    )
    return Bot(token=token, session=session, default=DefaultBotProperties(parse_mode=None))


# Команды и кнопки старого бота Мари: всё это теперь в RedHead, в приложении Redline.
# Значение — что там написать; в Obsidian такие сообщения не сохраняются.
MOVED = {
    "/today": "«итоги»", "📋 Итоги": "«итоги»",
    "/week": "«неделя»",
    "/food": "что съел, например «съел банан»", "🍽 Еда": "что съел, например «съел банан»",
    "/addfood": "«/addfood Название; ккал; Б; Ж; У»",
    "/water": "«выпил 300»", "💧 Вода": "«выпил 300»",
    "/reminders": "«напоминания»", "⏰ Напоминания": "«напоминания»",
    "/settings": "«настройки»", "⚙️ Настройки": "«настройки»",
    "/plan": "«план 08:00»",
    "/home": "«домой»",
    "/vahta": "«вахта»",
    "/tz": "«пояс +3»",
    "/city": "«город Москва»",
    "/hex": "«/hex»", "/sleep": "«/sleep 23:30 07:10»", "/workout": "«/workout сила 40»", "/med": "«/med»",
}


def command_of(message: Message) -> str | None:
    """Команда или кнопка, набранная самим владельцем. Пересланное и файлы — это заметки."""
    text = (message.text or "").strip()
    if not text or message.forward_origin:
        return None
    if text in MOVED:
        return text
    if not text.startswith("/"):
        return None
    name = text.split()[0].split("@")[0].lower()
    return None if name == "/note" else name


def moved_reply(command: str) -> str:
    where = MOVED.get(command)
    if where is None:
        return f"Такой команды нет. {HELP_TEXT}"
    return (f"Это переехало в RedHead (приложение Redline): напиши там {where}. "
            "Здесь я только сохраняю в Obsidian.")


async def cmd_help(message: Message) -> None:
    # заодно убираем клавиатуру старого бота
    await message.answer(HELP_TEXT, reply_markup=ReplyKeyboardRemove())


async def cmd_moved(message: Message, command: str) -> None:
    await message.answer(moved_reply(command), reply_markup=ReplyKeyboardRemove())


def moved_filter(message: Message) -> dict | bool:
    command = command_of(message)
    return {"command": command} if command else False


async def to_obsidian(message: Message, inbox: InboxService) -> None:
    await inbox.accept(message)


async def on_error(event: ErrorEvent) -> bool:
    # Только тип ошибки: трассировка может содержать фрагменты текста сообщений или токен
    log.error("Ошибка обработки апдейта %s: %s", event.update.update_id, type(event.exception).__name__)
    return True


def create_dispatcher(allowed_ids: list[int], inbox: InboxService) -> Dispatcher:
    dp = Dispatcher(inbox=inbox)
    dp.update.outer_middleware(AccessMiddleware(allowed_ids))
    dp.errors.register(on_error)
    router = Router(name="ginger")
    router.message.register(cmd_help, CommandStart())
    router.message.register(cmd_help, Command("help"))
    router.message.register(cmd_moved, moved_filter)
    router.message.register(to_obsidian)
    dp.include_router(router)
    return dp
