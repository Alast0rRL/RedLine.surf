"""Бэкап БД, очистка медиа и файлов локального Bot API."""
import asyncio
import os
import sqlite3
import time
from datetime import timedelta

from redhead.config import Config
from redhead.maintenance import backup_db, cleanup_local_api_files, cleanup_media, run_maintenance
from redhead.settings_repo import Settings
from redhead.timeutil import to_iso, utcnow


async def test_backup_is_valid_copy_and_rotates(db, tmp_path):
    await Settings(db, "UTC").set("tz", "Europe/Moscow")
    dst = tmp_path / "bk"
    # Старые копии для проверки ротации
    dst.mkdir()
    for d in ("2026-01-01", "2026-01-02", "2026-01-03"):
        (dst / f"mari-{d}.db").write_bytes(b"old")
    path = await backup_db(tmp_path / "test.db", dst, keep=2)
    con = sqlite3.connect(path)
    assert con.execute("SELECT value FROM settings WHERE key='tz'").fetchone()[0] == "Europe/Moscow"
    con.close()
    assert sorted(p.name for p in dst.glob("mari-*.db")) == ["mari-2026-01-03.db", path.name]
    # Права «только владелец» — только на Linux (сервер): Windows прав Unix не хранит, chmod там
    # меняет лишь флаг «только чтение» (https://docs.python.org/3/library/os.html#os.chmod)
    if os.name == "posix":
        assert oct(path.stat().st_mode & 0o777) == "0o600"


async def seed_attachment(db, media, inbox_id: int, rel: str, data: bytes = b"x") -> None:
    path = media / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    await db.execute(
        "INSERT INTO inbox_attachments (inbox_id, position, kind, subfolder, file_name, size_bytes, "
        "sha256, local_path, status) VALUES (?, 0, 'photo', 'photos', ?, ?, NULL, ?, 'ok')",
        (inbox_id, path.name, len(data), rel),
    )
    await db.commit()


async def test_cleanup_only_old_delivered_media(db, tmp_path):
    now = to_iso(utcnow())
    old = to_iso(utcnow() - timedelta(days=40))
    media = tmp_path / "media"
    for i in (1, 2, 3):
        await db.execute(
            "INSERT INTO inbox_messages (id, chat_id, first_tg_message_id, kind, received_at, note_name, "
            "markdown, status) VALUES (?, 1, ?, 'photo', ?, ?, '', 'pending')",
            (i, i, now, f"n{i}.md"),
        )
        await seed_attachment(db, media, i, f"{i}/{i}.bin")
    # 1 — доставлено давно, 2 — только что, 3 — ещё не доставлено
    await db.execute("UPDATE inbox_messages SET status='delivered', delivered_at=? WHERE id=1", (old,))
    await db.execute("UPDATE inbox_messages SET status='delivered', delivered_at=? WHERE id=2", (now,))
    await db.commit()
    removed, freed = await cleanup_media(db, media, 30, asyncio.Lock())
    assert removed == 1 and freed > 0
    assert not (media / "1").exists()
    assert (media / "2").exists() and (media / "3").exists()
    cur = await db.execute("SELECT local_path FROM inbox_attachments ORDER BY inbox_id")
    assert [r[0] is None for r in await cur.fetchall()] == [True, False, False]
    # Повторный запуск ничего не ломает
    assert await cleanup_media(db, media, 30, asyncio.Lock()) == (0, 0)


def test_cleanup_local_api_files_keeps_service_files(tmp_path):
    # На сервере папка бота называется «<id>:<токен>»; в Windows двоеточие в имени папки запрещено,
    # а функции имя не важно (обходит */*/*) — поэтому на Windows подставляем «_»
    bot_dir = tmp_path / ("123456:TOKEN" if os.name == "posix" else "123456_TOKEN")
    (bot_dir / "documents").mkdir(parents=True)
    old_file = bot_dir / "documents" / "file_0.pdf"
    new_file = bot_dir / "documents" / "file_1.pdf"
    service = bot_dir / "td.binlog"
    for p in (old_file, new_file, service):
        p.write_bytes(b"x")
    past = time.time() - 40 * 86400
    os.utime(old_file, (past, past))
    os.utime(service, (past, past))
    assert cleanup_local_api_files(tmp_path, 30) == 1
    assert not old_file.exists() and new_file.exists() and service.exists()


async def test_run_maintenance_records_time(db, tmp_path):
    s = Settings(db, "UTC")
    res = await run_maintenance(db, s, tmp_path / "test.db", tmp_path / "media", tmp_path / "bk", None)
    assert res.backup.exists() and await s.get("last_maintenance_at")


def test_config_defaults():
    cfg = Config(_env_file=None)
    assert cfg.api_host == "127.0.0.1" and cfg.owner_chat_id == Config(_env_file=None).owner_chat_id
