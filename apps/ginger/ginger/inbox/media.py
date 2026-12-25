"""Скачивание файлов из Telegram.

Ошибки делятся на три вида, от них зависит поведение очереди:
- FileTooBig — больше лимита (облачный Bot API — 20 МБ, локальный — из .env): не скачиваем, пометка;
- TransientError — сеть/временный сбой: повторим позже, сообщение ждёт в processing;
- PermanentError — Telegram отказал по существу (например, файл недоступен): пометка «не удалось скачать».
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
from pathlib import Path
from typing import Protocol

import aiohttp
from aiogram import Bot
from aiogram.exceptions import TelegramBadRequest, TelegramNetworkError, TelegramRetryAfter, TelegramServerError


log = logging.getLogger(__name__)


class FileTooBig(Exception):
    pass


class TransientError(Exception):
    pass


class PermanentError(Exception):
    pass


class Downloader(Protocol):
    async def download(self, file_id: str, dest: Path) -> None:
        """Скачать файл в dest. Бросает FileTooBig / TransientError / PermanentError."""


class TelegramDownloader:
    """Скачивание через Bot API: getFile → загрузка по file_path.

    С локальным сервером (--local) getFile возвращает абсолютный путь к файлу на диске
    сервера, и aiogram (is_local=True) копирует файл с диска, а не по HTTP.
    """

    def __init__(self, bot: Bot, max_bytes: int) -> None:
        self.bot = bot
        self.max_bytes = max_bytes

    async def download(self, file_id: str, dest: Path) -> None:
        try:
            tg_file = await self.bot.get_file(file_id)
            if tg_file.file_size and tg_file.file_size > self.max_bytes:
                raise FileTooBig()
            if not tg_file.file_path:
                raise PermanentError("Telegram не вернул путь к файлу")
            await self.bot.download_file(tg_file.file_path, destination=dest)
        except TelegramBadRequest as exc:
            # На файлы больше 20 МБ getFile отвечает ошибкой «file is too big»
            if "too big" in str(exc).lower():
                raise FileTooBig() from exc
            raise PermanentError(type(exc).__name__) from exc
        except (TelegramNetworkError, TelegramServerError, TelegramRetryAfter,
                aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise TransientError(type(exc).__name__) from exc


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


async def download_to(downloader: Downloader, file_id: str, dest: Path, max_bytes: int) -> tuple[int, str]:
    """Скачать во временный файл рядом и переименовать — недокачанный файл не останется под чистовым именем.

    Возвращает (размер, sha256).
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    try:
        await downloader.download(file_id, tmp)
        size = tmp.stat().st_size
        if size > max_bytes:
            raise FileTooBig()
        digest = await asyncio.to_thread(sha256_of, tmp)
        os.replace(tmp, dest)
        return size, digest
    finally:
        if tmp.exists():
            tmp.unlink()
