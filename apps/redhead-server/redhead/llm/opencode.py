"""Клиент модели через OpenCode (`opencode serve`) на этом же сервере (SPEC 5.3, решение 09.11.2026).

Зачем отдельный клиент. У OpenCode свой REST-API, не OpenAI-совместимый. Бесплатные модели
(Big Pickle) работают только через сам OpenCode: прямые запросы к его облаку из других программ
бесплатный тариф не пропускает.

Факты проверены на сервере владельца, OpenCode 1.18.29, 09.11.2026 (OpenAPI-описание
по адресу GET /doc; https://opencode.ai/docs/server/):
- POST /session {title, permission} — создать сессию; правила доступа задаются прямо в ней;
- POST /session/{id}/message {model: {providerID, modelID}, system, parts} — отправить сообщение
  и ждать ответа; ответ {info, parts}, ошибка модели — в info.error, текст — в частях type=text;
- GET /permission — ждущие запросы разрешений {id, sessionID, permission, ...};
  POST /permission/{id}/reply {reply: "reject", message} — отказать;
- POST /session/{id}/abort — прервать; DELETE /session/{id} — удалить;
- вход — HTTP Basic, пользователь «opencode», пароль из OPENCODE_SERVER_PASSWORD.

Безопасность. Модель в OpenCode — агент с инструментами (чтение и правка файлов, команды).
Выключить инструменты нельзя: с урезанным набором бесплатный тариф отвечает «Free usage limit
reached» (проверено 09.11.2026). Поэтому сессия создаётся с правилом «спрашивать на всё»
(action=ask), а Мари на каждый такой запрос отвечает отказом: модель может только ответить
текстом. Проба 09.11.2026: попытка прочитать файл и выполнить `ls` встала на паузу, после отказа
модель ответила «не могу выполнить». Второй слой — AGENTS.md с запретом в рабочей папке службы,
третий — отдельный пользователь без прав (deploy/mari-opencode.service).
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
from typing import Any, TypeVar

import aiohttp
from pydantic import BaseModel, ValidationError

from redhead.llm.client import MAX_RESPONSE, RETRIES, LLMUnavailable, extract_json

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)
# Правило сессии: любое действие (любой инструмент, любой путь) — только с разрешения
ASK_ALL = [{"permission": "*", "pattern": "*", "action": "ask"}]
PERMISSION_POLL_SEC = 0.5  # как часто проверять, не просит ли модель разрешения
REJECT_MESSAGE = "Действия запрещены. Ответь только текстом."
LIMIT_POLL_SEC = 1.0       # как часто смотреть, не упёрлась ли сессия в бесплатный лимит
LIMIT_RETRY_SEC = 15 * 60  # после лимита столько не спрашиваем модель вовсе (или до срока от OpenCode, если он ближе)
CANCEL_CLEANUP_SEC = 3     # предел на abort+delete после внешней отмены (shield)


class OpenCodeClient:
    """Тот же интерфейс, что у LLMClient (configured, ask_json, close) — FoodEstimator не видит разницы."""

    def __init__(self, base_url: str, model: str, password: str = "", timeout_sec: float = 60,
                 username: str = "opencode") -> None:
        self.base_url = base_url.rstrip("/")
        # «opencode/big-pickle» → поставщик «opencode», модель «big-pickle»
        self.model = model
        provider, _, model_id = model.partition("/")
        self._model_ref = {"providerID": provider, "modelID": model_id}
        self.timeout_sec = timeout_sec
        # Заголовок HTTP Basic собираем сами: BasicAuth в новых aiohttp помечен устаревшим
        self._headers = ({"Authorization": "Basic " + base64.b64encode(
            f"{username}:{password}".encode()).decode("ascii")} if password else {})
        self._session: aiohttp.ClientSession | None = None
        self._limited_until = 0.0  # time.time(): до этого времени лимит исчерпан

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self._model_ref["providerID"] and self._model_ref["modelID"])

    async def close(self) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    # ------------------------------------------------------------------ HTTP
    async def _call(self, method: str, path: str, body: Any = None, timeout: float = 15) -> Any:
        """Запрос к OpenCode. Нет связи, 401, 5xx — LLMUnavailable; 4xx — ValueError (запрос не понят)."""
        if self._session is None:
            self._session = aiohttp.ClientSession(headers=self._headers)
        try:
            # allow_redirects=False: пароль и текст владельца не должны уйти на другой адрес
            async with self._session.request(method, f"{self.base_url}{path}", json=body,
                                             timeout=aiohttp.ClientTimeout(total=timeout),
                                             allow_redirects=False) as resp:
                if resp.status in (401, 403):
                    raise LLMUnavailable(f"OpenCode: HTTP {resp.status} (неверный OPENCODE_PASSWORD?)")
                if resp.status >= 500 or resp.status in (404, 408, 429) or 300 <= resp.status < 400:
                    raise LLMUnavailable(f"OpenCode: HTTP {resp.status}")
                if resp.status >= 400:
                    raise ValueError(f"HTTP {resp.status}")
                raw = await resp.content.read(MAX_RESPONSE + 1)
        except (aiohttp.ClientError, TimeoutError) as exc:
            raise LLMUnavailable(f"OpenCode: {type(exc).__name__}") from exc
        if len(raw) > MAX_RESPONSE:
            raise ValueError("слишком длинный ответ")
        return json.loads(raw) if raw.strip() else None

    async def _reject_permissions(self, session_id: str) -> int:
        """Отказывать на все запросы разрешений нашей сессии, пока задача не отменена.
        Возвращает число отказов (для лога)."""
        rejected = 0
        try:
            while True:
                try:
                    pending = await self._call("GET", "/permission") or []
                    for req in pending:
                        if isinstance(req, dict) and req.get("sessionID") == session_id:
                            await self._call("POST", f"/permission/{req['id']}/reply",
                                             {"reply": "reject", "message": REJECT_MESSAGE})
                            rejected += 1
                            log.warning("OpenCode: модель просила «%s» — отказано", req.get("permission"))
                except (LLMUnavailable, ValueError, KeyError) as exc:
                    log.debug("OpenCode: проверка разрешений не удалась: %s", exc)
                await asyncio.sleep(PERMISSION_POLL_SEC)
        except asyncio.CancelledError:
            return rejected

    async def _limit_hit(self, session_id: str) -> str:
        """Дождаться, пока OpenCode упрётся в лимит. При лимите он молча повторяет запрос часами, а причина видна
        только в GET /session/status: {id: {type: "retry", message, action: {reason}, next (мс)}} (31.12.2026)."""
        while True:
            await asyncio.sleep(LIMIT_POLL_SEC)
            try:
                state = (await self._call("GET", "/session/status", timeout=5) or {}).get(session_id) or {}
                action = state.get("action") or {}
                message = str(state.get("message") or "")
                if state.get("type") == "retry" and (action.get("reason") == "free_tier_limit"
                                                     or "free usage" in message.casefold()):
                    until = time.time() + LIMIT_RETRY_SEC
                    if isinstance(state.get("next"), (int, float)):
                        until = min(until, max(state["next"] / 1000, time.time() + 5))
                    self._limited_until = until
                    return message
            except (LLMUnavailable, ValueError, AttributeError, TypeError) as exc:
                log.debug("OpenCode: состояние сессии не прочитано: %s", exc)

    # ------------------------------------------------------------------ один запрос
    async def _ask_once(self, system: str, parts: list[dict]) -> str:
        """Новая сессия → сообщение → текст ответа. Сессия удаляется в любом случае."""
        if time.time() < self._limited_until:
            raise LLMUnavailable("OpenCode: бесплатный лимит исчерпан")
        created = await self._call("POST", "/session", {"title": "mari", "permission": ASK_ALL})
        try:
            session_id = created["id"]
        except (KeyError, TypeError) as exc:
            raise ValueError("OpenCode не создал сессию") from exc
        guard = asyncio.create_task(self._reject_permissions(session_id))
        watch = asyncio.create_task(self._limit_hit(session_id))
        ask: asyncio.Task | None = None
        cancelled = False
        try:
            body = {"model": self._model_ref, "system": system, "parts": parts}
            try:
                ask = asyncio.create_task(self._call("POST", f"/session/{session_id}/message", body,
                                                     timeout=self.timeout_sec))
                await asyncio.wait({ask, watch}, return_when=asyncio.FIRST_COMPLETED)
                if not ask.done():
                    raise LLMUnavailable(f"OpenCode: лимит исчерпан: {watch.result()[:100]}")
                reply = ask.result()
            except LLMUnavailable:
                # Таймаут: OpenCode мог застрять в повторах (так он ведёт себя на «Free usage limit»)
                await self._safe("POST", f"/session/{session_id}/abort")
                raise
        except asyncio.CancelledError:
            cancelled = True  # внешний wait_for из greeting.ask_greeting отменил запрос
            raise
        finally:
            extra = [t for t in (guard, watch, ask) if t is not None]
            for t in extra:
                t.cancel()
            await asyncio.gather(*extra, return_exceptions=True)
            if cancelled:
                await self._cleanup_after_cancel(session_id)
            else:
                await self._safe("DELETE", f"/session/{session_id}")
        return self._reply_text(reply)

    async def _safe(self, method: str, path: str) -> None:
        """Служебный запрос, ошибка которого не важна (прервать, удалить сессию)."""
        try:
            await self._call(method, path, timeout=5)
        except (LLMUnavailable, ValueError):
            pass

    @staticmethod
    def _consume_task(task: asyncio.Task[None]) -> None:
        """Собрать исключение фоновой уборки, чтобы asyncio не ругался на «не прочитанный» результат."""
        if not task.cancelled():
            task.exception()

    async def _cleanup_after_cancel(self, session_id: str) -> None:
        """После отмены message сначала abort, потом delete; оба — под shield и с коротким таймаутом."""
        steps = (("POST", f"/session/{session_id}/abort"), ("DELETE", f"/session/{session_id}"))
        for method, path in steps:
            task = asyncio.create_task(self._safe(method, path))
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=CANCEL_CLEANUP_SEC)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                task.add_done_callback(self._consume_task)  # лучший вариант — не мешаем отмене
            except Exception:  # noqa: BLE001 — уборка не должна менять исходную отмену
                pass

    @staticmethod
    def _reply_text(reply: Any) -> str:
        """Текст ответа модели. Ошибка модели (лимит, сбой поставщика) — LLMUnavailable."""
        if not isinstance(reply, dict) or not isinstance(reply.get("info"), dict):
            raise ValueError("неожиданный формат ответа")
        error = reply["info"].get("error")
        if error:
            data = error.get("data") if isinstance(error, dict) else None
            message = (data or {}).get("message", "") if isinstance(data, dict) else ""
            name = error.get("name", "ошибка") if isinstance(error, dict) else "ошибка"
            raise LLMUnavailable(f"OpenCode: {name}: {str(message)[:200]}")
        texts = [p.get("text", "") for p in reply.get("parts") or []
                 if isinstance(p, dict) and p.get("type") == "text" and not p.get("synthetic")]
        return "\n".join(t for t in texts if t)

    # ------------------------------------------------------------------ свободный текст
    async def ask_text(self, system: str, user: str) -> str | None:
        """Ответ Big Pickle произвольным текстом (утреннее приветствие). Ошибка/пусто → None.

        Та же защита от инструментов: _ask_once создаёт сессию с action=ask и отказывает на запросы
        разрешений. Повторов нет: приветствие без модели не должно задерживать утро.
        """
        if not self.configured:
            return None
        try:
            text = (await self._ask_once(system, [{"type": "text", "text": user}])).strip()
        except (LLMUnavailable, ValueError) as exc:
            log.warning("OpenCode: приветствие не получено: %s", exc)
            return None
        return text or None

    # ------------------------------------------------------------------ как у LLMClient
    async def ask_json(self, system: str, user: str, model_cls: type[T],
                       image: bytes | None = None, image_mime: str = "image/jpeg") -> T | None:
        """Спросить модель и получить объект model_cls. None — ответ негодный и после повторов
        (SPEC 5.3: до 2 повторов). LLMUnavailable — OpenCode недоступен или модель вернула ошибку."""
        if not self.configured:
            raise LLMUnavailable("OpenCode не настроен (OPENCODE_URL, OPENCODE_MODEL)")
        # Пример ответа понятнее модели, чем JSON-схема (см. LLMClient.ask_json)
        example = getattr(model_cls, "JSON_EXAMPLE", None)
        if example:
            system_full = f"{system}\n\nОтвечай ТОЛЬКО одним JSON-объектом, без пояснений, в таком виде:\n{example}"
        else:
            system_full = (f"{system}\n\nОтвечай ТОЛЬКО JSON по этой схеме, без пояснений:\n"
                           f"{json.dumps(model_cls.model_json_schema(), ensure_ascii=False)}")
        parts: list[dict] = [{"type": "text", "text": user}]
        if image is not None:
            # Картинка — частью сообщения, data-URL (схема FilePartInput: type, mime, url)
            data_url = f"data:{image_mime};base64,{base64.b64encode(image).decode('ascii')}"
            parts.append({"type": "file", "mime": image_mime, "url": data_url})
        for attempt in range(1 + RETRIES):
            try:
                content = await self._ask_once(system_full, parts)
                return model_cls.model_validate(extract_json(content))
            except ValueError as exc:  # ValidationError — тоже ValueError
                reason = "ответ не по схеме" if isinstance(exc, ValidationError) else str(exc)
                log.warning("OpenCode: негодный ответ (попытка %s): %s", attempt + 1, reason)
        return None
