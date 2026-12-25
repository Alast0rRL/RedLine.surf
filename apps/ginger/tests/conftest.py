"""Общие фикстуры: БД с настоящей схемой redhead."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "redhead-server"))


@pytest.fixture
async def db(tmp_path):
    from redhead.db.connection import open_db

    from ginger.db import connect

    path = tmp_path / "redhead.db"
    await (await open_db(path)).close()
    conn = await connect(path)
    yield conn
    await conn.close()
