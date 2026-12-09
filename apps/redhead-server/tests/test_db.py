"""Миграции и настройки."""
from redhead.db.connection import open_db
from redhead.db.migrate import apply_migrations, list_migrations
from redhead.settings_repo import Settings


async def test_migrations_fresh_and_repeat(tmp_path):
    db = await open_db(tmp_path / "a.db")
    last = list_migrations()[-1][0]
    cur = await db.execute("PRAGMA user_version")
    assert (await cur.fetchone())[0] == last
    # Повторный запуск ничего не ломает и не применяет заново
    assert await apply_migrations(db) == last
    await db.close()


async def test_data_survives_reopen(tmp_path):
    db = await open_db(tmp_path / "a.db")
    await Settings(db, "UTC").set("tz", "Europe/Moscow")
    await db.close()
    db = await open_db(tmp_path / "a.db")
    assert await Settings(db, "UTC").tz() == "Europe/Moscow"
    await db.close()


async def test_settings_defaults(db):
    s = Settings(db, "Asia/Yekaterinburg")
    assert await s.tz() == "Asia/Yekaterinburg"
    assert await s.album_wait_sec() == 2.5
    assert await s.ack_mode() == "reaction"
    await s.set("ack_mode", "мусор")
    assert await s.ack_mode() == "reaction"
    await s.set("ack_mode", "text")  # старый режим «✓ Принято» убран 29.11.2026 — теперь реакция
    assert await s.ack_mode() == "reaction"
