"""Проверка Matrix access token через homeserver (SPEC 0.36).

Факт API (проверяется по спецификации Matrix): whoami
https://spec.matrix.org/v1.11/client-server-api/#get_matrixclientv3accountwhoami
GET /_matrix/client/v3/account/whoami с Authorization: Bearer <token> возвращает
200 {"user_id": "<MXID>"} для действительного токена. По нему принимаем только владельца.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from typing import Any, Callable

import aiohttp

log = logging.getLogger(__name__)

# Кэш: положительный ответ живёт дольше отрицательного, чтобы не дергать homeserver на каждый запрос
POS_TTL = 300.0
NEG_TTL = 30.0
MAX_CACHE = 64
MAX_TOKEN = 4096
DENIED_LOG_INTERVAL = 60.0


class MatrixAuth:
    """Проверка, что Matrix-токен принадлежит владельцу (owner_mxid)."""

    def __init__(self, homeserver_url: str, owner_mxid: str,
                 session_factory: Callable[[], aiohttp.ClientSession] | None = None,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.homeserver_url = homeserver_url.rstrip("/")
        self.owner_mxid = owner_mxid
        self._session_factory = session_factory or (lambda: aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=10)))
        self._session: aiohttp.ClientSession | None = None
        self._clock = clock
        # кэш по sha256(token): (допущен ли, срок годности по monotonic)
        self._cache: dict[str, tuple[bool, float]] = {}
        self._last_denied_log = -1e9
        # Блокировка на создание сессии, чтобы не плодить их при параллельных запросах
        self._session_lock = asyncio.Lock()

    def _cache_get(self, key: str) -> bool | None:
        item = self._cache.get(key)
        if item is None:
            return None
        ok, expires = item
        if expires <= self._clock():
            self._cache.pop(key, None)
            return None
        return ok

    def _cache_set(self, key: str, ok: bool) -> None:
        # Простой лимит размера: выкидываем самый старый по сроку
        if len(self._cache) >= MAX_CACHE and key not in self._cache:
            oldest = min(self._cache, key=lambda k: self._cache[k][1])
            self._cache.pop(oldest, None)
        ttl = POS_TTL if ok else NEG_TTL
        self._cache[key] = (ok, self._clock() + ttl)

    def _log_denied(self, reason: str) -> None:
        """Предупреждение об отказе не чаще раза в минуту (без токена)."""
        now = self._clock()
        if now - self._last_denied_log < DENIED_LOG_INTERVAL:
            return
        self._last_denied_log = now
        log.warning("Redline auth: отказ (%s)", reason)

    async def _get_session(self) -> aiohttp.ClientSession:
        async with self._session_lock:
            if self._session is None or self._session.closed:
                self._session = self._session_factory()
            return self._session

    async def check(self, token: str) -> bool:
        """True, только если токен принадлежит владельцу. Сетевые ошибки → False (не кэшируются)."""
        if not token or len(token) > MAX_TOKEN:
            return False
        key = hashlib.sha256(token.encode("utf-8")).hexdigest()
        cached = self._cache_get(key)
        if cached is not None:
            return cached

        url = f"{self.homeserver_url}/_matrix/client/v3/account/whoami"
        headers = {"Authorization": f"Bearer {token}"}
        try:
            session = await self._get_session()
            async with session.get(url, headers=headers, allow_redirects=False) as resp:
                if resp.status == 200:
                    data: Any = await resp.json(content_type=None)
                    user_id = data.get("user_id") if isinstance(data, dict) else None
                    ok = user_id == self.owner_mxid
                    if not ok:
                        self._log_denied("чужой пользователь" if user_id else "нет user_id")
                    self._cache_set(key, ok)
                    return ok
                # 401/403 и прочие ответы — осознанный отказ, можно закэшировать ненадолго
                self._log_denied(f"HTTP {resp.status}")
                self._cache_set(key, False)
                return False
        except Exception as exc:  # noqa: BLE001 — сеть/таймаут не должны ронять запрос
            # Ошибку сети НЕ кэшируем: homeserver мог быть временно недоступен
            self._log_denied(f"ошибка сети: {type(exc).__name__}")
            return False

    async def close(self) -> None:
        """Закрыть HTTP-сессию (вызывать при остановке приложения)."""
        if self._session is not None and not self._session.closed:
            await self._session.close()
