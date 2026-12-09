"""Общие фикстуры тестов."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
# daily_block — отдельный скрипт забиралки, не пакет: добавляем её папку в путь импорта
sys.path.insert(0, str(ROOT / "picker"))


@pytest.fixture
async def db(tmp_path):
    from redhead.db.connection import open_db

    conn = await open_db(tmp_path / "test.db")
    yield conn
    await conn.close()
