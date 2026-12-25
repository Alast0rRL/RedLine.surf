"""Ответы и уведомления владельцу через Telegram."""
from __future__ import annotations

import logging
import aiosqlite
from aiogram import Bot
from aiogram.types import ReactionTypeEmoji

from ginger.inbox import queue
from ginger.settings_repo import Settings

log = logging.getLogger(__name__)

# Реакция «принято». 👌 входит в список эмодзи, разрешённых для реакций ботов
# (Bot API, ReactionTypeEmoji; aiogram/types/reaction_type_emoji.py)
ACK_EMOJI = "👌"
# deleteMessages принимает не больше 100 id за раз (Bot API, #deletemessages)
DELETE_BATCH = 100


class TelegramNotifier:
    def __init__(self, bot: Bot, settings: Settings, db: aiosqlite.Connection) -> None:
        self.bot = bot
        self.settings = settings
        self.db = db

    async def accepted(self, chat_id: int, message_id: int) -> None:
        """Подтверждение приёма — реакция 👌 на само сообщение (SPEC 7.1); «off» — ничего.
        Реакция исчезает вместе с сообщением, когда его удаляют после доставки, — чат остаётся чистым."""
        if await self.settings.ack_mode() == "reaction":
            await self.bot.set_message_reaction(chat_id, message_id, [ReactionTypeEmoji(emoji=ACK_EMOJI)])

    async def delivered(self, inbox_ids: list[int]) -> None:
        """Заметки попали в Obsidian — удалить их исходные сообщения из чата (решение владельца
        01.11.2026, SPEC 7.1: чат должен оставаться чистым).

        Факты Bot API (https://core.telegram.org/bots/api#deletemessage, #deletemessages,
        Bot API 10.3): бот может удалять входящие сообщения в личном чате; только сообщения
        моложе 48 часов; deleteMessages принимает 1–100 id, ненайденные пропускает.
        Ошибка удаления (например, сообщению больше 48 часов) не мешает доставке — пишем в лог.
        Уведомления бота (файл не скачан и т. п.) не трогаем: они важны владельцу.
        """
        by_chat = await queue.tg_messages_of(self.db, inbox_ids)
        for chat_id, message_ids in by_chat.items():
            for start in range(0, len(message_ids), DELETE_BATCH):
                batch = message_ids[start:start + DELETE_BATCH]
                try:
                    await self.bot.delete_messages(chat_id, batch)
                except Exception as exc:  # noqa: BLE001 — удаление не критично
                    log.warning("Не удалось удалить из чата доставленные сообщения (%s шт.): %s",
                                len(batch), type(exc).__name__)

    async def too_large(self, chat_id: int, message_id: int, names: list[str], limit_bytes: int) -> None:
        listed = ", ".join(f"«{n}»" for n in names)
        mb = limit_bytes // (1024 * 1024)
        why = ("ограничение Telegram для ботов; снимается локальным сервером Bot API, см. README"
               if mb <= 20 else "лимит MAX_DOWNLOAD_MB в настройках сервера")
        await self.bot.send_message(
            chat_id,
            f"⚠️ Файл {listed} больше {mb} МБ — не скачан ({why}). "
            "Заметка сохранена с пометкой, сам файл остался в Telegram.",
            reply_to_message_id=message_id,
        )

    async def download_failed(self, chat_id: int, message_id: int, names: list[str]) -> None:
        listed = ", ".join(f"«{n}»" for n in names)
        await self.bot.send_message(
            chat_id,
            f"⚠️ Не удалось скачать {listed} — долго не было связи с Telegram. Заметка сохранена "
            "с пометкой; если файл нужен, перешлите сообщение ещё раз.",
            reply_to_message_id=message_id,
        )
