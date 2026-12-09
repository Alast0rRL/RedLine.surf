"""Сквозной тест сервера: запуск, ответ API, остановка, закрытие БД.

Telegram и забиралка в тесте не участвуют: проверяем только новый `python -m redhead run`.
"""
from __future__ import annotations

import asyncio
import socket

import aiohttp
import pytest

import redhead.__main__ as entry
from redhead.config import Config
from redhead.db.connection import open_db

TOKEN = "test-" + "x" * 40


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _config(tmp_path, port: int) -> Config:
    return Config(
        _env_file=None,
        delivery_token=TOKEN,
        api_host="127.0.0.1",
        api_port=port,
        data_dir=tmp_path / "data",
        default_tz="UTC",
    )


def _headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {TOKEN}"}


async def _wait_health(session: aiohttp.ClientSession, url: str) -> None:
    for _ in range(200):
        try:
            async with session.get(f"{url}/api/v1/health", headers=_headers()) as resp:
                if resp.status == 200 and (await resp.json()) == {"ok": True}:
                    return
        except aiohttp.ClientError:
            pass
        await asyncio.sleep(0.05)
    pytest.fail("API не ответил на /api/v1/health")


async def test_server_starts_serves_and_stops(tmp_path, monkeypatch):
    port = _free_port()
    cfg = _config(tmp_path, port)
    url = f"http://127.0.0.1:{port}"

    opened: dict[str, object] = {}
    real_open = entry.open_db

    async def spy_open(path):
        db = await real_open(path)
        opened["db"] = db
        return db

    monkeypatch.setattr(entry, "open_db", spy_open)

    task = asyncio.create_task(entry.run(cfg))
    try:
        async with aiohttp.ClientSession() as session:
            await _wait_health(session, url)

            # Без токена — отказ, с токеном — пустая очередь
            async with session.get(f"{url}/api/v1/health") as resp:
                assert resp.status == 401
            async with session.get(f"{url}/api/v1/inbox/pending", headers=_headers()) as resp:
                assert resp.status == 200
                assert (await resp.json())["items"] == []
    finally:
        task.cancel()
        code = await asyncio.wait_for(task, 15)

    assert code == 0
    assert cfg.db_path.is_file()
    # После остановки соединение закрыто: aiosqlite не даёт выполнять запросы
    db = opened["db"]
    with pytest.raises(ValueError):
        await db.execute("SELECT 1")


async def test_check_config_reports_bad_token(tmp_path):
    cfg = Config(_env_file=None, delivery_token="short", data_dir=tmp_path / "data")
    assert cfg.problems() == ["DELIVERY_TOKEN пустой или короче 24 символов"]

    ok = Config(_env_file=None, delivery_token=TOKEN, data_dir=tmp_path / "data")
    assert ok.problems() == []


async def test_open_db_created_on_start(tmp_path):
    db = await open_db(tmp_path / "redhead.db")
    try:
        # open_db применяет миграции: схема создана сразу
        async with db.execute("SELECT name FROM sqlite_master") as cur:
            assert await cur.fetchall()
    finally:
        await db.close()
