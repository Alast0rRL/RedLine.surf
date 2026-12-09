"""Google Tasks: только чтение задач владельца на сегодня и просроченных (SPEC «Утреннее приветствие»).

Почему OAuth-токен пользователя, а не сервисный аккаунт: сервисный аккаунт не видит личные задачи
человека. Токен — файл формата authorized_user (client_id, client_secret, refresh_token, token_uri),
его выдаёт tools/google_tasks_auth.py. Права — только tasks.readonly.

Факты по API проверены на официальных страницах 18.11.2026:
* обновление токена — https://developers.google.com/identity/protocols/oauth2/native-app ,
  раздел «Refresh an access token»: POST token_uri с grant_type=refresh_token, client_id,
  client_secret, refresh_token (x-www-form-urlencoded); ответ — access_token и expires_in;
* истечение refresh token — https://developers.google.com/identity/protocols/oauth2#expiration :
  у внешнего OAuth consent screen в статусе «Testing» refresh token живёт 7 дней (кроме scope
  name/email/profile). При invalid_grant владельцу нужно опубликовать приложение в Production
  и заново выполнить tools/google_tasks_auth.py;
* списки — https://developers.google.com/workspace/tasks/reference/rest/v1/tasklists/list :
  GET https://tasks.googleapis.com/tasks/v1/users/@me/lists ;
* задачи — https://developers.google.com/workspace/tasks/reference/rest/v1/tasks/list :
  GET https://tasks.googleapis.com/tasks/v1/lists/{tasklist}/tasks с параметрами showCompleted=false,
  showHidden=false, dueMax (RFC 3339), maxResults, pageToken; достаточно scope tasks.readonly;
* поле due — https://developers.google.com/workspace/tasks/reference/rest/v1/tasks#Task :
  «Only date information is recorded; the time portion of the timestamp is discarded» — время задачи
  через API недоступно, поэтому сравниваем только дату;
* dueMax на деле — граница по ДАТЕ в UTC, и задача с этой датой в ответ не попадает. Проверено
  опытом 21.11.2026 на задачах владельца (в документации этого нет): задачи со сроком 21.11
  (due = 2026-11-21T00:00:00Z) НЕ приходят ни с dueMax=2026-11-21T23:59:59+05:00, ни с
  2026-11-21T18:59:59Z, а с dueMax=2026-11-22T00:00:00Z — приходят. Из-за этого до 21.11.2026
  Мари писала «Задач на сегодня нет». Поэтому dueMax = полночь UTC следующего дня, а лишнее
  (срок позже сегодня) отсекает parse_tasks по дате.

Любая сетевая ошибка, ошибка токена или мусор в JSON → None: утреннее сообщение должно выйти без
задач, а не упасть. Секреты (токены) никуда не логируются.
"""
from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime, time as dtime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

import aiohttp

from redhead.timeutil import utcnow

log = logging.getLogger(__name__)

LISTS_URL = "https://tasks.googleapis.com/tasks/v1/users/@me/lists"
TASKS_URL = "https://tasks.googleapis.com/tasks/v1/lists/{list_id}/tasks"
TIMEOUT_SEC = 8
MAX_PAGES = 10                 # защиты от бесконечного pageToken: 10 страниц × 100 задач
TOKEN_MARGIN_SEC = 60          # обновляем чуть раньше истечения, чтобы не ловить 401 на границе
KEYS = ("client_id", "client_secret", "refresh_token", "token_uri")


@dataclass(frozen=True)
class Task:
    """Одна задача: due — дата (время API отбрасывает), overdue — раньше сегодня."""
    title: str
    due: date | None
    overdue: bool = False


def parse_task_lists(payload: Any) -> list[str]:
    """Идентификаторы списков из ответа API; мусор → пустой список."""
    try:
        return [str(item["id"]) for item in payload.get("items") or [] if item.get("id")]
    except (AttributeError, TypeError, KeyError):
        return []


def parse_tasks(payload: Any, today: date) -> list[Task]:
    """Задачи со сроком не позже сегодня; без даты не берём (это не «задачи на сегодня»)."""
    out: list[Task] = []
    try:
        items = payload.get("items") or []
    except AttributeError:
        return out
    for item in items:
        if not isinstance(item, dict) or item.get("status") != "needsAction":
            continue
        if item.get("hidden") or item.get("deleted"):
            continue
        title = str(item.get("title") or "").strip()
        raw_due = item.get("due")
        if not title or not isinstance(raw_due, str):
            continue
        try:
            # due всегда содержит дату в первых 10 символах ISO (проверено в документации выше)
            due = date.fromisoformat(raw_due[:10])
        except ValueError:
            continue
        if due <= today:
            out.append(Task(title, due, due < today))
    # Сначала просроченные (старые выше), потом сегодняшние по алфавиту — одной сортировкой на все списки
    return sorted(out, key=lambda t: (not t.overdue, t.due or date.max, t.title.casefold()))


