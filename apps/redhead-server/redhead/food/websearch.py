"""Поиск сведений о пищевой ценности через Tavily Search API (решение владельца 18.11.2026).

Зачем: OFF по-русски не работает (503 для ботов, пустой поиск по «горячая штучка»), поэтому
неизвестный или неточно найденный в базе продукт ищем обычным веб-поиском, а КБЖУ из найденных
фрагментов достаёт уже существующая модель (JSON-ответ через тот же ask_json, что и оценка еды).

Факты проверены по официальной документации 18.11.2026:
* https://docs.tavily.com/documentation/api-reference/endpoint/search — POST https://api.tavily.com/search,
  заголовок Authorization: Bearer <key>, тело {query, max_results <= 20, search_depth: basic (1 кредит),
  include_answer: basic, topic: general, country, language}; country только при topic=general и лишь
  повышает приоритет результатов, language — ISO 639-1 (например ru), тоже boosting;
  ответ {answer?, results:[{title, url, content, score}]}; ошибки 401 (плохой ключ), 429 (лимит,
  заголовок Retry-After), 432 (лимит плана);
* https://docs.tavily.com/documentation/api-credits — бесплатный план Researcher: 1000 кредитов
  в месяц без банковской карты; basic-поиск стоит 1 кредит.

Ключа нет — поиск не вызывается вовсе. Любая ошибка сети/ответа даёт None и не роняет бота.
Успешные и пустые ответы кэшируются в памяти по нормализованному запросу (лимит — чтобы память
не росла бесконечно у долгоживущего процесса).
"""
from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

import aiohttp

from redhead.food.textnorm import norm

log = logging.getLogger(__name__)

TAVILY_URL = "https://api.tavily.com/search"
TIMEOUT_SEC = 10
MAX_CACHE = 200
MAX_RESULTS = 5
SEARCH_DEPTH = "basic"  # 1 кредит за запрос (docs: advanced стоит 2)
COUNTRY = "russia"      # только для topic=general; усиливает российские источники, не фильтрует
LANGUAGE = "ru"         # ISO 639-1; boosts, не жёсткий фильтр

# Заглушка HTTP в тестах получает готовое тело запроса и заголовки — настоящая сеть не нужна.
Fetcher = Callable[[dict[str, Any], dict[str, str]], Awaitable[Any]]


@dataclass(frozen=True)
class WebSource:
    """Один фрагмент выдачи: домен (для подписи владельцу) и текст заголовка с описанием."""
    domain: str
    text: str


@dataclass(frozen=True)
class WebEvidence:
    """Что вернул поиск: краткий ответ Tavily и фрагменты страниц."""
    answer: str
    sources: tuple[WebSource, ...]


def domain_of(url: Any) -> str:
    """Голый домен без www: «https://shop.ru/x» → «shop.ru»."""
    if not isinstance(url, str):
        return ""
    try:
        host = (urlparse(url).hostname or "").lower()
    except ValueError:
        return ""
    return host[4:] if host.startswith("www.") else host


def parse_response(payload: Any) -> WebEvidence | None:
    """Разбор JSON ответа Tavily. None — ответ пустой или непохож на выдачу."""
    if not isinstance(payload, dict):
        return None
    answer = payload.get("answer")
    answer = answer.strip() if isinstance(answer, str) else ""
    sources: list[WebSource] = []
    results = payload.get("results")
    if isinstance(results, list):
        for item in results[:MAX_RESULTS]:
            if not isinstance(item, dict):
                continue
            title, content = item.get("title"), item.get("content")
            parts = [p.strip() for p in (title, content) if isinstance(p, str) and p.strip()]
            domain = domain_of(item.get("url"))
            if parts or domain:
                # Фрагменты длиннее 1500 символов модели не нужны: экономит контекст и деньги
                sources.append(WebSource(domain, " ".join(parts)[:1500]))
    if not answer and not sources:
        return None
    return WebEvidence(answer, tuple(sources))


class WebSearchClient:
    """Асинхронный клиент Tavily: поиск, разбор ответа, кэш. Ошибки сети → None."""

    def __init__(self, api_key: str = "", fetch: Fetcher | None = None, url: str = TAVILY_URL) -> None:
        self.url = url
        self._api_key = api_key
        self._fetch = fetch or self._http_fetch
        self._session: aiohttp.ClientSession | None = None
        self._cache: dict[str, WebEvidence | None] = {}

    @property
    def configured(self) -> bool:
        return bool(self._api_key)

    async def _http_fetch(self, body: dict[str, Any], headers: dict[str, str]) -> Any:
        if self._session is None or self._session.closed:
            self._session = aiohttp.ClientSession(
                headers=headers, timeout=aiohttp.ClientTimeout(total=TIMEOUT_SEC))
        async with self._session.post(self.url, json=body, allow_redirects=False) as resp:
            if resp.status in (401, 429, 432) or resp.status >= 500:
                # Ключ, лимит запросов или лимит плана — всё это не ошибка порции, а «поиска нет»
                retry = resp.headers.get("Retry-After", "")
                log.warning("Tavily: HTTP %s%s", resp.status, f", Retry-After {retry}" if retry else "")
                return None
            resp.raise_for_status()
            # Tavily обычно отдаёт application/json, но Content-Type не доверяем — как и в других клиентах
            return await resp.json(content_type=None)

    async def close(self) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def search(self, query: str) -> WebEvidence | None:
        """Найти фрагменты по запросу. Нет ключа/связи/годного ответа — None, исключений наружу нет."""
        key = norm(query)
        if not key or not self.configured:
            return None
        if key in self._cache:
            return self._cache[key]
        body = {"query": query, "max_results": MAX_RESULTS, "search_depth": SEARCH_DEPTH,
                "include_answer": "basic", "topic": "general", "country": COUNTRY, "language": LANGUAGE}
        headers = {"Authorization": f"Bearer {self._api_key}"}
        try:
            payload = await self._fetch(body, headers)
            result = parse_response(payload)
        except (aiohttp.ClientError, TimeoutError, OSError, ValueError, TypeError) as exc:
            log.warning("Tavily недоступен для «%s»: %s", key, type(exc).__name__)
            result = None
        if len(self._cache) >= MAX_CACHE:
            self._cache.clear()
        self._cache[key] = result
        return result
