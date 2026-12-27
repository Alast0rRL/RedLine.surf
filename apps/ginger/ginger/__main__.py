"""Точка входа: python -m ginger. Настройки — переменные окружения."""
from __future__ import annotations

import asyncio
import logging
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ginger.bot import create_bot, create_dispatcher
from ginger.cleanup import run_cleanup_loop
from ginger.db import DatabaseMissing, connect
from ginger.inbox.media import TelegramDownloader
from ginger.inbox.service import InboxService, ServiceConfig
from ginger.mari import COMMANDS, Mari, RedHead
from ginger.notify import TelegramNotifier
from ginger.settings_repo import Settings

log = logging.getLogger("ginger")


@dataclass
class Config:
    bot_token: str = field(repr=False)
    allowed_user_ids: list[int]
    telegram_api_base: str
    telegram_api_local: bool
    max_download_bytes: int
    data_dir: Path
    inbox_rel: str
    default_tz: str
    log_level: str
    redhead_url: str = "http://127.0.0.1:8765"
    delivery_token: str = field(default="", repr=False)


def load_config(env: dict[str, str]) -> Config:
    """ValueError с понятным текстом, если чего-то не хватает."""
    token = env.get("BOT_TOKEN", "").strip()
    if not token:
        raise ValueError("не задан BOT_TOKEN")
    try:
        ids = [int(p) for p in env.get("ALLOWED_USER_IDS", "").split(",") if p.strip()]
    except ValueError:
        raise ValueError("ALLOWED_USER_IDS — числа через запятую") from None
    if not ids:
        raise ValueError("не задан ALLOWED_USER_IDS")
    tz = env.get("DEFAULT_TZ") or "Asia/Yekaterinburg"
    try:
        ZoneInfo(tz)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(f"неизвестный часовой пояс DEFAULT_TZ: {tz}") from None
    base = env.get("TELEGRAM_API_BASE", "").strip()
    local = env.get("TELEGRAM_API_LOCAL", "").strip().lower() in ("1", "true", "yes", "on")
    if local and not base:
        raise ValueError("TELEGRAM_API_LOCAL включён, но не задан TELEGRAM_API_BASE")
    try:
        max_mb = int(env.get("MAX_DOWNLOAD_MB") or (2000 if local else 20))
    except ValueError:
        raise ValueError("MAX_DOWNLOAD_MB — целое число") from None
    rel = env.get("OBSIDIAN_INBOX_REL") or "0. Inbox/Telegram"
    return Config(
        bot_token=token, allowed_user_ids=ids, telegram_api_base=base, telegram_api_local=local,
        max_download_bytes=max_mb * 1024 * 1024, data_dir=Path(env.get("DATA_DIR") or "/data"),
        inbox_rel=rel.replace("\\", "/").strip("/"), default_tz=tz,
        log_level=env.get("LOG_LEVEL") or "INFO",
        redhead_url=env.get("REDHEAD_URL") or "http://127.0.0.1:8765",
        delivery_token=env.get("DELIVERY_TOKEN", "").strip(),
    )


async def run(cfg: Config) -> None:
    db = await connect(cfg.data_dir / "redhead.db")
    bot = None
    dp = None
    inbox = None
    api = mari = None
    tasks: list[asyncio.Task] = []
    try:
        media_dir = cfg.data_dir / "media"
        media_dir.mkdir(exist_ok=True)
        bot = create_bot(cfg.bot_token, cfg.telegram_api_base, cfg.telegram_api_local)
        settings = Settings(db, cfg.default_tz)
        notifier = TelegramNotifier(bot, settings, db)
        downloader = TelegramDownloader(bot, cfg.max_download_bytes)
        inbox = InboxService(
            db, settings, ServiceConfig(media_dir, cfg.inbox_rel, cfg.max_download_bytes),
            downloader, notifier,
        )
        if cfg.delivery_token:
            api = RedHead(cfg.redhead_url, cfg.delivery_token)
            mari = Mari(api, settings, downloader)
        else:
            log.warning("Нет DELIVERY_TOKEN: функции Мари выключены, только заметки")
        dp = create_dispatcher(cfg.allowed_user_ids, inbox, mari)
        try:
            await (bot.set_my_commands(COMMANDS) if mari else bot.delete_my_commands())
        except Exception as exc:  # noqa: BLE001 — меню не критично
            log.warning("Не удалось обновить меню команд: %s", type(exc).__name__)
        await inbox.recover()
        tasks = [
            asyncio.create_task(inbox.run_retry_loop()),
            asyncio.create_task(run_cleanup_loop(db, notifier)),
        ]
        if mari:
            tasks.append(asyncio.create_task(mari.relay_loop(bot, cfg.allowed_user_ids[0])))
        log.info("Бот запущен (long polling)")
        # Сессию закрываем сами: она нужна обработчикам, которые дорабатывают после остановки опроса
        await dp.start_polling(bot, handle_signals=True, allowed_updates=["message", "callback_query"], close_bot_session=False)
    finally:
        for task in tasks:
            task.cancel()
        # aiogram подтверждает апдейт сразу после получения — дожидаемся обработчиков, иначе
        # сообщение может потеряться. _handle_update_tasks — внутреннее поле aiogram 3.31.
        in_flight = set(getattr(dp, "_handle_update_tasks", set())) if dp else set()
        if in_flight:
            log.info("Жду завершения обработки %s сообщений", len(in_flight))
            await asyncio.wait(in_flight, timeout=15)
        if inbox:
            await inbox.albums.flush()
        if api:
            await api.close()
        if bot:
            await bot.session.close()
        await db.close()
        log.info("Бот остановлен")


def main() -> int:
    logging.basicConfig(format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stdout,
                        level=logging.INFO)
    try:
        cfg = load_config(dict(os.environ))
        logging.getLogger().setLevel(getattr(logging, cfg.log_level.upper(), logging.INFO))
        asyncio.run(run(cfg))
    except (ValueError, DatabaseMissing) as exc:
        log.error("Конфигурация: %s", exc)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
