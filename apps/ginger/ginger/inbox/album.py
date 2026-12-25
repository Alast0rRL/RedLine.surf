"""Сборка альбомов.

Альбом в Telegram приходит отдельными сообщениями с общим media_group_id, и признака
«это последний элемент» в Bot API нет (поле Message.media_group_id, aiogram/types/message.py).
Поэтому ждём album_wait_sec после ПОСЛЕДНЕГО пришедшего элемента: каждый новый элемент
перезапускает таймер. Когда таймер сработал — вызываем on_ready(chat_id, media_group_id).

Сами элементы к этому моменту уже лежат в БД (tg_updates), поэтому перезапуск бота
посреди ожидания ничего не теряет: при старте несобранные альбомы собираются заново.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

log = logging.getLogger(__name__)

ReadyCallback = Callable[[int, str], Awaitable[None]]


class AlbumCollector:
    def __init__(self, on_ready: ReadyCallback) -> None:
        self._on_ready = on_ready
        # Ключ — (chat_id, media_group_id); значение — задача-таймер этой группы
        self._timers: dict[tuple[int, str], asyncio.Task[None]] = {}

    def touch(self, chat_id: int, media_group_id: str, wait_sec: float) -> None:
        """Пришёл очередной элемент альбома: (пере)запустить таймер группы."""
        key = (chat_id, media_group_id)
        old = self._timers.get(key)
        if old is not None and not old.done():
            old.cancel()
        self._timers[key] = asyncio.create_task(self._fire_later(key, wait_sec))

    async def _fire_later(self, key: tuple[int, str], wait_sec: float) -> None:
        try:
            await asyncio.sleep(wait_sec)
        except asyncio.CancelledError:
            return  # пришёл новый элемент — ждём заново
        # Убираем таймер до вызова: если во время сборки придёт ещё элемент, он начнёт новую группу
        if self._timers.get(key) is asyncio.current_task():
            del self._timers[key]
        try:
            await self._on_ready(*key)
        except Exception as exc:  # noqa: BLE001
            # Без трассировки на ERROR: она может содержать фрагменты текста сообщений
            log.error("Ошибка сборки альбома (группа %s): %s", key[1], type(exc).__name__)
            log.debug("Подробности", exc_info=True)

    @property
    def pending(self) -> int:
        return len(self._timers)

    async def flush(self) -> None:
        """Немедленно собрать все ожидающие альбомы (при остановке бота и в тестах)."""
        keys = list(self._timers)
        for key in keys:
            task = self._timers.pop(key, None)
            if task is not None:
                task.cancel()
            await self._on_ready(*key)
