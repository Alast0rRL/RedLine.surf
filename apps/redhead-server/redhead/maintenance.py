"""Обслуживание сервера: ежедневный бэкап БД и очистка старых медиа (SPEC 11).

Работает внутри процесса бота (раз в час проверяет, не пора ли), поэтому отдельные
таймеры systemd не нужны. Вручную: `python -m mari backup`.

Что именно делается:
- бэкап: онлайн-копия SQLite (sqlite3 backup API — корректна при работающем боте) в
  BACKUP_DIR/mari-ГГГГ-ММ-ДД.db, хранится backup_keep последних копий (по умолчанию 14).
  Очередь (что не доставлено) лежит в той же БД. Медиафайлы в бэкап не входят: после доставки
  они есть в хранилище Obsidian, а недоставленные обычно доезжают за минуты;
- очистка медиа: файлы вложений, доставленных больше media_keep_days дней назад (по умолчанию 30),
  удаляются с сервера; в хранилище Obsidian они остаются;
- если используется локальный сервер Bot API: в его папке удаляются скачанные файлы старше
  того же срока (сам он их не удаляет — в его README механизм очистки не описан).
"""
from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import time
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

import aiosqlite

from redhead.settings_repo import Settings
from redhead.timeutil import from_iso, to_iso, utcnow

log = logging.getLogger(__name__)

CHECK_INTERVAL_SEC = 3600       # как часто проверять, не пора ли
BACKUP_EVERY = timedelta(hours=23)  # чуть меньше суток, чтобы время запуска не «уползало»
# Служебные файлы локального сервера Bot API (его база и журнал) — не трогаем никогда
_LOCAL_API_KEEP_SUFFIXES = (".binlog", ".sqlite", ".sqlite-wal", ".sqlite-shm", ".db")


@dataclass
class MaintenanceResult:
    backup: Path | None = None
    media_files_removed: int = 0
    media_bytes_freed: int = 0
    local_api_files_removed: int = 0


def _backup_sync(db_path: Path, backup_dir: Path, keep: int, day: str) -> Path:
    backup_dir.mkdir(parents=True, exist_ok=True)
    target = backup_dir / f"mari-{day}.db"
    tmp = backup_dir / f".mari-{day}.db.tmp"
    src = sqlite3.connect(db_path)
    try:
        dst = sqlite3.connect(tmp)
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    try:
        os.chmod(tmp, 0o600)  # в БД личные данные
    except OSError:
        pass
    os.replace(tmp, target)
    # Ротация: оставить keep самых новых копий (имена сортируются по дате)
    copies = sorted(backup_dir.glob("mari-????-??-??.db"))
    for old in copies[:-keep] if keep > 0 else []:
        old.unlink(missing_ok=True)
    return target


async def backup_db(db_path: Path, backup_dir: Path, keep: int) -> Path:
    day = utcnow().date().isoformat()
    return await asyncio.to_thread(_backup_sync, db_path, backup_dir, keep, day)


async def cleanup_media(db: aiosqlite.Connection, media_dir: Path, keep_days: int, lock: asyncio.Lock) -> tuple[int, int]:
    """Удалить с сервера файлы вложений, доставленных раньше keep_days дней назад. → (файлов, байт)."""
    cutoff = to_iso(utcnow() - timedelta(days=keep_days))
    cur = await db.execute(
        "SELECT a.id, a.local_path FROM inbox_attachments a JOIN inbox_messages m ON m.id = a.inbox_id "
        "WHERE m.status = 'delivered' AND m.delivered_at < ? AND a.local_path IS NOT NULL",
        (cutoff,),
    )
    rows = await cur.fetchall()
    root = media_dir.resolve()
    removed, freed = 0, 0
    for att_id, rel in rows:
        path = (root / rel).resolve()
        if path.is_relative_to(root) and path.is_file():
            freed += path.stat().st_size
            path.unlink()
            removed += 1
            parent = path.parent
            if parent != root and not any(parent.iterdir()):
                parent.rmdir()
        async with lock:
            await db.execute("UPDATE inbox_attachments SET local_path = NULL WHERE id = ?", (att_id,))
            await db.commit()
    return removed, freed


def cleanup_local_api_files(local_dir: Path, keep_days: int) -> int:
    """Удалить скачанные файлы локального сервера Bot API старше keep_days дней.

    Структура его папки: <dir>/<папка бота>/<тип>/<файл>. Удаляем только файлы на этой глубине
    (не служебные .binlog/.sqlite в корне папки бота).
    """
    if not local_dir.is_dir():
        return 0
    cutoff = time.time() - keep_days * 86400
    removed = 0
    for path in local_dir.glob("*/*/*"):
        if path.is_file() and not path.name.endswith(_LOCAL_API_KEEP_SUFFIXES) and path.stat().st_mtime < cutoff:
            try:
                path.unlink()
                removed += 1
            except OSError as exc:
                log.warning("Не удалось удалить файл локального Bot API: %s", type(exc).__name__)
    return removed


async def run_maintenance(
    db: aiosqlite.Connection,
    settings: Settings,
    db_path: Path,
    media_dir: Path,
    backup_dir: Path,
    local_api_dir: Path | None,
) -> MaintenanceResult:
    """Бэкап + очистка прямо сейчас."""
    res = MaintenanceResult()
    keep = await settings.int_setting("backup_keep", 1, 365)
    keep_days = await settings.int_setting("media_keep_days", 1, 3650)
    res.backup = await backup_db(db_path, backup_dir, keep)
    res.media_files_removed, res.media_bytes_freed = await cleanup_media(db, media_dir, keep_days, settings.lock)
    if local_api_dir is not None:
        res.local_api_files_removed = await asyncio.to_thread(cleanup_local_api_files, local_api_dir, keep_days)
    await settings.set("last_maintenance_at", to_iso(utcnow()))
    log.info(
        "Обслуживание: бэкап %s; удалено медиа %s (%.1f МБ); файлов локального Bot API %s",
        res.backup.name, res.media_files_removed, res.media_bytes_freed / 1024 / 1024, res.local_api_files_removed,
    )
    return res


async def maintenance_loop(*args) -> None:
    """Раз в час: если с прошлого обслуживания прошло больше 23 часов — выполнить."""
    db, settings = args[0], args[1]
    while True:
        try:
            last = await settings.get("last_maintenance_at")
            if last is None or utcnow() - from_iso(last) > BACKUP_EVERY:
                await run_maintenance(*args)
        except Exception as exc:  # noqa: BLE001 — обслуживание не должно ронять бота
            log.error("Ошибка обслуживания (бэкап/очистка): %s", type(exc).__name__)
            log.debug("Подробности", exc_info=True)
        await asyncio.sleep(CHECK_INTERVAL_SEC)
