"""Точка входа сервера RedHead.

    python -m redhead run                    — запустить сервер и API доставки (так запускает systemd)
    python -m redhead check-config           — проверить .env, ничего не запуская
    python -m redhead mark-daily 31.10.2026  — пометить дату: блок «# RedHead» обновится при следующем запуске забиралки
    python -m redhead backup                 — бэкап БД и очистка старых медиа прямо сейчас

Сервер работает только с Redline (Matrix): Telegram-бота и long polling здесь нет.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import signal
import sys

from aiohttp import web

from redhead.api.server import create_app
from redhead.bot.food_loops import food_loop
from redhead.bot.monitor_loop import monitor_loop
from redhead.bot.plan_loop import plan_loop
from redhead.bot.reminder_loop import close_water_reminders, reminder_loop
from redhead.bot.trip_loop import trip_loop
from redhead.bot.vahta_loop import vahta_loop
from redhead.config import Config
from redhead.daily.dirty import mark_dirty
from redhead.daily.render import render_day
from redhead.db.connection import open_db
from redhead.food.base import FoodBase, apply_typical_weights, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.service import FoodService
from redhead.food.websearch import WebSearchClient
from redhead.gcal import GoogleCalendarClient, Where
from redhead.gtasks import GoogleTasksClient, Task
from redhead.hex.service import HexService
from redhead.logging_setup import setup_logging
from redhead.maintenance import maintenance_loop, run_maintenance
from redhead.plans.morning import build_morning, sleep_followup
from redhead.plans.service import PlanService
from redhead.reminders.service import ReminderService
from redhead.llm.client import LLMClient
from redhead.llm.opencode import OpenCodeClient
from redhead.redline.auth import MatrixAuth
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.outbox import Outbox
from redhead.redline.meal_prompt import MealPrompt, meal_prompt_loop
from redhead.redline.push import RedlinePusher
from redhead.redline.service import RedlineService
from redhead.settings_repo import Settings
from redhead.sheets.sync import GspreadSheet, SheetSync
from redhead.timeutil import fmt_date, parse_date_ru
from redhead.trips.service import TripService
from redhead.vahta.service import VahtaService
from redhead.weather import NoForecast, Weather, for_settings

log = logging.getLogger("redhead")


async def run(cfg: Config) -> int:
    problems = cfg.problems()
    if problems:
        for p in problems:
            log.error("Конфигурация: %s", p)
        return 2
    for w in cfg.warnings():
        log.warning("Конфигурация: %s", w)
    cfg.media_dir.mkdir(parents=True, exist_ok=True)
    db = await open_db(cfg.db_path)
    runner: web.AppRunner | None = None
    maint_task = None
    food_task = None
    reminder_task = None
    plan_task = None
    vahta_task = None
    meal_task = None
    sheet_task = None
    monitor_task = None
    trip_task = None
    redline: RedlineService | None = None
    llm: LLMClient | OpenCodeClient | None = None
    vision: LLMClient | None = None
    web_search: WebSearchClient | None = None
    try:
        settings = Settings(db, cfg.default_tz)

        # RedHead: база продуктов (при первом запуске — стартовая), модель, учёт еды и воды
        added = await seed_foods(db)
        if added:
            log.info("База продуктов заполнена стартовыми данными: %s продуктов", added)
        weighted = await apply_typical_weights(db)  # и в уже заполненную базу — только пустые веса
        if weighted:
            log.info("Типичный вес штуки или порции дописан: %s продуктов", weighted)
        base = FoodBase(db)
        if cfg.opencode_url:
            # Текст — через OpenCode на этом сервере (бесплатная Big Pickle); действия модели запрещены
            llm = OpenCodeClient(cfg.opencode_url, cfg.opencode_model,
                                 cfg.opencode_password.get_secret_value(), cfg.llm_timeout_sec)
            log.info("Модель для текста: OpenCode (%s)", cfg.opencode_model)
        else:
            llm = LLMClient(cfg.llm_base_url, cfg.llm_text_model, cfg.llm_api_key.get_secret_value(),
                            cfg.llm_timeout_sec, cfg.llm_reasoning_effort)
        if not llm.configured:
            log.info("Модель не настроена: еда считается по базе продуктов, неизвестное — «досчитать позже»")
        # Модель с «зрением» для фото тарелки (этап 4). Тот же сервер, другая модель; думает дольше
        vision = LLMClient(cfg.llm_base_url, cfg.llm_vision_model, cfg.llm_api_key.get_secret_value(),
                           max(cfg.llm_timeout_sec, 120), cfg.llm_reasoning_effort)
        if not vision.configured:
            log.info("Модель для фото не настроена (LLM_VISION_MODEL): фото тарелки не считаются, "
                     "скриншоты заказов и этикетки — работают")
        # Поиск КБЖУ в интернете (Tavily): без ключа шаг просто пропускается
        web_search = WebSearchClient(cfg.tavily_api_key.get_secret_value())
        log.info("Поиск КБЖУ в интернете: %s",
                 "включён" if web_search.configured else "нет TAVILY_API_KEY — пропускаем")
        food = FoodService(db, settings, base,
                           FoodEstimator(db, base, llm, settings.lock, vision=vision, web=web_search))
        reminders = ReminderService(db, settings)  # этап 3: напоминания
        vahta = VahtaService(db, settings)  # режим «Вахта» (SPEC 0.17)

        async def day_kcal(day):  # съедено за день по учёту RedHead — калории для шестиугольника
            return (await food.summary(day)).eaten.kcal

        hexes = HexService(db, settings, day_kcal, hr_max=cfg.hex_hr_max)  # шестиугольник здоровья (SPEC 0.14)

        # Источники утреннего приветствия: погода Open-Meteo, задачи Google Tasks, место по Google Календарю.
        google_tasks = GoogleTasksClient(cfg.google_tasks_token_path)
        log.info("Google Tasks: %s", "включены" if google_tasks.configured else "нет токена — задач не будет")
        # Календарь — тот же файл токена (области tasks.readonly + calendar.readonly)
        google_calendar = GoogleCalendarClient(cfg.google_tasks_token_path)

        async def greeting_weather() -> Weather | NoForecast | None:
            return await for_settings(settings)

        async def greeting_tasks(tz: str) -> list[Task] | None:
            return await google_tasks.today(tz)

        async def greeting_where(tz: str) -> Where | None:
            return await google_calendar.where(tz)

        # План на день от кайдзена (SPEC 0.13) и одно утреннее сообщение: приветствие, погода, задачи,
        # сон и итоги вчера (SPEC 0.18). План из /plan добавляется в конец этого сообщения.
        plans = PlanService(db, settings, morning=lambda day: build_morning(food, hexes, day),
                            sleep_followup=lambda day: sleep_followup(hexes, day),
                            weather=greeting_weather, tasks=greeting_tasks, calendar=greeting_where)
        # Канал Redline (SPEC 0.36): лента + авторизация Matrix + push + диалог еды/воды
        if cfg.redline_enabled:
            redline_feed = RedlineFeed(db, settings.lock)
            redline_auth = MatrixAuth(cfg.redline_homeserver_url, cfg.redline_owner_mxid)
            redline_pusher = RedlinePusher(cfg.redline_push_url, redline_feed, cfg.redline_bot_mxid)
            monitor_state_path = cfg.data_dir / "monitor.json"
            trips = TripService(db, settings.lock, cfg.tickets_dir)
            redline_dialog = RedlineDialog(
                food, cfg.owner_chat_id,
                on_water=lambda: close_water_reminders(reminders),
                vahta=vahta,  # «принял цинк» текстом из Redline
                reminders=reminders, hexes=hexes, plans=plans, calendar=google_calendar,
                media_dir=cfg.media_dir,  # картинки /hex и файлы заметок
                monitor_state=monitor_state_path,
                trips=trips,
                idp_url=cfg.redline_id_url,
                idp_hook_token=cfg.redline_id_hook_token.get_secret_value(),
            )
            redline = RedlineService(redline_feed, redline_auth, redline_pusher, redline_dialog, settings,
                                     vahta=vahta, reminders=reminders, calendar=google_calendar,
                                     tasks=google_tasks, trips=trips)
            log.info("Redline включён (homeserver %s, владелец %s)", cfg.redline_homeserver_url, cfg.redline_owner_mxid)

        # Маршрутизатор проактивных сообщений (напоминания/вахта/план/мониторинг) — только Redline
        outbox = Outbox(settings, redline)

        async def report_error(day: str, reason: str) -> None:
            log.warning("Ежедневная заметка %s: %s", day, reason)
            await outbox.redline("daily", f"⚠️ Ежедневная заметка {day}: {reason}")

        # API доставки — в том же процессе и цикле событий, что и сервер
        app = create_app(db, cfg.delivery_token.get_secret_value(), cfg.media_dir, report_error,
                         settings.lock,
                         block_renderer=lambda day: render_day(food, day), plans=plans, hexes=hexes,
                         redline=redline,
                         redline_proxy_user_header=cfg.redline_proxy_user_header.strip(),
                         monitor_state=cfg.data_dir / "monitor.json" if cfg.monitor_enabled else None,
                         idp_hook_token=cfg.redline_id_hook_token.get_secret_value())
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        await web.TCPSite(runner, cfg.api_host, cfg.api_port).start()
        log.info("API доставки слушает %s:%s", cfg.api_host, cfg.api_port)

        maint_task = asyncio.create_task(maintenance_loop(
            db, settings, cfg.db_path, cfg.media_dir, cfg.backups_path, None
        ))
        food_task = asyncio.create_task(food_loop(food, outbox=outbox))
        reminder_task = asyncio.create_task(reminder_loop(reminders, outbox=outbox))
        plan_task = asyncio.create_task(plan_loop(plans, outbox=outbox))
        vahta_task = asyncio.create_task(vahta_loop(vahta, outbox=outbox, calendar=google_calendar))
        if redline is not None:  # окно «пора внести еду»: push дома, когда приложение закрыто
            meal_task = asyncio.create_task(meal_prompt_loop(MealPrompt(food, settings, vahta), outbox))
            trip_task = asyncio.create_task(trip_loop(redline.trips, outbox))  # type: ignore[arg-type]
        if cfg.monitor_enabled:
            # Состояние — рядом с БД: после перезапуска RedHead помнит, что лежало
            monitor_task = asyncio.create_task(monitor_loop(cfg.data_dir / "monitor.json", outbox=outbox))
        if cfg.sheets_enabled:
            sheet = GspreadSheet(cfg.google_sa_key_path, cfg.google_sheet_id, cfg.google_sheet_name)
            sheet_task = asyncio.create_task(SheetSync(db, settings.lock, sheet).run(food.changed))
            log.info("Выгрузка в Google Таблицу включена (лист «%s»)", cfg.google_sheet_name)
        else:
            log.info("Выгрузка в Google Таблицу выключена: не заданы GOOGLE_SA_KEY_PATH и GOOGLE_SHEET_ID или нет файла ключа")
        log.info("Сервер RedHead запущен")

        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, stop.set)
            except (NotImplementedError, RuntimeError, AttributeError):
                pass  # Windows: остановка по Ctrl+C / отмене задачи
        try:
            await stop.wait()
        except (KeyboardInterrupt, asyncio.CancelledError):
            pass
    finally:
        for task in (maint_task, food_task, reminder_task, plan_task, vahta_task, meal_task, sheet_task, monitor_task, trip_task):
            if task:
                task.cancel()
        if runner:
            await runner.cleanup()
        if llm is not None:
            await llm.close()
        if vision is not None:
            await vision.close()
        if web_search is not None:
            await web_search.close()
        if redline is not None:
            await redline.auth.close()
            await redline.pusher.close()
        await db.close()
        log.info("Сервер RedHead остановлен")
    return 0


async def cmd_mark_daily(cfg: Config, value: str) -> int:
    try:
        day = parse_date_ru(value)
    except ValueError:
        print("Дата должна быть в формате ДД.ММ.ГГГГ, например 31.10.2026")
        return 2
    db = await open_db(cfg.db_path)
    try:
        version = await mark_dirty(db, day)
    finally:
        await db.close()
    print(f"Дата {fmt_date(day)} помечена (версия {version}). Блок обновится при следующем запуске забиралки.")
    return 0


async def cmd_backup(cfg: Config) -> int:
    db = await open_db(cfg.db_path)
    try:
        res = await run_maintenance(db, Settings(db, cfg.default_tz), cfg.db_path, cfg.media_dir,
                                    cfg.backups_path, None)
    finally:
        await db.close()
    print(f"Бэкап: {res.backup}")
    print(f"Удалено старых медиа: {res.media_files_removed} ({res.media_bytes_freed / 1024 / 1024:.1f} МБ)")
    return 0


def main(argv: list[str] | None = None) -> int:
    # На Windows консоль бывает в cp1252 — русский текст и значки иначе падают с UnicodeEncodeError
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            pass
    parser = argparse.ArgumentParser(prog="redhead", description="RedHead — сервер помощницы в Redline")
    sub = parser.add_subparsers(dest="cmd")
    sub.add_parser("run", help="запустить сервер и API доставки")
    sub.add_parser("check-config", help="проверить .env")
    md = sub.add_parser("mark-daily", help="пометить дату для обновления блока «# RedHead»")
    md.add_argument("date", help="ДД.ММ.ГГГГ")
    sub.add_parser("backup", help="бэкап БД и очистка старых медиа сейчас")
    args = parser.parse_args(argv)

    # Файл настроек: на сервере /etc/redhead/redhead.env (его же читает systemd), при разработке — .env
    cfg = Config(_env_file=os.environ.get("REDHEAD_ENV_FILE", ".env"))
    setup_logging(cfg.log_level)
    if args.cmd == "check-config":
        problems = cfg.problems()
        for p in problems:
            print("✗", p)
        for w in cfg.warnings():
            print("⚠", w)
        if not problems:
            print("✓ Конфигурация в порядке" + (" (с предупреждениями)" if cfg.warnings() else ""))
        return 1 if problems else 0
    if args.cmd == "mark-daily":
        return asyncio.run(cmd_mark_daily(cfg, args.date))
    if args.cmd == "backup":
        return asyncio.run(cmd_backup(cfg))
    return asyncio.run(run(cfg))


if __name__ == "__main__":
    sys.exit(main())
