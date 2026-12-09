"""Общие заглушки для тестов RedHead: владелец, часы и исходящий канал Redline."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

OWNER = 1
TZ = "Etc/GMT-3"
TODAY = date(2026, 11, 2)
TOMORROW = TODAY + timedelta(days=1)


def at(hh: int, mm: int = 0, day: date = TODAY) -> datetime:
    """Местное время владельца (UTC+3) → UTC для часов сервиса."""
    return datetime(day.year, day.month, day.day, hh, mm, tzinfo=timezone.utc) - timedelta(hours=3)


class Clock:
    """Подменяемые часы: сервисы берут «сейчас» отсюда."""

    def __init__(self, t: datetime | None = None) -> None:
        self.t = t or at(12)

    def __call__(self) -> datetime:
        return self.t

    def go(self, **kwargs) -> None:
        self.t += timedelta(**kwargs)


class FakeOutbox:
    """Заглушка Outbox: запоминает тексты и виды. fail=True — Redline недоступен."""

    def __init__(self) -> None:
        self.texts: list[str] = []
        self.items: list[tuple[str, str]] = []
        self.fail = False

    async def redline(self, kind: str, text: str, section: str | None = None) -> bool:
        if self.fail:
            return False
        self.texts.append(text)
        self.items.append((kind, text))
        return True

    async def record(self, kind: str, text: str) -> bool:
        if self.fail:
            return False
        self.texts.append(text)
        self.items.append((kind, text))
        return True