class GoogleTasksClient:
    """Read-only клиент: кэширует access token до истечения, каждая ошибка → None.

    Обновление токена и HTTP-запросы общие с Календарём (mari/gcal.py наследует этот класс):
    у владельца один файл authorized_user с обеими областями. label — имя сервиса в журнале.
    """

    label = "Google Tasks"

    def __init__(self, token_path: Path | None, clock: Callable[[], datetime] = utcnow,
                 timeout_sec: float = TIMEOUT_SEC) -> None:
        self.token_path = token_path
        self.clock = clock
        self.timeout_sec = timeout_sec
        self._creds: dict[str, Any] | None = None
        self._token: str | None = None
        self._expires_at = 0.0  # time.monotonic()

    @property
    def configured(self) -> bool:
        return bool(self.token_path and self.token_path.is_file())

    def _user_creds(self) -> dict[str, Any] | None:
        """Прочитать authorized_user JSON с диска (только один раз за жизнь клиента)."""
        if self._creds is not None:
            return self._creds
        if not self.configured:
            return None
        try:
            data = json.loads(self.token_path.read_text(encoding="utf-8"))  # type: ignore[union-attr]
        except (OSError, ValueError) as exc:
            log.warning("%s: не удалось прочитать токен: %s", self.label, type(exc).__name__)
            return None
        if not isinstance(data, dict) or not all(data.get(key) for key in KEYS):
            log.warning("%s: в файле токена нет нужных полей", self.label)
            return None
        self._creds = data
        return data

    async def _request(self, method: str, url: str, *, token: str | None = None,
                       data: dict[str, str] | None = None,
                       params: dict[str, str | int | bool] | None = None,
                       with_error: bool = False) -> Any | None:
        """Один HTTP-запрос; 4xx/5xx, сеть, мусор → None. Никаких токенов в журнале.

        with_error=True возвращает (HTTP-код, JSON ошибки) — нужно для подсказки при invalid_grant.
        """
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=self.timeout_sec)) as session:
                async with session.request(method, url, data=data, params=params, headers=headers) as resp:
                    if resp.status != 200:
                        log.warning("%s: HTTP %s", self.label, resp.status)
                        if with_error:
                            try:
                                return resp.status, await resp.json(content_type=None)
                            except ValueError:
                                return resp.status, None
                        return None
                    return await resp.json(content_type=None)
        except (aiohttp.ClientError, TimeoutError, OSError, ValueError) as exc:
            log.warning("%s: %s", self.label, type(exc).__name__)
            return None

    async def _access_token(self) -> str | None:
        """Обновить access token по refresh_token и закэшировать его до expires_in - 60 с."""
        if self._token and time.monotonic() < self._expires_at:
            return self._token
        creds = self._user_creds()
        if creds is None:
            return None
        result = await self._request("POST", str(creds["token_uri"]), with_error=True, data={
            "grant_type": "refresh_token", "client_id": str(creds["client_id"]),
            "client_secret": str(creds["client_secret"]), "refresh_token": str(creds["refresh_token"]),
        })
        if isinstance(result, tuple):
            status, error = result
            if status == 400 and isinstance(error, dict) and error.get("error") == "invalid_grant":
                log.warning("%s: refresh_token отозван или истёк (invalid_grant). "
                            "Если OAuth consent screen в статусе Testing, Google выдаёт refresh token "
                            "на 7 дней (https://developers.google.com/identity/protocols/oauth2#expiration). "
                            "Опубликуйте приложение в Production и перезапустите tools/google_tasks_auth.py.", self.label)
            return None
        payload = result
        try:
            token = str(payload["access_token"])
            expires = int(float(payload.get("expires_in", 3600)))
        except (TypeError, ValueError, KeyError):
            log.warning("%s: ответ токена без access_token", self.label)
            return None
        self._token, self._expires_at = token, time.monotonic() + max(1, expires - TOKEN_MARGIN_SEC)
        return token

    async def today(self, tz: str) -> list[Task] | None:
        """Задачи на сегодня и просроченные по поясу tz. Нет токена/ошибка → None."""
        token = await self._access_token()
        if token is None:
            return None
        local = self.clock().astimezone(ZoneInfo(tz))
        today = local.date()
        # Полночь UTC следующего дня (см. описание модуля: dueMax отсекает свою дату)
        due_max = datetime.combine(today + timedelta(days=1), dtime(0, 0), tzinfo=timezone.utc) \
            .isoformat().replace("+00:00", "Z")
        lists = await self._request("GET", LISTS_URL, token=token, params={"maxResults": 1000})
        list_ids = parse_task_lists(lists)
        if lists is None:
            return None
        out: list[Task] = []
        for list_id in list_ids:
            url = TASKS_URL.format(list_id=quote(list_id, safe=""))
            page: str | None = None
            for _ in range(MAX_PAGES):
                params: dict[str, str | int | bool] = {
                    "showCompleted": "false", "showHidden": "false", "dueMax": due_max,
                    "maxResults": 100,
                }
                if page:
                    params["pageToken"] = page
                payload = await self._request("GET", url, token=token, params=params)
                if payload is None:
                    return None
                out.extend(parse_tasks(payload, today))
                page = payload.get("nextPageToken")
                if not page:
                    break
            else:
                log.warning("Google Tasks: слишком много страниц в списке")
                return None
        # parse_tasks уже отсортировал задачи внутри списка; порядок списков сохраняем как есть
        return out
