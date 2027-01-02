"""HTTP-API доставки (только для забиралки на ноутбуке), SPEC 5.2, и приём плана на день (SPEC 0.13).

Слушает адрес из .env (127.0.0.1 или IP в приватной сети Tailscale/WireGuard), в интернет
не публикуется. Каждый запрос — с заголовком «Authorization: Bearer <DELIVERY_TOKEN>».
"""
from __future__ import annotations

import asyncio
import json
import hmac
import logging
import re
import time
from collections.abc import Awaitable, Callable
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import aiosqlite
from aiohttp import web

from redhead.bot import food_texts
from redhead.daily.dirty import ack_dirty, list_dirty
from redhead.daily.render import render_block
from redhead.inbox import queue
from redhead.hex.score import MED_ITEMS
from redhead.hex.service import HexService, parse_value
from redhead.plans.service import PlanService
from redhead import diagnostics
from redhead import monitor as monitor_mod
from redhead.llm.client import LLMUnavailable
from redhead import mute as mute_mod
from redhead.redline import dashboard, nag, wake
from redhead.redline.meal_prompt import MealPrompt
from redhead.redline.dialog import NO_FOOD_TEXT
from redhead.redline.tgflows import TelegramFlows
from redhead.redline.notes import MAX_FILES, MAX_NOTE_TEXT, IncomingFile, NoteService
from redhead.redline.service import RedlineService
from redhead.timeutil import (OLD_RECORD_AGE, fmt_date, from_iso, parse_date_ru, parse_record_at,
                              record_time, skip_reminder_close, to_iso, utcnow)
from redhead.trips import texts as trip_texts
from redhead.trips.parse import parse_ticket
from redhead.trips.service import MAX_DELAY, MIN_DELAY

log = logging.getLogger(__name__)

ErrorReporter = Callable[[str, str], Awaitable[None]]  # (дата, причина) → сообщить владельцу
DeliveredHook = Callable[[list[int]], Awaitable[None]]  # id доставленных заметок → убрать из чата
BlockRenderer = Callable[[date], Awaitable[str]]  # дата → Markdown блока «# Мари» из данных БД
MAX_BODY = 16 * 1024 * 1024  # запросы забиралки маленькие, но /health несёт двое суток пульса по минутам (сотни КБ); тело читается только после проверки токена
MAX_REASON = 500
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MEDIA_RE = re.compile(r"^[A-Za-z0-9._-]+$")  # имя файла в media: без путей и спецсимволов
MAX_NOTE_FILE = 20 * 1024 * 1024
# Главный экран Redline: ключ настроек с макетом и пределы загрузки фото.
REDLINE_LAYOUT_KEY = "redline_layout"
MAX_LAYOUT_BYTES = 16 * 1024            # макет экрана — небольшой JSON
MAX_LAYOUT_SLOTS = 30                   # больше 30 ячеек на главном экране не бывает
MAX_PHOTO_BYTES = 10 * 1024 * 1024      # фото тарелки — не больше 10 МБ
MAX_TICKET_BYTES = 10 * 1024 * 1024     # PDF-билет — не больше 10 МБ
PHOTO_TYPES = {"image/jpeg", "image/png", "image/webp"}
# Долгий опрос (/inbox/wait): сколько максимум держать запрос и как часто проверять БД.
# 25 с — меньше, чем ждут при остановке сервера (aiohttp ждёт обработчики до 60 с), и меньше
# типичных таймаутов простоя у сетевого оборудования. Проверка раз в секунду — это один
# лёгкий SELECT к SQLite; задержка доставки из-за неё — не больше секунды.
MAX_WAIT_SECONDS = 25
WAIT_POLL_SECONDS = 1.0
# Повтор записи еды с тем же request_id (клиент не дождался ответа) столько секунд получает прежний результат
REQUEST_TTL = 15 * 60
REQUEST_KEEP_DAYS = 30
MAX_REQUEST_ID = 64


class _NotRecorded(Exception):
    """Отправка из очереди: ничего не записано — 422, ответ по request_id не запоминаем."""


def _is_queued(value: object) -> bool:
    return value is True or value == "1"


async def _read_limited(part, limit: int) -> bytes | None:
    """Прочитать поле multipart не больше limit байт; превышение → None (не держим мегабайты зря)."""
    buf = bytearray()
    while True:
        chunk = await part.read_chunk(64 * 1024)
        if not chunk:
            return bytes(buf)
        buf.extend(chunk)
        if len(buf) > limit:
            return None


def _valid_layout(layout: object) -> bool:
    """Макет главного экрана: объект с slots — списком до 30 мест {id (≤40), slot (≤20)}."""
    if not isinstance(layout, dict):
        return False
    slots = layout.get("slots")
    if not isinstance(slots, list) or len(slots) > MAX_LAYOUT_SLOTS:
        return False
    for item in slots:
        if not isinstance(item, dict):
            return False
        item_id, slot = item.get("id"), item.get("slot")
        if not isinstance(item_id, str) or len(item_id) > 40:
            return False
        if not isinstance(slot, str) or len(slot) > 20:
            return False
    return True


