"""Клиент OpenAI-совместимого сервера моделей (SPEC 5.3): Ollama или FreeToken.

Запрос — POST {LLM_BASE_URL}/chat/completions (LLM_BASE_URL уже включает /v1, например
http://127.0.0.1:11434/v1 для Ollama). Факты об Ollama — https://docs.ollama.com/api/openai-compatibility
(проверено 01.11.2026): эндпоинт /v1/chat/completions поддерживает поля response_format и
reasoning_effort («reasoning_effort ... control model thinking»); структурированный ответ по
JSON-схеме описан в https://docs.ollama.com/capabilities/structured-outputs, там же совет
дублировать схему в тексте запроса. Как FreeToken понимает response_format — не проверено
(SPEC 16 п. 2), поэтому ответ всегда проверяется у нас, а схема дублируется в подсказке.

Правила SPEC 5.3: ответ — строго JSON по схеме с проверкой; при невалидном ответе — до 2 повторов,
затем вызывающий код переходит на запасной разбор. Если сервер недоступен — LLMUnavailable.
"""
from __future__ import annotations

import base64
import json
import logging
import re
from typing import Any, TypeVar

import aiohttp
from pydantic import BaseModel, ValidationError

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)
RETRIES = 2  # повторы при невалидном ответе (SPEC 5.3)
MAX_RESPONSE = 1024 * 1024  # ответ про одну порцию — килобайты; больше 1 МБ — что-то не то
# Модель иногда заворачивает JSON в ```json ... ``` или добавляет текст вокруг
_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)```", re.DOTALL)
# Рассуждения «думающих» моделей (qwen3 и т. п.) могут прийти прямо в тексте ответа
_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL)


class LLMUnavailable(Exception):
    """Сервер моделей недоступен (нет связи, таймаут, ошибка 5xx) или не настроен."""


def extract_json(content: str) -> Any:
    """Достать JSON из текста ответа модели. Ошибка — ValueError."""
    text = _THINK_RE.sub("", content).strip()
    m = _FENCE_RE.search(text)
    if m:
        text = m.group(1).strip()
    if not text.startswith(("{", "[")):
        start = text.find("{")
        end = text.rfind("}")
        if start == -1 or end <= start:
            raise ValueError("в ответе нет JSON")
        text = text[start:end + 1]
    return json.loads(text)


class LLMClient:
    def __init__(self, base_url: str, model: str, api_key: str = "", timeout_sec: float = 60,
                 reasoning_effort: str = "") -> None:
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.api_key = api_key
        self.timeout = aiohttp.ClientTimeout(total=timeout_sec)
        self.reasoning_effort = reasoning_effort
        self._session: aiohttp.ClientSession | None = None
        # Сервер не понимает response_format (FreeToken отвечает 400: «json_object/json_schema is not
        # supported (no constrained decoding)», проверено 01.11.2026) — запоминаем и больше не шлём
        self._schema_supported = True

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.model)

    async def close(self) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def _post(self, body: dict) -> str:
        if self._session is None:
            self._session = aiohttp.ClientSession(timeout=self.timeout)
        headers = {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}
        try:
            # allow_redirects=False: ключ и текст владельца не должны уйти на другой адрес
            async with self._session.post(f"{self.base_url}/chat/completions", json=body, headers=headers,
                                          allow_redirects=False) as resp:
                if resp.status >= 500 or resp.status in (404, 408, 429) or 300 <= resp.status < 400:
                    raise LLMUnavailable(f"HTTP {resp.status}")
                if resp.status >= 400:
                    # 400 и т. п. — сервер не понял запрос (например, не знает response_format).
                    # Это не «недоступен», а «ответ негодный»: даём шанс повтору без схемы.
                    raise ValueError(f"HTTP {resp.status}")
                raw = await resp.content.read(MAX_RESPONSE + 1)
                if len(raw) > MAX_RESPONSE:
                    raise ValueError("слишком длинный ответ")
                data = json.loads(raw)
        except (aiohttp.ClientError, TimeoutError) as exc:
            raise LLMUnavailable(type(exc).__name__) from exc
        try:
            return data["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, TypeError) as exc:
            raise ValueError("неожиданный формат ответа") from exc

    async def ask_json(self, system: str, user: str, model_cls: type[T],
                       image: bytes | None = None, image_mime: str = "image/jpeg") -> T | None:
        """Спросить модель и получить объект model_cls. None — ответ негодный и после повторов.

        image — картинка для модели с «зрением» (фото еды, этап 4). Передаётся в стандартном виде
        OpenAI: часть сообщения {"type": "image_url", "image_url": {"url": "data:...;base64,..."}}.
        Ollama понимает только base64, не ссылки (docs/api/openai-compatibility.mdx в репозитории
        ollama/ollama: «Base64 encoded image» — да, «Image URL» — нет; проверено 03.11.2026), и
        принимает image_url и строкой, и объектом с url (openai/openai.go, разбор "image_url").

        Первая попытка — со схемой в response_format; если сервер её не принял (HTTP 400),
        следующие — без неё, только со схемой в тексте подсказки.
        """
        if not self.configured:
            raise LLMUnavailable("модель не настроена (LLM_BASE_URL, LLM_TEXT_MODEL)")
        schema = model_cls.model_json_schema()
        # Пример ответа понятнее модели, чем JSON-схема: Qwen3 на FreeToken в ответ на схему в тексте
        # возвращал саму схему (проверено 01.11.2026). Пример задаётся у класса ответа (JSON_EXAMPLE)
        example = getattr(model_cls, "JSON_EXAMPLE", None)
        if example:
            system_full = f"{system}\n\nОтвечай ТОЛЬКО одним JSON-объектом, без пояснений, в таком виде:\n{example}"
        else:
            system_full = (f"{system}\n\nОтвечай ТОЛЬКО JSON по этой схеме, без пояснений:\n"
                           f"{json.dumps(schema, ensure_ascii=False)}")
        use_schema = self._schema_supported
        user_content: Any = user
        if image is not None:
            data_url = f"data:{image_mime};base64,{base64.b64encode(image).decode('ascii')}"
            user_content = [{"type": "text", "text": user},
                            {"type": "image_url", "image_url": {"url": data_url}}]
        for attempt in range(1 + RETRIES):
            body: dict[str, Any] = {
                "model": self.model,
                "temperature": 0,
                "messages": [{"role": "system", "content": system_full}, {"role": "user", "content": user_content}],
            }
            if use_schema:
                body["response_format"] = {"type": "json_schema", "json_schema": {
                    "name": model_cls.__name__, "schema": schema}}
            if self.reasoning_effort:
                body["reasoning_effort"] = self.reasoning_effort
            try:
                content = await self._post(body)
                return model_cls.model_validate(extract_json(content))
            except ValueError as exc:  # ValidationError — тоже ValueError
                if isinstance(exc, ValidationError):
                    reason = "ответ не по схеме"
                else:
                    reason = str(exc)
                    if reason.startswith("HTTP 4") and use_schema:
                        use_schema = self._schema_supported = False
                log.warning("Модель: негодный ответ (попытка %s): %s", attempt + 1, reason)
        return None
