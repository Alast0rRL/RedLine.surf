"""Отправка push-уведомлений в Redline через Matrix push gateway (SPEC 0.36).

Факт API (спецификация Matrix push gateway):
https://spec.matrix.org/v1.11/push-gateway-api/#post_matrixpushv1notify
POST /_matrix/push/v1/notify с телом {"notification": {..., "devices":[...]}}.
Ответ {"rejected": [pushkey, ...]} — ключи, которые нужно забыть.
"""
from __future__ import annotations

import logging
from typing import Any, Callable

import aiohttp

from redhead.redline.feed import RedlineFeed

log = logging.getLogger(__name__)

# Короткий текст в push (на экране уведомления места мало), полный — в ленте
PUSH_TEXT_MAX = 300


class RedlinePusher:
    """Отправляет одно уведомление на все зарегистрированные устройства Redline."""

    def __init__(self, url: str, feed: RedlineFeed, bot_mxid: str,
                 session_factory: Callable[[], aiohttp.ClientSession] | None = None) -> None:
        self.url = url.rstrip("/")
        self.feed = feed
        self.bot_mxid = bot_mxid
        self._session_factory = session_factory or (lambda: aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=10)))
        self._session: aiohttp.ClientSession | None = None

    async def _get_session(self) -> aiohttp.ClientSession:
        if self._session is None or self._session.closed:
            self._session = self._session_factory()
        return self._session

    async def send(self, item_id: int, text: str, section: str | None = None,
                   trips: str | None = None) -> int:
        """Отправить push о записи ленты. Возвращает число устройств, которым отправили.

        section — раздел экрана RedHead, который откроет нажатие на уведомление (water, food, monitor, trip).
        trips — JSON-строка списка поездок (для section="trip").

        Ошибки не поднимаются наружу: уведомление не критичнее самой записи в ленте.
        """
        if not self.url:
            return 0
        try:
            devices = await self.feed.devices()
        except Exception as exc:  # noqa: BLE001
            log.warning("Redline push: не прочитать устройства: %s", type(exc).__name__)
            return 0
        if not devices:
            return 0

        payload: dict[str, Any] = {
            "notification": {
                "event_id": f"$mari-{item_id}",
                "room_id": "!mari:redline",
                "type": "surf.redline.mari",
                "sender": self.bot_mxid,
                "sender_display_name": "Мари",
                "room_name": "Мари",
                "content": {"msgtype": "m.notice", "body": text[:PUSH_TEXT_MAX],
                            **({"section": section} if section else {}),
                            **({"trips": trips} if trips is not None else {})},
                "prio": "high",
                "counts": {"unread": 1},
                "devices": [
                    {
                        "app_id": dev["app_id"],
                        "pushkey": dev["pushkey"],
                        "pushkey_ts": 0,
                        "data": dev.get("data") or {},
                    }
                    for dev in devices
                ],
            }
        }
        try:
            session = await self._get_session()
            async with session.post(self.url, json=payload, allow_redirects=False) as resp:
                data: Any = await resp.json(content_type=None)
        except Exception as exc:  # noqa: BLE001
            log.warning("Redline push: ошибка отправки: %s", type(exc).__name__)
            return 0

        # Шлюз сообщает, какие pushkey больше не действуют — удаляем, чтобы не слать зря
        if isinstance(data, dict):
            rejected = data.get("rejected")
            if isinstance(rejected, list):
                bad = [k for k in rejected if isinstance(k, str) and k]
                if bad:
                    try:
                        await self.feed.delete_devices(bad)
                    except Exception as exc:  # noqa: BLE001
                        log.warning("Redline push: не удалить отклонённые устройства: %s", type(exc).__name__)
        return len(devices)

    async def close(self) -> None:
        """Закрыть HTTP-сессию."""
        if self._session is not None and not self._session.closed:
            await self._session.close()