def create_app(
    db: aiosqlite.Connection,
    token: str,
    media_dir: Path,
    report_error: ErrorReporter,
    db_lock: asyncio.Lock | None = None,
    on_delivered: DeliveredHook | None = None,
    block_renderer: BlockRenderer | None = None,
    plans: PlanService | None = None,
    hexes: HexService | None = None,
    redline: RedlineService | None = None,
    monitor_state: Path | None = None,
    redline_proxy_user_header: str = "",
    idp_hook_token: str = "",
) -> web.Application:
    """on_delivered — вызывается в фоне после подтверждения доставки (удаление из чата).
    Ответ забиралке не ждёт его: Telegram может отвечать медленно, а ack важнее.
    block_renderer — рендер блока «# Мари» с данными еды и воды; None — пустой каркас (как на этапе 1).
    plans — сервис плана на день (POST /plan); None — эндпоинт отвечает 404.
    hexes — шестиугольник здоровья (POST /hex, SPEC 0.14); None — эндпоинт отвечает 404.
    redline — второй канал Redline (SPEC 0.36): свои маршруты /api/v1/redline/* с Matrix-токеном.
    monitor_state — файл состояния мониторинга (DATA_DIR/monitor.json) для статуса раздела «Мониторинг»;
    None — мониторинг выключен, статус пустой. idp_hook_token — общий токен с Redline ID; пусто —
    маршрут подтверждения входа не регистрируется."""
    if len(token) < 24:
        raise ValueError("DELIVERY_TOKEN пустой или слишком короткий")
    expected = f"Bearer {token}".encode()
    lock = db_lock or asyncio.Lock()
    last_denied_log = [-1e9]  # время последней записи об отказе (список — чтобы менять из замыкания)
    # Ссылки на фоновые задачи on_delivered: без них asyncio может удалить задачу до завершения
    background: set[asyncio.Task] = set()

    async def _run_delivered(ids: list[int]) -> None:
        try:
            await on_delivered(ids)  # type: ignore[misc]
        except Exception:  # noqa: BLE001 — фоновая задача не должна падать молча
            log.exception("Ошибка обработки доставленных заметок")
    media_root = media_dir.resolve()

    def _push_trips(item: dict) -> None:
        """Push о поездке в фоне: клиент ждёт ответ 4 с, а шлюз может отвечать до 10 с."""
        task = asyncio.create_task(redline.push_trips(item))  # type: ignore[union-attr]
        background.add(task)
        task.add_done_callback(background.discard)

    @web.middleware
    async def auth(request: web.Request, handler):
        # Маршруты Redline живут в том же приложении, но авторизуются Matrix-токеном владельца,
        # а не DELIVERY_TOKEN забиралки. Поэтому здесь их пропускаем — их проверит свой middleware.
        # Подтверждение входа (/api/v1/idp/) проверяет свой токен прямо в обработчике.
        if request.path.startswith("/api/v1/redline/") or request.path.startswith("/api/v1/idp/"):
            return await handler(request)
        given = request.headers.get("Authorization", "").encode()
        # compare_digest — сравнение за постоянное время (защита от подбора по времени ответа)
        if not hmac.compare_digest(given, expected):
            # Не чаще раза в минуту — чтобы перебор не забивал журнал
            now = time.monotonic()
            if now - last_denied_log[0] > 60:
                last_denied_log[0] = now
                log.warning("API: отказ в доступе с %s (следующие отказы минуту не пишутся)", request.remote)
            return web.json_response({"error": "unauthorized"}, status=401)
        return await handler(request)

    async def health(_: web.Request) -> web.Response:
        return web.json_response({"ok": True})

    async def pending(request: web.Request) -> web.Response:
        try:
            limit = max(1, min(100, int(request.query.get("limit", "20"))))
            after_id = max(0, int(request.query.get("after_id", "0")))
        except ValueError:
            raise web.HTTPBadRequest(text="bad limit/after_id")
        return web.json_response({"items": await queue.list_pending(db, limit, after_id)})

    async def inbox_wait(request: web.Request) -> web.Response:
        """Долгий опрос: ответить, как только изменится отпечаток очереди (или по таймауту).

        Параметры: since — отпечаток, который забиралка уже видела (пусто — ответить сразу),
        timeout — сколько ждать, секунд (0…MAX_WAIT_SECONDS). Ответ: {"state": новый отпечаток}.
        Если он равен since — ничего не изменилось, забиралка просто спросит снова.
        """
        since = request.query.get("since", "")
        try:
            timeout = max(0.0, min(MAX_WAIT_SECONDS, float(request.query.get("timeout", "0"))))
        except ValueError:
            raise web.HTTPBadRequest(text="bad timeout")
        deadline = time.monotonic() + timeout
        while True:
            state = await queue.change_state(db)
            if state != since or time.monotonic() >= deadline:
                return web.json_response({"state": state})
            await asyncio.sleep(WAIT_POLL_SECONDS)

    async def attachment(request: web.Request) -> web.StreamResponse:
        try:
            att_id = int(request.match_info["id"])
        except ValueError:
            raise web.HTTPNotFound()
        rel = await queue.attachment_path(db, att_id)
        if rel is None:
            raise web.HTTPNotFound()
        path = (media_root / rel).resolve()
        # Защита: файл обязан лежать в папке медиа
        if not path.is_relative_to(media_root) or not path.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(path, headers={"Content-Type": "application/octet-stream"})

    async def _json(request: web.Request) -> dict:
        try:
            data = await request.json()
        except Exception:
            raise web.HTTPBadRequest(text="bad json")
        if not isinstance(data, dict):
            raise web.HTTPBadRequest(text="bad json")
        return data

    async def inbox_ack(request: web.Request) -> web.Response:
        data = await _json(request)
        ids = data.get("ids")
        if not isinstance(ids, list) or not all(isinstance(i, int) for i in ids) or len(ids) > 1000:
            raise web.HTTPBadRequest(text="ids must be a list of int")
        async with lock:
            acked, unknown = await queue.ack(db, ids)
        log.info("API: доставлено заметок %s, неизвестных %s", len(acked), len(unknown))
        if on_delivered and acked:
            task = asyncio.create_task(_run_delivered(list(acked)))
            background.add(task)
            task.add_done_callback(background.discard)
        return web.json_response({"acked": acked, "unknown": unknown})

    async def daily_dirty(_: web.Request) -> web.Response:
        items = []
        for d, v in await list_dirty(db):
            block = await block_renderer(d) if block_renderer else render_block(d)
            items.append({"date": d.isoformat(), "file_name": f"{fmt_date(d)}.md", "version": v,
                          "block_markdown": block})
        return web.json_response({"items": items})

    async def daily_ack(request: web.Request) -> web.Response:
        data = await _json(request)
        items = data.get("items")
        if not isinstance(items, list) or len(items) > 1000:
            raise web.HTTPBadRequest(text="items must be a list")
        pairs = []
        for it in items:
            if not (isinstance(it, dict) and isinstance(it.get("date"), str) and _DATE_RE.match(it["date"])
                    and isinstance(it.get("version"), int)):
                raise web.HTTPBadRequest(text="bad item")
            pairs.append((it["date"], it["version"]))
        async with lock:
            acked = await ack_dirty(db, pairs)
        return web.json_response({"acked": acked})

    async def daily_error(request: web.Request) -> web.Response:
        data = await _json(request)
        day, reason = data.get("date"), data.get("reason")
        if not (isinstance(day, str) and _DATE_RE.match(day) and isinstance(reason, str)):
            raise web.HTTPBadRequest(text="bad error report")
        try:
            date.fromisoformat(day)
        except ValueError:
            raise web.HTTPBadRequest(text="bad date")
        await report_error(day, reason[:MAX_REASON])
        return web.json_response({"ok": True})

    async def plan(request: web.Request) -> web.Response:
        """План на день от вечернего кайдзена (SPEC 0.13).

        Тело: {"text": str, "date": "ДД.ММ.ГГГГ", "send_time": "ЧЧ:ММ" (необязательно), "force": bool}.
        Ответ 200: {"status": queued | updated | already_sent, "send_at": "ДД.ММ.ГГГГ ЧЧ:ММ", "message": ...};
        ошибка ввода — 400 {"error": понятный текст по-русски}.
        """
        if plans is None:
            raise web.HTTPNotFound()
        data = await _json(request)
        text, day_raw = data.get("text"), data.get("date")
        send_time, force = data.get("send_time"), data.get("force", False)
        if not isinstance(text, str) or not isinstance(day_raw, str)                 or not (send_time is None or isinstance(send_time, str)) or not isinstance(force, bool):
            return web.json_response({"error": "нужны text (строка) и date (ДД.ММ.ГГГГ); send_time — "
                                               "строка ЧЧ:ММ, force — true/false"}, status=400)
        try:
            day = parse_date_ru(day_raw)
            res = await plans.save(day, text, send_time or None, force)
        except ValueError as exc:
            msg = str(exc)
            if msg.startswith("time data") or "does not match" in msg or "out of range" in msg:
                msg = "дата нужна в виде ДД.ММ.ГГГГ"  # ошибка strptime — по-английски, переводим
            return web.json_response({"error": msg}, status=400)
        when = res.send_at.strftime("%d.%m.%Y %H:%M")
        message = {"queued": f"план в очереди, придёт {when}",
                   "updated": f"план обновлён, придёт с пометкой «обновлённый» {when} (или сразу, если время прошло)",
                   "already_sent": "этот план уже отправлен; повторить — с force"}[res.status]
        log.info("API: план на %s — %s", fmt_date(day), res.status)  # текст плана в журнал не пишем
        return web.json_response({"status": res.status, "send_at": when, "message": message})

    async def hex_metrics(request: web.Request) -> web.Response:
        """Показатели дня для шестиугольника от вечернего кайдзена (SPEC 0.14).

        Тело: {"date": "ДД.ММ.ГГГГ", "metrics": {"veg_fruit_g": 320, "sleep_start": "23:40", ...},
               "med": {"pressure": "ДД.ММ.ГГГГ", ...}} — metrics и med необязательны, но хоть одно нужно.
        Показатель заменяет прежний за этот день; null — удалить. Имена и пределы — mari/hex/score.py.
        Ответ 200: {"status": "ok", "saved": [...], "message": ...}; ошибка ввода — 400 {"error": ...},
        при ошибке не записывается ничего из запроса.
        """
        if hexes is None:
            raise web.HTTPNotFound()
        data = await _json(request)
        day_raw, metrics, med = data.get("date"), data.get("metrics") or {}, data.get("med") or {}
        if not isinstance(day_raw, str) or not isinstance(metrics, dict) or not isinstance(med, dict) \
                or not (metrics or med):
            return web.json_response({"error": "нужны date (ДД.ММ.ГГГГ) и metrics и/или med (объекты)"}, status=400)
        try:
            try:
                day = parse_date_ru(day_raw)
            except ValueError:
                raise ValueError("дата нужна в виде ДД.ММ.ГГГГ") from None
            med_dates = {}
            for key, raw in med.items():
                if key not in MED_ITEMS:
                    raise ValueError(f"неизвестный пункт медицины «{key}»; можно: {', '.join(MED_ITEMS)}")
                try:
                    med_dates[key] = parse_date_ru(raw) if isinstance(raw, str) else None
                except ValueError:
                    med_dates[key] = None
                if med_dates[key] is None:
                    raise ValueError(f"med.{key}: дата нужна в виде ДД.ММ.ГГГГ")
            # Сначала проверка всего (save_metrics проверяет показатели до записи), потом запись
            await hexes.check_day(day)
            for key, value in metrics.items():
                if value is not None:
                    parse_value(key, value)
            if med_dates:
                await hexes.set_med(med_dates)
            saved = await hexes.save_metrics(day, metrics, "kaizen") if metrics else []
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)
        names = saved + [f"med.{k}" for k in med_dates]
        log.info("API: шестиугольник за %s — %s показателей", fmt_date(day), len(names))
        return web.json_response({"status": "ok", "saved": names,
                                  "message": f"записано за {fmt_date(day)}: {len(names)} показателей"})

    async def health_ingest(request: web.Request) -> web.Response:
        """Данные часов из Health Connect от приложения HC Webhook (SPEC 0.15): сон, шаги, пульс, тренировки.

        Тело — JSON приложения как есть (формат: github.com/mcnaveen/health-connect-webhook, docs/webhook.md);
        нужные типы берутся, остальные игнорируются. Всегда 200, если тело — JSON-объект: приложение считает
        успехом только 2xx и иначе шлёт то же снова. Ответ: {"status": "ok", "days": {день: [показатели]}}.
        """
        if hexes is None:
            raise web.HTTPNotFound()
        data = await _json(request)
        # Сколько записей каждого типа пришло — чтобы по журналу было видно, что телефон не шлёт
        # сон или пульс (23.11.2026 приходили только шаги). Только счётчики, без самих данных.
        counts = {k: len(v) for k, v in data.items() if isinstance(v, list) and v} if isinstance(data, dict) else {}
        days = await hexes.ingest_health(data)
        log.info("API: данные часов — %s; обновлены дни %s",
                 ", ".join(f"{k} {n}" for k, n in sorted(counts.items())) or "пусто", ", ".join(days) or "—")
        return web.json_response({"status": "ok", "days": days})

    sleep_wanted = asyncio.Event()

    async def health_wait(request: web.Request) -> web.Response:
        """Долгий опрос от mi-sleep: {"sleep": true} — владелец проснулся, сон из облака нужен сейчас, а не через час."""
        try:
            timeout = max(0.0, min(MAX_WAIT_SECONDS, float(request.query.get("timeout", "0"))))
        except ValueError:
            raise web.HTTPBadRequest(text="bad timeout")
        try:
            await asyncio.wait_for(sleep_wanted.wait(), timeout)
        except asyncio.TimeoutError:
            return web.json_response({"sleep": False})
        sleep_wanted.clear()
        return web.json_response({"sleep": True})

    # ------------------------------------------------------------------ Redline (SPEC 0.36)
    # Отдельный middleware: доступ по Matrix access token владельца (whoami на homeserver),
    # а не по DELIVERY_TOKEN. Токен никогда не пишем в журнал.
    last_redline_denied = [-1e9]
    proxy_header = redline_proxy_user_header.strip()

    @web.middleware
    async def redline_auth(request: web.Request, handler):
        if not request.path.startswith("/api/v1/redline/"):
            return await handler(request)
        if redline is None:
            raise web.HTTPNotFound()
        # Вход через Redline ID: API слушает только 127.0.0.1, поэтому заголовок может прийти лишь от Caddy.
        # Caddy ставит его из Remote-User (forward_auth) на redhead.redline.surf и обязан вырезать
        # на chat.redline.surf, иначе клиент подделает владельца. Значение в журнал не пишем.
        proxy_value = request.headers.get(proxy_header, "").strip() if proxy_header else ""
        if proxy_value:
            owner_local = redline.auth.owner_mxid.lstrip("@").split(":", 1)[0]  # type: ignore[union-attr]
            ok = bool(owner_local) and proxy_value == owner_local
        else:
            auth_header = request.headers.get("Authorization", "")
            token = auth_header.removeprefix("Bearer ").strip() if auth_header.startswith("Bearer ") else ""
            ok = bool(token) and await redline.auth.check(token)
        if not ok:
            now = time.monotonic()
            if now - last_redline_denied[0] > 60:
                last_redline_denied[0] = now
                log.warning("API Redline: отказ в доступе с %s (следующие отказы минуту не пишутся)", request.remote)
            return web.json_response({"error": "unauthorized"}, status=401)
        return await handler(request)

    async def _monitor_notify() -> bool:
        """Включены ли уведомления мониторинга (всё, кроме "off", — да)."""
        return await redline.settings.get("monitor_notify") != "off"  # type: ignore[union-attr]

    # Кэш задач Google на 5 минут: главный экран перерисовывается часто, а Tasks — сеть.
    tasks_cache = dashboard.TasksCache()
    # Окно «пора внести еду» (решение владельца 09.12.2026): состояние в settings, объект без памяти
    meal_prompt = (MealPrompt(redline.dialog.food, redline.settings, redline.vahta)  # type: ignore[union-attr]
                   if redline is not None else None)
    notes = None
    if redline is not None:
        notes = NoteService(db, lock, redline.settings, media_root, redline.dialog.chat_id)
        redline.dialog.notes = notes  # «заметка: …» из диалога идёт в ту же очередь
        redline.dialog.media_dir = media_root
    tg = TelegramFlows(redline.dialog) if redline is not None else None

    async def redline_summary(_: web.Request) -> web.Response:
        """Сводка дня для вкладки «Мари» в Redline: еда/вода/цели + короткий текст."""
        food = redline.dialog.food  # type: ignore[union-attr]
        day = await food.today()
        s = await food.summary(day)
        return web.json_response({
            "day": day.isoformat(),
            "water_ml": s.water_ml,
            "water_goal_ml": s.water_goal_ml,
            "kcal": s.eaten.kcal,
            "kcal_goal": s.norms.kcal if s.norms else None,
            "drafts_kcal": s.drafts.kcal,
            "channel": await redline.channel(),  # type: ignore[union-attr]
            "monitor_notify": await _monitor_notify(),
            "text": food_texts.today_short(s),
        })

    async def redline_feed(request: web.Request) -> web.Response:
        """Лента сообщений: после after_id (или хвост, если after_id == 0)."""
        try:
            after_id = max(0, int(request.query.get("after_id", "0")))
            limit = max(1, min(200, int(request.query.get("limit", "50"))))
        except ValueError:
            raise web.HTTPBadRequest(text="bad after_id/limit")
        # Мониторинг живёт в своём разделе и в общую ленту Мари не попадает
        items = await redline.feed.list(after_id=after_id, limit=limit,  # type: ignore[union-attr]
                                        exclude_kinds=("monitor",))
        last = await redline.feed.last_id(exclude_kinds=("monitor",))  # type: ignore[union-attr]
        return web.json_response({"items": items, "last_id": last})

    async def redline_wait(request: web.Request) -> web.Response:
        """Долгий опрос ленты: ответить, как только появился новый id (или по таймауту)."""
        try:
            since = max(0, int(request.query.get("since", "0")))
            timeout = max(0.0, min(MAX_WAIT_SECONDS, float(request.query.get("timeout", "0"))))
        except ValueError:
            raise web.HTTPBadRequest(text="bad since/timeout")
        deadline = time.monotonic() + timeout
        while True:
            last = await redline.feed.last_id(exclude_kinds=("monitor",))  # type: ignore[union-attr]
            if last != since or time.monotonic() >= deadline:
                return web.json_response({"last_id": last})
            await asyncio.sleep(WAIT_POLL_SECONDS)

    async def redline_monitor(request: web.Request) -> web.Response:
        """Раздел «Мониторинг»: история (новые первыми), переключатель уведомлений и текущий статус."""
        try:
            before_id = max(0, int(request.query.get("before_id", "0")))
            limit = max(1, min(200, int(request.query.get("limit", "50"))))
        except ValueError:
            raise web.HTTPBadRequest(text="bad before_id/limit")
        items = await redline.feed.list_kind("monitor", before_id=before_id, limit=limit)  # type: ignore[union-attr]
        down: list[dict] = []
        last_run = None
        if monitor_state is not None:
            state = monitor_mod.load_state(monitor_state)
            lr = state.get("last_run")
            last_run = float(lr) if isinstance(lr, (int, float)) else None
            for key, c in (state.get("checks") or {}).items():
                if isinstance(c, dict) and c.get("down"):
                    down.append({"key": key, "title": monitor_mod.TITLES.get(key, key),
                                 "since": c.get("since")})
        return web.json_response({"items": items, "notify": await _monitor_notify(),
                                  "status": {"down": down, "last_run": last_run}})

    async def redline_monitor_set(request: web.Request) -> web.Response:
        """Включить/выключить уведомления мониторинга: {"notify": true|false}."""
        try:
            data = await _json(request)
        except web.HTTPBadRequest:
            return web.json_response({"error": "Ожидается JSON вида {\"notify\": true|false}"}, status=400)
        value = data.get("notify")
        if not isinstance(value, bool):
            return web.json_response({"error": "notify: true или false"}, status=400)
        await redline.settings.set("monitor_notify", "on" if value else "off")  # type: ignore[union-attr]
        return web.json_response({"notify": value})

    async def redline_diagnostics(request: web.Request) -> web.Response:
        """Диагностика серверов и VPN по требованию: проверки + netprobe."""
        try:
            fresh = request.query.get("fresh") in {"1", "true", "yes"}
            diag = await diagnostics.run_cached(monitor_state, max_age=0.0 if fresh else 30.0)
            return web.json_response({"diagnostics": diag, "text": diagnostics.text(diag)})
        except Exception:  # noqa: BLE001 — эндпоинт не должен отдавать стек
            log.exception("API Redline: диагностика не удалась")
            return web.json_response({"error": "Диагностика не удалась"}, status=500)

    # request_id → (задача, когда забыть; None — ещё выполняется). В памяти — только в полёте и TTL.
    requests_seen: dict[str, tuple[asyncio.Task, float | None]] = {}
    requests_lock = asyncio.Lock()

    def _now() -> datetime:
        """Часы сервиса еды (в проде — реальное время, в тестах — фиксированные)."""
        return redline.dialog.food.clock() if redline is not None else utcnow()  # type: ignore[union-attr]

    def _parse_at(raw: object) -> datetime | None:
        return parse_record_at(raw, now=_now())

    async def _stored_response(request_id: str) -> dict | None:
        """Ответ успешной записи из БД (переживает перезапуск сервера)."""
        cur = await db.execute("SELECT response, created_at FROM redline_requests WHERE request_id = ?",
                               (request_id,))
        row = await cur.fetchone()
        if row is None:
            return None
        try:
            if utcnow() - from_iso(row["created_at"]) > timedelta(days=REQUEST_KEEP_DAYS):
                return None
            data = json.loads(row["response"])
        except (TypeError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    async def _run_action(request_id: str | None, action: Callable[[], Awaitable[dict]],
                          at: datetime | None) -> dict:
        """Выполнить действие в контексте времени записи; при успехе сохранить ответ по request_id."""
        token = record_time.set(at)
        skip_token = skip_reminder_close.set(at is not None and _now() - at > OLD_RECORD_AGE)
        try:
            result = await action()
        finally:
            skip_reminder_close.reset(skip_token)
            record_time.reset(token)
        if request_id is not None:
            payload = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
            wall = utcnow()
            cutoff = to_iso(wall - timedelta(days=REQUEST_KEEP_DAYS))
            async with lock:
                await db.execute(
                    "INSERT INTO redline_requests(request_id, response, created_at) VALUES (?, ?, ?) "
                    "ON CONFLICT(request_id) DO NOTHING",
                    (request_id, payload, to_iso(wall)))
                await db.execute("DELETE FROM redline_requests WHERE created_at < ?", (cutoff,))
                await db.commit()
        return result

    async def _once(request_id: object, action: Callable[[], Awaitable[dict]],
                    at: datetime | None = None) -> web.Response:
        try:
            result = await _once_result(request_id, action, at)
        except _NotRecorded as exc:
            return web.json_response({"error": str(exc)}, status=422)
        if result.get("undone"):  # воду отменили раньше, чем она дошла: ничего не записываем
            result = {"water": await _water_response(), "undo_id": 0}
        return web.json_response(result)

    async def _once_result(request_id: object, action: Callable[[], Awaitable[dict]],
                           at: datetime | None) -> dict:
        """Выполнить action один раз на request_id: повтор ждёт первый запрос или получает прежний ответ.

        Успешный ответ хранится в БД 30 дней (переживает перезапуск). Без id (старый клиент) —
        просто выполнить. Ошибку не запоминаем: повтор пробует заново.
        """
        if not isinstance(request_id, str) or not 1 <= len(request_id) <= MAX_REQUEST_ID:
            return await _run_action(None, action, at)
        rid = request_id
        # Проверка БД и регистрация задачи под одной блокировкой: два одновременных повтора
        # не должны оба дойти до _stored_response и запустить действие дважды.
        async with requests_lock:
            now = time.monotonic()
            for key, (_, expires) in list(requests_seen.items()):
                if expires is not None and expires <= now:
                    del requests_seen[key]
            entry = requests_seen.get(rid)
            if entry is None:
                stored = await _stored_response(rid)
                if stored is not None:
                    return stored
                task = asyncio.ensure_future(_run_action(rid, action, at))
                requests_seen[rid] = (task, None)

                def done(t: asyncio.Task) -> None:
                    if t.cancelled() or t.exception() is not None:
                        requests_seen.pop(rid, None)
                    else:
                        requests_seen[rid] = (t, time.monotonic() + REQUEST_TTL)

                task.add_done_callback(done)
            else:
                task = entry[0]
        # shield: обрыв соединения клиентом не должен отменять запись на полпути
        return await asyncio.shield(task)

    # Повтор без request_id (так пишет Redline Home): если на прошлую такую же запись клиент ответа не дождался и
    # отключился, повтор получает её результат, а не создаёт вторую. Дошедший ответ не запоминаем: второе
    # «капучино» через минуту — это второе капучино. Ключ → (задача, её запрос, когда забыть).
    unheard: dict[str, tuple[asyncio.Task, web.Request, float | None]] = {}

    async def _once_unheard(request: web.Request, key: str, action: Callable[[], Awaitable[dict]]) -> dict:
        now = time.monotonic()
        for k, (_, _, expires) in list(unheard.items()):
            if expires is not None and expires <= now:
                del unheard[k]
        entry = unheard.get(key)
        if entry is not None and entry[1].transport is None:
            task = entry[0]
        else:
            task = asyncio.ensure_future(_run_action(None, action, None))
        unheard[key] = (task, request, None)
        try:
            return await asyncio.shield(task)
        finally:
            current = unheard.get(key)
            if current is not None and current[1] is request:
                failed = task.done() and (task.cancelled() or task.exception() is not None)
                if request.transport is None and not failed:
                    unheard[key] = (task, request, time.monotonic() + REQUEST_TTL)
                else:
                    del unheard[key]

    async def redline_message(request: web.Request) -> web.Response:
        """Сообщение владельца из Redline → записать в ленту, ответить, вернуть обе записи."""
        data = await _json(request)
        text = data.get("text")
        if not isinstance(text, str) or not (1 <= len(text.strip()) <= 2000):
            return web.json_response({"error": "text: нужна строка от 1 до 2000 символов"}, status=400)
        text = text.strip()
        at = _parse_at(data.get("at"))
        queued = _is_queued(data.get("queued"))

        async def add() -> dict:
            # Из очереди — сначала ответ: при сбое в ленту ничего не кладём
            in_item = None if queued else await redline.feed.add("in", "text", text)  # type: ignore[union-attr]
            reply = await redline.dialog.reply(text)  # type: ignore[union-attr]
            if in_item is None:
                if reply.failed:
                    raise _NotRecorded(reply.text)
                in_item = await redline.feed.add("in", "text", text)  # type: ignore[union-attr]
            out_item = await redline.feed.add("out", "reply", reply.text,  # type: ignore[union-attr]
                                             actions=reply.actions, image=reply.image)
            if reply.trips:
                _push_trips(out_item)
            return {"items": [in_item, out_item]}

        if data.get("request_id") is None and at is None and not queued:
            return web.json_response(await _once_unheard(request, text.casefold(), add))
        return await _once(data.get("request_id"), add, at)

    async def redline_device_save(request: web.Request) -> web.Response:
        """Зарегистрировать устройство для push (как setPusher у Matrix-клиента)."""
        data = await _json(request)
        app_id = data.get("app_id")
        pushkey = data.get("pushkey")
        dev_data = data.get("data")
        if not isinstance(app_id, str) or not (1 <= len(app_id) <= 64):
            return web.json_response({"error": "app_id: строка 1..64"}, status=400)
        if not isinstance(pushkey, str) or not (1 <= len(pushkey) <= 4096):
            return web.json_response({"error": "pushkey: строка 1..4096"}, status=400)
        if not isinstance(dev_data, dict):
            return web.json_response({"error": "data: нужен объект"}, status=400)
        # Ограничиваем размер data по сериализованному JSON, чтобы не класть в БД мегабайты
        raw = json.dumps(dev_data, ensure_ascii=False, separators=(",", ":"))
        if len(raw.encode("utf-8")) > 4096:
            return web.json_response({"error": "data: слишком большой (макс 4096 байт JSON)"}, status=400)
        await redline.feed.save_device(app_id, pushkey, dev_data)  # type: ignore[union-attr]
        return web.json_response({"ok": True})

    async def redline_device_delete(request: web.Request) -> web.Response:
        """Удалить устройство для push."""
        data = await _json(request)
        pushkey = data.get("pushkey")
        if not isinstance(pushkey, str) or not (1 <= len(pushkey) <= 4096):
            return web.json_response({"error": "pushkey: строка 1..4096"}, status=400)
        await redline.feed.delete_devices([pushkey])  # type: ignore[union-attr]
        return web.json_response({"ok": True})

    async def redline_channel(_: web.Request) -> web.Response:
        """Канал уведомлений всегда Redline (эндпоинт оставлен для совместимости)."""
        return web.json_response({"channel": "redline"})

    # ------------------------------------------------------------------ главный экран Redline
    async def redline_dashboard(_: web.Request) -> web.Response:
        """Один JSON для всего главного экрана: режим, счётчик, еда, вода, мониторинг, задачи, фраза.

        Каждая часть собирается независимо (см. mari/redline/dashboard.py): сбой одной части
        (календарь, Google Tasks, файл мониторинга) не ломает весь ответ — там будет null/пусто.
        """
        result = await dashboard.build_dashboard(
            food=redline.dialog.food,  # type: ignore[union-attr]
            settings=redline.settings,  # type: ignore[union-attr]
            vahta=redline.vahta,  # type: ignore[union-attr]
            reminders=redline.reminders,  # type: ignore[union-attr]
            calendar=redline.calendar,  # type: ignore[union-attr]
            tasks=redline.tasks,  # type: ignore[union-attr]
            tasks_cache=tasks_cache,
            feed=redline.feed,  # type: ignore[union-attr]
            monitor_state=monitor_state,
            trips=redline.trips,  # type: ignore[union-attr]
            hexes=hexes,
        )
        try:  # окно «пора внести еду»: сбой не должен ронять экран
            due = await meal_prompt.current()  # type: ignore[union-attr]
            result["meal_due"] = due.to_json() if due is not None else None
        except Exception:  # noqa: BLE001
            log.exception("API Redline: окно еды")
            result["meal_due"] = None
        try:  # окно цинка/воды на вахте: сбой не должен ронять экран
            if redline.vahta is None:
                result["vahta_due"] = None
            else:
                checks = await redline.vahta.open_due()  # type: ignore[union-attr]
                if checks:
                    c = checks[0]
                    from redhead.bot.vahta_loop import nag_actions, nag_text
                    from redhead.vahta.service import CHECKS_BY_KEY
                    meal = CHECKS_BY_KEY[c.meal]
                    result["vahta_due"] = {
                        "check_id": c.id,
                        "kind": meal.kind,
                        "text": nag_text(meal, max(c.sends - 1, 0)),
                        "actions": nag_actions(c),
                    }
                else:
                    result["vahta_due"] = None
        except Exception:  # noqa: BLE001
            log.exception("API Redline: окно вахты")
            result["vahta_due"] = None
        return web.json_response(result)

    # ------------------------------------------------------------------ окно «пора внести еду»
    async def _meal_args(request: web.Request) -> tuple[str, str]:
        data = await _json(request)
        key, day = data.get("key"), data.get("day")
        if not isinstance(key, str) or not isinstance(day, str) or not (1 <= len(key) <= 32) or len(day) != 10:
            raise web.HTTPBadRequest(text="key и day (YYYY-MM-DD) обязательны")
        return key, day

    async def redline_meal_snooze(request: web.Request) -> web.Response:
        """«Позже»: окно спрятать на 15 минут. 409 — приём уже не ждёт (внесён или кончился)."""
        key, day = await _meal_args(request)
        until = await meal_prompt.snooze(key, day)  # type: ignore[union-attr]
        if until is None:
            return web.json_response({"error": "Этот приём уже не ждёт записи"}, status=409)
        return web.json_response({"ok": True, "until": to_iso(until)})

    async def redline_meal_skip(request: web.Request) -> web.Response:
        """«Не ел»: окно до следующего приёма не показывать (на вахте — и проверку закрыть)."""
        key, day = await _meal_args(request)
        if not await meal_prompt.skip(key, day):  # type: ignore[union-attr]
            return web.json_response({"error": "Этот приём уже не ждёт записи"}, status=409)
        return web.json_response({"ok": True})

    async def _water_response() -> dict:
        """Блок воды для ответа /water и /water/undo: сводка дня + ближайшее напоминание."""
        food = redline.dialog.food  # type: ignore[union-attr]
        summary = await food.summary(await food.today())
        next_at = await dashboard.compute_next_water(food.clock(), redline.settings,  # type: ignore[union-attr]
                                                     redline.vahta, redline.reminders)  # type: ignore[union-attr]
        return dashboard.water_block(summary, next_at)

    async def redline_history(request: web.Request) -> web.Response:
        """История еды, воды или сна: ?kind=food|water|sleep&day=YYYY-MM-DD (по умолчанию — сегодня)."""
        kind = request.query.get("kind", "")
        if kind not in ("food", "water", "sleep"):
            return web.json_response({"error": "kind: food, water или sleep"}, status=400)
        if kind == "sleep" and hexes is None:
            return web.json_response({"error": "Сон не подключён"}, status=404)
        food = redline.dialog.food  # type: ignore[union-attr]
        raw = request.query.get("day")
        try:
            day = date.fromisoformat(raw) if raw else await food.today()
        except ValueError:
            return web.json_response({"error": "day: дата YYYY-MM-DD"}, status=400)
        if day > await food.today():
            return web.json_response({"error": "Будущее ещё не наступило"}, status=400)
        if kind == "sleep":
            return web.json_response(await dashboard.sleep_history_block(hexes, day, await food.today()))
        return web.json_response(await dashboard.history_block(food, kind, day))

    async def redline_water(request: web.Request) -> web.Response:
        """Записать воду из Redline как обычную запись воды: то же, что «вода 300» в ленте.

        Тело: {"ml": 50..2000, "request_id"?: str, "at"?: ISO 8601}. Помимо записи закрываем
        ждущие напоминания о воде (хук on_water), но не для старых оффлайн-записей (>60 мин).
        Ответ: {"water": {...}, "undo_id": id}.
        """
        data = await _json(request)
        ml = data.get("ml")
        if isinstance(ml, bool) or not isinstance(ml, int) or not 50 <= ml <= 2000:
            return web.json_response({"error": "ml: целое число от 50 до 2000 мл"}, status=400)
        at = _parse_at(data.get("at"))
        food = redline.dialog.food  # type: ignore[union-attr]

        async def add() -> dict:
            water = await food.add_water(ml)
            # Как в RedlineDialog._reply для «вода N»: закрываем напоминания о воде (вода уже записана)
            hook = redline.dialog.on_water  # type: ignore[union-attr]
            if hook is not None and not skip_reminder_close.get():
                try:
                    await hook()
                except Exception:  # noqa: BLE001 — вода сохранена, напоминание вторично
                    log.exception("API Redline: не удалось закрыть напоминания о воде")
            return {"water": await _water_response(), "undo_id": water.id}

        return await _once(data.get("request_id"), add, at)

    async def _undo_request(rid: str) -> None:
        """Удалить воду, записанную запросом rid; ещё не записана — оставить отметку «отменено»."""
        while True:
            async with requests_lock:
                entry = requests_seen.get(rid)
                if entry is None or entry[0].done():
                    stored = await _stored_response(rid)
                    if stored is None:
                        requests_seen.pop(rid, None)
                        async with lock:
                            await db.execute(
                                "INSERT OR REPLACE INTO redline_requests(request_id, response, created_at) "
                                "VALUES (?, ?, ?)", (rid, '{"undone":true}', to_iso(utcnow())))
                            await db.commit()
                    break
            await asyncio.wait([entry[0]])  # запись в пути — дождаться и удалить
        if stored is not None and isinstance(stored.get("undo_id"), int):
            await redline.dialog.food.delete_water(stored["undo_id"])  # type: ignore[union-attr]

    async def redline_water_undo(request: web.Request) -> web.Response:
        """Отменить запись воды по undo_id (та же отмена, что «↩️ Отменить» в Telegram)
        или по request_id записи (клиент не знает, дошла ли она)."""
        data = await _json(request)
        if "request_id" in data:
            rid = data["request_id"]
            if not isinstance(rid, str) or not 1 <= len(rid) <= MAX_REQUEST_ID:
                return web.json_response({"error": "request_id: строка 1..64"}, status=400)
            await _undo_request(rid)
            return web.json_response({"water": await _water_response()})
        raw = data.get("undo_id")
        if isinstance(raw, bool):
            raise web.HTTPBadRequest(text="undo_id: нужен номер записи воды")
        try:
            water_id = int(raw)
        except (TypeError, ValueError):
            return web.json_response({"error": "undo_id: нужен номер записи воды"}, status=400)
        food = redline.dialog.food  # type: ignore[union-attr]
        removed = await food.delete_water(water_id)
        if removed is None:
            return web.json_response({"error": "Запись воды не найдена или уже удалена"}, status=404)
        return web.json_response({"water": await _water_response()})

    async def redline_mode(request: web.Request) -> web.Response:
        """Переключить режим: home | vahta | night — те же функции, что у карточки /vahta.

        home — выключить вахту (пояс вернётся прежний), vahta — включить с дневной сменой,
        night — включить с ночной. Смена и включение сами переключают часовой пояс вахты.
        """
        data = await _json(request)
        mode = data.get("mode")
        if mode == "session":
            return web.json_response({"error": "Режим «Сессия» появится на этапе 2"}, status=400)
        if mode not in ("home", "vahta", "night"):
            return web.json_response({"error": "mode: home | vahta | night"}, status=400)
        vahta = redline.vahta  # type: ignore[union-attr]
        if vahta is None:
            return web.json_response({"error": "Режим вахты не подключён"}, status=400)
        if mode == "home":
            if await vahta.is_on():
                await vahta.disable()  # закроет открытые проверки и вернёт прежний пояс
        else:
            if not await vahta.is_on():
                await vahta.enable()
            target = "night" if mode == "night" else "day"
            if (await vahta.shift()).key != target:
                await vahta.set_shift(target)
        return web.json_response({"mode": dashboard.mode_value(await vahta.is_on(), await vahta.shift())})

    async def redline_tz(request: web.Request) -> web.Response:
        """Пояс телефона с экрана RedHead — напоминания идут по нему (на вахте — по поясу вахты)."""
        name = (await _json(request)).get("tz")
        try:
            ZoneInfo(name)
        except (TypeError, ValueError, OSError, KeyError):  # ZoneInfoNotFoundError — KeyError
            return web.json_response({"error": "tz: имя пояса IANA"}, status=400)
        vahta = redline.vahta  # type: ignore[union-attr]
        if vahta is None:
            return web.json_response({"error": "Режим вахты не подключён"}, status=400)
        return web.json_response({"tz": await vahta.set_phone_tz(name)})

    async def redline_nag(_: web.Request) -> web.Response:
        """Ждёт ли напоминание ответа: по этому телефон прекращает вибрацию."""
        return web.json_response(await nag.waiting(redline.settings, meal_prompt, redline.vahta))  # type: ignore[union-attr]

    async def redline_wake(request: web.Request) -> web.Response:
        """Телефон разблокировали после простоя: пора ли показать утреннее сообщение на весь экран."""
        q = request.query
        try:
            idle = float(q.get("idle_min", ""))
            moves = int(q.get("moves", "0"))
        except ValueError:
            return web.json_response({"error": "idle_min и moves — числа"}, status=400)
        if not 0 <= idle < 1e6:
            return web.json_response({"error": "idle_min вне диапазона"}, status=400)
        return web.json_response(await wake.check(
            redline.settings, idle, now=datetime.now(timezone.utc), moves=moves,  # type: ignore[union-attr]
            charged=q.get("charged") == "1", alarm=q.get("alarm") == "1"))

    async def redline_sleep(request: web.Request) -> web.Response:
        """Утренний экран ждёт сон: пришёл ли он за время простоя телефона. Не пришёл — просим mi-sleep сходить в облако."""
        try:
            idle = float(request.query.get("idle_min", ""))
        except ValueError:
            return web.json_response({"error": "idle_min — число"}, status=400)
        if not 0 <= idle <= wake.MAX_H * 60:
            return web.json_response({"error": "idle_min вне диапазона"}, status=400)
        ready = await wake.slept(redline.settings, idle, now=datetime.now(timezone.utc))  # type: ignore[union-attr]
        if not ready:
            sleep_wanted.set()
        return web.json_response({"ready": ready})

    async def redline_morning(_: web.Request) -> web.Response:
        """Утреннее сообщение, собранное сейчас: экран открывают в любое время, отправка по расписанию не меняется."""
        service = redline.dialog.plans  # type: ignore[union-attr]
        if service is None:
            return web.json_response({"error": "утреннее сообщение не настроено"}, status=404)
        return web.json_response(await service.compose_now(redline.dialog.food, hexes, redline.trips))  # type: ignore[union-attr]

    async def redline_mute(request: web.Request) -> web.Response:
        """Мут напоминаний с экрана: day — до конца дня (ночная смена — до конца смены),
        forever — бессрочно, off — снять. Ответ — тот же блок, что в dashboard."""
        data = await _json(request)
        value = data.get("mute")
        settings = redline.settings  # type: ignore[union-attr]
        if value == "day":
            await mute_mod.mute_day(settings)
        elif value == "forever":
            await mute_mod.mute_forever(settings)
        elif value == "off":
            await mute_mod.unmute(settings)
        else:
            return web.json_response({"error": "mute: day | forever | off"}, status=400)
        return web.json_response({"mute": await mute_mod.mute_block(settings)})

    async def redline_layout_get(_: web.Request) -> web.Response:
        """Макет главного экрана из настроек (JSON или null, если не задан/испорчен)."""
        raw = await redline.settings.get(REDLINE_LAYOUT_KEY)  # type: ignore[union-attr]
        layout = None
        if raw:
            try:
                layout = json.loads(raw)
            except ValueError:
                layout = None
        return web.json_response({"layout": layout})

    async def redline_layout_put(request: web.Request) -> web.Response:
        """Сохранить макет главного экрана. Проверка: объект с slots (≤30 мест {id≤40, slot≤20}).

        Тело не больше 16 КБ — макет экрана небольшой, это защита от случайной мегабайтной отправки.
        """
        if request.content_length is not None and request.content_length > MAX_LAYOUT_BYTES:
            return web.json_response({"error": "Макет слишком большой (макс 16 КБ)"}, status=400)
        data = await _json(request)
        layout = data.get("layout")
        if not _valid_layout(layout):
            return web.json_response(
                {"error": "layout: объект с slots — до 30 мест, у каждого id (до 40 символов) и "
                          "slot (до 20 символов)"}, status=400)
        raw = json.dumps(layout, ensure_ascii=False, separators=(",", ":"))
        if len(raw.encode("utf-8")) > MAX_LAYOUT_BYTES:
            return web.json_response({"error": "Макет слишком большой (макс 16 КБ)"}, status=400)
        await redline.settings.set(REDLINE_LAYOUT_KEY, raw)  # type: ignore[union-attr]
        return web.json_response({"layout": layout})

    async def redline_photo(request: web.Request) -> web.Response:
        """Фото еды (multipart, поле image; JPEG/PNG/WebP ≤10 МБ) → порция и две записи в ленту.

        Успех: items = [«📷 Фото еды» от владельца, ответ Мари с карточкой порции]. Если модель
        с «зрением» недоступна или еды не видно — 200 и текстовый ответ Мари (как в Telegram).
        Поле caption принимается, но пока не используется: оценщик принимает только картинку.
        """
        if not (request.content_type or "").startswith("multipart/"):
            return web.json_response({"error": "Нужен multipart/form-data с полем image"}, status=400)
        try:
            reader = await request.multipart()
        except Exception:  # noqa: BLE001 — битая форма от клиента
            return web.json_response({"error": "Не удалось прочитать форму"}, status=400)
        image: bytes | None = None
        content_type = ""
        request_id = ""
        at_raw = ""
        queued = False
        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name == "queued":
                queued = _is_queued((await _read_limited(part, 8) or b"").decode("ascii", errors="ignore"))
            elif part.name == "image":
                content_type = (part.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                image = await _read_limited(part, MAX_PHOTO_BYTES)
                if image is None:
                    return web.json_response({"error": "Фото больше 10 МБ"}, status=400)
            elif part.name == "request_id":
                request_id = (await _read_limited(part, MAX_REQUEST_ID) or b"").decode("ascii", errors="ignore")
            elif part.name == "at":
                at_raw = (await _read_limited(part, 64) or b"").decode("utf-8", errors="ignore")
            else:
                await part.read()  # caption и прочее: дочитываем, но не используем
        if not image:
            return web.json_response({"error": "Поле image с фотографией обязательно"}, status=400)
        if content_type not in PHOTO_TYPES:
            return web.json_response({"error": "Фото должно быть JPEG, PNG или WebP"}, status=400)

        return await _once(request_id, lambda: _add_photo(image, queued), _parse_at(at_raw))

    async def _add_photo(image: bytes, queued: bool = False) -> dict:
        food = redline.dialog.food  # type: ignore[union-attr]
        # Запись «фото пришло» — как «in» у текстового сообщения (kind=photo)
        # Из очереди — только после успеха: при сбое в ленту ничего не кладём
        async def add_in() -> dict:
            return await redline.feed.add("in", "photo", "📷 Фото еды")  # type: ignore[union-attr]

        in_item = None if queued else await add_in()

        async def out(text: str) -> dict:
            """Порция не записана: из очереди — 422, иначе обычный ответ."""
            if queued:
                raise _NotRecorded(text)
            item = await redline.feed.add("out", "reply", text)  # type: ignore[union-attr]
            return {"items": [in_item, item]}

        async def out_reply(reply) -> dict:
            first = in_item or await add_in()
            item = await redline.feed.add("out", "reply", reply.text,  # type: ignore[union-attr]
                                          actions=reply.actions, image=reply.image)
            return {"items": [first, item]}

        try:
            items = await food.estimator.items_from_photo(image)
        except LLMUnavailable:
            # Как ответ бота: модель для фото не настроена (LLM_VISION_MODEL)
            return await out(
                "На фото не нашла ни списка товаров, ни этикетки. Чтобы считать фото тарелки, нужна "
                "модель с «зрением» (LLM_VISION_MODEL на сервере, см. README). Пока можно написать "
                "текстом: «хочу гречка 150 г и котлета».")
        except Exception:  # noqa: BLE001 — внутренняя ошибка оценщика не должна давать 500
            log.exception("API Redline: фото не распознано")
            return await out("Не получилось посчитать фото: внутренняя ошибка, попробуйте ещё раз.")
        if not items:
            return await out("Не нашла на фото еды. Напишите текстом, что это и сколько грамм.")
        meal = await food.create_meal_from_items(redline.dialog.chat_id, items, after_meal=True)  # type: ignore[union-attr]
        if meal is None:
            return await out("Не нашла на фото еды. Напишите текстом, что это и сколько грамм.")
        return await out_reply(await redline.dialog.meal_reply(meal))  # type: ignore[union-attr]

    def _trips():
        if redline.trips is None:  # type: ignore[union-attr]
            raise web.HTTPNotFound()
        return redline.trips  # type: ignore[union-attr]

    async def redline_ticket(request: web.Request) -> web.Response:
        """PDF-билет (multipart, поле file, ≤10 МБ) → поездка и две записи в ленту."""
        trips = _trips()
        if not (request.content_type or "").startswith("multipart/"):
            return web.json_response({"error": "Нужен multipart/form-data с полем file"}, status=400)
        pdf: bytes | None = None
        try:
            reader = await request.multipart()
            while True:
                part = await reader.next()
                if part is None:
                    break
                if part.name == "file":
                    pdf = await _read_limited(part, MAX_TICKET_BYTES)
                    if pdf is None:
                        return web.json_response({"error": "Билет больше 10 МБ"}, status=400)
                else:
                    await part.read()
        except Exception:  # noqa: BLE001 — битая форма от клиента
            return web.json_response({"error": "Не удалось прочитать форму"}, status=400)
        if not pdf:
            return web.json_response({"error": "Поле file с билетом обязательно"}, status=400)
        if not pdf.startswith(b"%PDF-"):
            return web.json_response({"error": "Билет должен быть в формате PDF"}, status=400)

        data = await asyncio.to_thread(parse_ticket, pdf, trips.clock())
        in_item = await redline.feed.add("in", "ticket", "🎫 Билет")  # type: ignore[union-attr]
        if data is None:
            item = await redline.feed.add("out", "reply", trip_texts.NOT_RECOGNISED)  # type: ignore[union-attr]
        else:
            trip = await trips.add(data, pdf)
            item = await redline.feed.add(  # type: ignore[union-attr]
                "out", "trip", "Нашла в билете:\n" + trip_texts.card(trip), actions=trip_texts.actions(trip["id"]))
            _push_trips(item)
        return web.json_response({"items": [in_item, item]})

    async def redline_ticket_get(request: web.Request) -> web.StreamResponse:
        try:
            trip_id = int(request.match_info["id"])
        except ValueError:
            raise web.HTTPNotFound()
        path = await _trips().ticket_path(trip_id)
        if path is None:
            raise web.HTTPNotFound()
        return web.FileResponse(path, headers={"Content-Type": "application/pdf", "Cache-Control": "private, no-store"})

    async def redline_trip(request: web.Request) -> web.Response:
        """Задержка или удаление поездки. Ответ — актуальный список поездок."""
        trips = _trips()
        data = await _json(request)
        trip_id, action, minutes = data.get("id"), data.get("action"), data.get("minutes")
        if type(trip_id) is not int or action not in ("delay", "delete"):
            return web.json_response({"error": "нужны id (число) и action: delay | delete"}, status=400)
        if action == "delay":
            if type(minutes) is not int or not MIN_DELAY <= minutes <= MAX_DELAY:
                return web.json_response({"error": f"minutes: целое {MIN_DELAY}..{MAX_DELAY}"}, status=400)
            trip = await trips.delay(trip_id, minutes)
        else:
            trip = await trips.delete(trip_id)
        if trip is None:
            return web.json_response({"error": "Поездка не найдена"}, status=404)
        text = ("Учла задержку.\n" + trip_texts.card(trip) if action == "delay"
                else "🗑 Поездку удалила: " + trip_texts.title(trip))
        item = await redline.feed.add(  # type: ignore[union-attr]
            "out", "trip", text, actions=trip_texts.actions(trip_id) if action == "delay" else None)
        _push_trips(item)
        return web.json_response({"trips": await trips.upcoming()})

    async def redline_action(request: web.Request) -> web.Response:
        """Нажатие кнопки в ленте: выполнить действие, убрать кнопки, положить ответ в ленту.

        Тело: {"item_id": id сообщения с кнопками, "action": "rv:d:12"}. Устаревшее или
        неизвестное действие — 409 (кнопки у сообщения всё равно убираются клиентом).
        item_id == 0 — нажатие вне ленты (например, из окна на экране): запись ищем по action.
        """
        data = await _json(request)
        item_id, action = data.get("item_id"), data.get("action")
        if isinstance(item_id, bool) or not isinstance(item_id, int) or item_id < 0:
            return web.json_response({"error": "item_id: номер сообщения"}, status=400)
        if not isinstance(action, str) or not (1 <= len(action) <= 200):
            return web.json_response({"error": "action: строка 1..200"}, status=400)
        reply = await redline.dialog.handle_action(action)  # type: ignore[union-attr]
        if reply is None:
            return web.json_response({"error": "Действие уже не актуально"}, status=409)
        cleared = item_id
        if item_id == 0:
            found = await redline.feed.find_action(action)  # type: ignore[union-attr]
            if found is not None:
                cleared = found
                await redline.feed.clear_actions(found)  # type: ignore[union-attr]
        else:
            await redline.feed.clear_actions(item_id)  # type: ignore[union-attr]
        # Ответ на нажатие — только в ленту, без пуша: владелец и так смотрит на экран
        item = await redline.feed.add("out", "reply", reply.text,  # type: ignore[union-attr]
                                      actions=reply.actions, image=reply.image)
        if reply.trips:
            _push_trips(item)
        return web.json_response({"items": [item] if item else [], "cleared": cleared})

    async def ginger_message(request: web.Request) -> web.Response:
        """Как redline_message, но для Telegram-бота Ginger. if_food — сообщение начинается со
        слова-сигнала: если еды в нём нет, ничего не пишем и отвечаем no_food (это заметка)."""
        data = await _json(request)
        text = data.get("text")
        if not isinstance(text, str) or not (1 <= len(text.strip()) <= 2000):
            return web.json_response({"error": "text: нужна строка от 1 до 2000 символов"}, status=400)
        text, if_food = text.strip(), bool(data.get("if_food"))
        step = await tg.text(text, data.get("answer"))  # type: ignore[union-attr]
        if step is not None:
            return web.json_response(step)
        reply = await redline.dialog.reply(text, require_food=if_food)  # type: ignore[union-attr]
        if if_food and reply.text == NO_FOOD_TEXT:
            return web.json_response({"no_food": True, "items": []})
        in_item = await redline.feed.add("in", "text", text)  # type: ignore[union-attr]
        out_item = await redline.feed.add("out", "reply", reply.text,  # type: ignore[union-attr]
                                         actions=reply.actions, image=reply.image)
        if text.casefold() == "итоги подробно":
            out_item = {**out_item, "rows": await tg.day_rows()}  # type: ignore[union-attr]
        return web.json_response({"items": [in_item, out_item]})

    async def ginger_action(request: web.Request) -> web.StreamResponse:
        data = await _json(request)
        action = data.get("action")
        if isinstance(action, str) and 1 <= len(action) <= 200:
            step = await tg.action(action)  # type: ignore[union-attr]
            if step is not None:
                return web.json_response(step)
        return await redline_action(request)

    async def ginger_photo(request: web.Request) -> web.Response:
        """Фото (тело запроса — сама картинка): этикетка, скриншот заказа, чек или тарелка."""
        image = await request.read()
        if not image or len(image) > MAX_PHOTO_BYTES:
            return web.json_response({"error": "Фото пустое или больше 10 МБ"}, status=400)
        q = request.query
        step = await tg.photo(image, q.get("answer"), q.get("after") == "1", q.get("append") == "1")  # type: ignore[union-attr]
        return web.json_response(step)

    async def redline_note(request: web.Request) -> web.Response:
        """Заметка Obsidian из Redline: multipart с полем text и файлами (до 10, по 20 МБ)."""
        if not (request.content_type or "").startswith("multipart/"):
            return web.json_response({"error": "Нужен multipart/form-data"}, status=400)
        try:
            reader = await request.multipart()
        except Exception:  # noqa: BLE001 — битая форма от клиента
            return web.json_response({"error": "Не удалось прочитать форму"}, status=400)
        text, files, request_id, at_raw = "", [], "", ""
        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name == "text":
                raw = await _read_limited(part, MAX_NOTE_TEXT * 4)
                if raw is None:
                    return web.json_response({"error": "Текст заметки слишком длинный"}, status=400)
                text = raw.decode("utf-8", errors="replace")
                continue
            if part.name == "request_id":
                request_id = (await _read_limited(part, MAX_REQUEST_ID) or b"").decode("ascii", errors="ignore")
                continue
            if part.name == "at":
                at_raw = (await _read_limited(part, 64) or b"").decode("utf-8", errors="ignore")
                continue
            name = part.filename or part.name or "file"
            content_type = (part.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip().lower()
            blob = await _read_limited(part, MAX_NOTE_FILE)
            if blob is None:
                return web.json_response({"error": f"Файл «{name}» больше 20 МБ"}, status=400)
            files.append(IncomingFile(name, content_type, blob))
            if len(files) > MAX_FILES:
                return web.json_response({"error": f"Не больше {MAX_FILES} файлов в заметке"}, status=400)

        async def add() -> dict:
            note_name = await notes.add(text, files)  # type: ignore[union-attr]
            # В ленту: что ушло в заметки и подтверждение — как у текстовой «заметка: …»
            shown = text.strip() or ""
            if files:
                names = ", ".join(f.name for f in files)
                shown = f"{shown}\n📎 {names}" if shown else f"📎 {names}"
            in_item = await redline.feed.add("in", "text", shown or "📎 заметка")  # type: ignore[union-attr]
            out_item = await redline.feed.add("out", "reply", "📝 Сохранила в заметки")  # type: ignore[union-attr]
            return {"ok": True, "note": note_name, "items": [in_item, out_item]}

        try:
            return await _once(request_id, add, _parse_at(at_raw))
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def redline_media(request: web.Request) -> web.StreamResponse:
        """Файл из media по имени (картинки /hex и т. п.). Только простые имена, без путей."""
        name = request.match_info["name"]
        if not _MEDIA_RE.match(name) or name in {".", ".."}:
            raise web.HTTPNotFound()
        path = (media_root / name).resolve()
        if not path.is_relative_to(media_root) or not path.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(path)

    # ------------------------------------------------------------------ Redline ID (2FA)
    idp_expected = f"Bearer {idp_hook_token}".encode()

    async def idp_confirm(request: web.Request) -> web.Response:
        """Вход в Redline ID: показать владельцу кнопки с числами в ленте RedHead."""
        # Свой токен (общий с Redline ID), а не DELIVERY_TOKEN забиралки; в журнал не пишем
        given = request.headers.get("Authorization", "").encode()
        if not hmac.compare_digest(given, idp_expected):
            log.warning("API Redline ID: отказ в доступе с %s", request.remote)
            return web.json_response({"error": "unauthorized"}, status=401)
        data = await _json(request)
        login_id, user, ip, ua, choices = (data.get(k) for k in ("id", "user", "ip", "ua", "choices"))
        if not (isinstance(login_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{8,64}", login_id)
                and isinstance(user, str) and isinstance(ip, str) and isinstance(ua, str)
                and isinstance(choices, list) and len(choices) == 3
                and all(isinstance(n, int) and not isinstance(n, bool) and 10 <= n <= 99 for n in choices)):
            return web.json_response({"error": "Некорректный запрос"}, status=400)
        text = (f"🔐 Вход в Redline ID\nКто: {user}\nIP: {ip}\nБраузер: {ua[:80]}\n"
                "Нажмите число, которое показано на странице входа. Если входите не вы — «Это не я».")
        actions = [{"label": str(n), "action": f"id:{login_id}:{n}"} for n in choices]
        actions.append({"label": "Это не я", "action": f"id:{login_id}:no"})
        await redline.notify("login", text, section="login", actions=actions)  # type: ignore[union-attr]
        return web.json_response({"ok": True})

    app = web.Application(middlewares=[auth, redline_auth], client_max_size=MAX_BODY)
    app.router.add_get("/api/v1/health", health)
    app.router.add_get("/api/v1/inbox/pending", pending)
    if redline is not None:  # Telegram-бот Ginger: тот же диалог, токен — DELIVERY_TOKEN
        app.router.add_post("/api/v1/ginger/message", ginger_message)
        app.router.add_post("/api/v1/ginger/action", ginger_action)
        app.router.add_post("/api/v1/ginger/photo", ginger_photo)
        app.router.add_get("/api/v1/ginger/media/{name}", redline_media)
    app.router.add_get("/api/v1/inbox/wait", inbox_wait)
    app.router.add_get("/api/v1/inbox/attachments/{id}", attachment)
    app.router.add_post("/api/v1/inbox/ack", inbox_ack)
    app.router.add_get("/api/v1/daily/dirty", daily_dirty)
    app.router.add_post("/api/v1/daily/ack", daily_ack)
    app.router.add_post("/api/v1/daily/error", daily_error)
    app.router.add_post("/plan", plan)  # путь — как просил владелец (SPEC 0.13)
    app.router.add_post("/health", health_ingest)  # часы через Health Connect (SPEC 0.15)
    app.router.add_get("/health/wait", health_wait)
    app.router.add_post("/hex", hex_metrics)  # рядом с /plan: его тоже шлёт кайдзен (SPEC 0.14)
    # Канал Redline (SPEC 0.36): регистрируем только когда сервис передан
    if redline is not None:
        app.router.add_get("/api/v1/redline/summary", redline_summary)
        app.router.add_get("/api/v1/redline/feed", redline_feed)
        app.router.add_get("/api/v1/redline/wait", redline_wait)
        app.router.add_get("/api/v1/redline/monitor", redline_monitor)
        app.router.add_post("/api/v1/redline/monitor", redline_monitor_set)
        app.router.add_get("/api/v1/redline/diagnostics", redline_diagnostics)
        app.router.add_post("/api/v1/redline/message", redline_message)
        app.router.add_post("/api/v1/redline/devices", redline_device_save)
        app.router.add_delete("/api/v1/redline/devices", redline_device_delete)
        app.router.add_post("/api/v1/redline/channel", redline_channel)
        # Главный экран и действия с него (дашборд, вода, режим, макет, фото)
        app.router.add_get("/api/v1/redline/dashboard", redline_dashboard)
        app.router.add_get("/api/v1/redline/history", redline_history)
        app.router.add_post("/api/v1/redline/water", redline_water)
        app.router.add_post("/api/v1/redline/water/undo", redline_water_undo)
        app.router.add_post("/api/v1/redline/meal/snooze", redline_meal_snooze)
        app.router.add_post("/api/v1/redline/meal/skip", redline_meal_skip)
        app.router.add_post("/api/v1/redline/mode", redline_mode)
        app.router.add_post("/api/v1/redline/tz", redline_tz)
        app.router.add_post("/api/v1/redline/mute", redline_mute)
        app.router.add_get("/api/v1/redline/nag", redline_nag)
        app.router.add_get("/api/v1/redline/wake", redline_wake)
        app.router.add_get("/api/v1/redline/morning", redline_morning)
        app.router.add_get("/api/v1/redline/sleep", redline_sleep)
        app.router.add_get("/api/v1/redline/layout", redline_layout_get)
        app.router.add_put("/api/v1/redline/layout", redline_layout_put)
        app.router.add_post("/api/v1/redline/photo", redline_photo)
        app.router.add_post("/api/v1/redline/action", redline_action)
        app.router.add_post("/api/v1/redline/note", redline_note)
        app.router.add_get("/api/v1/redline/media/{name}", redline_media)
        app.router.add_post("/api/v1/redline/ticket", redline_ticket)
        app.router.add_get("/api/v1/redline/ticket/{id}", redline_ticket_get)
        app.router.add_post("/api/v1/redline/trip", redline_trip)
    # Подтверждение входа: только с общим токеном и работающим каналом RedHead
    if idp_hook_token and redline is not None:
        app.router.add_post("/api/v1/idp/confirm", idp_confirm)
    return app
