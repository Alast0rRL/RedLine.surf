"""Автоматические миграции схемы.

Файлы migrations/NNNN_*.sql применяются по порядку. Номер последней применённой
миграции хранится в PRAGMA user_version. Каждая миграция — в одной транзакции:
либо применилась целиком, либо не применилась (данные не теряются).
"""
from __future__ import annotations

import logging
import re
from pathlib import Path

import aiosqlite

log = logging.getLogger(__name__)
MIGRATIONS_DIR = Path(__file__).parent / "migrations"
_NAME_RE = re.compile(r"^(\d{4})_.+\.sql$")


def list_migrations() -> list[tuple[int, Path]]:
    found = []
    for p in MIGRATIONS_DIR.iterdir():
        m = _NAME_RE.match(p.name)
        if m:
            found.append((int(m.group(1)), p))
    return sorted(found)


def _split_statements(sql: str) -> list[str]:
    """Разбить SQL-файл на команды по «;». В наших миграциях нет триггеров и «;» внутри строк."""
    lines = [ln for ln in sql.splitlines() if not ln.strip().startswith("--")]
    return [s.strip() for s in "\n".join(lines).split(";") if s.strip()]


async def apply_migrations(db: aiosqlite.Connection) -> int:
    """Применить недостающие миграции. Возвращает итоговую версию схемы."""
    cur = await db.execute("PRAGMA user_version")
    current = (await cur.fetchone())[0]
    for number, path in list_migrations():
        if number <= current:
            continue
        log.info("Применяю миграцию %s", path.name)
        statements = _split_statements(path.read_text(encoding="utf-8"))
        await db.execute("BEGIN")
        try:
            for stmt in statements:
                await db.execute(stmt)
            await db.execute(f"PRAGMA user_version = {number}")
            await db.commit()
        except Exception:
            await db.rollback()
            log.exception("Миграция %s не применилась, откат", path.name)
            raise
        current = number
    return current
