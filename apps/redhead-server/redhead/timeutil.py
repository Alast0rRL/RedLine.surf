"""Время и часовые пояса.

В БД время хранится в UTC (ISO-строка). Пояс владельца применяется при показе
и при расчёте «дня».
"""
from __future__ import annotations

import contextvars
import re
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# Время создания оффлайн-записи (ISO 8601 со смещением) в контексте одного запроса.
# Не затрагивает другие запросы и фоновые задачи.
record_time: contextvars.ContextVar[datetime | None] = contextvars.ContextVar("record_time", default=None)
# Старая оффлайн-запись (>60 мин) не закрывает текущие напоминания и подталкивания.
skip_reminder_close: contextvars.ContextVar[bool] = contextvars.ContextVar("skip_reminder_close", default=False)

RECORD_MAX_AGE = timedelta(days=30)
RECORD_MAX_FUTURE = timedelta(minutes=5)
OLD_RECORD_AGE = timedelta(minutes=60)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def record_now(clock: Callable[[], datetime] = utcnow) -> datetime:
    """Время записи из контекста запроса, иначе часы сервиса."""
    return record_time.get() or clock()


def parse_record_at(value: object, now: datetime | None = None) -> datetime | None:
    """Разобрать `at` (ISO 8601 со смещением или Z) и принять только в окне [now-30д, now+5мин].

    Неверный формат, время без пояса или выход за окно → None (запись с текущим временем, не ошибка).
    """
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None or dt.utcoffset() is None:
        return None
    dt = dt.astimezone(timezone.utc)
    now = now or utcnow()
    if not now - RECORD_MAX_AGE <= dt <= now + RECORD_MAX_FUTURE:
        return None
    return dt


def to_iso(dt: datetime) -> str:
    """UTC-время в ISO-строку для хранения в БД."""
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def from_iso(value: str) -> datetime:
    return datetime.fromisoformat(value)


def fmt_date(d: date) -> str:
    """Дата в формате интерфейса ДД.ММ.ГГГГ."""
    return d.strftime("%d.%m.%Y")


def parse_date_ru(value: str) -> date:
    """Разбор ДД.ММ.ГГГГ (как в интерфейсе). Ошибка — ValueError."""
    return datetime.strptime(value.strip(), "%d.%m.%Y").date()


# Смещение вида +5, -3, UTC+5, GMT-3, +05:00 (только целые часы)
_OFFSET_RE = re.compile(r"^(?:UTC|GMT)?\s*([+-])\s*(\d{1,2})(?::?00)?$", re.IGNORECASE)


def parse_tz(value: str) -> str:
    """Разбор ввода пользователя в имя пояса IANA.

    Принимает «Europe/Moscow» или смещение «+3». Смещение переводится в зону Etc/GMT;
    у неё знак обратный (так устроена база IANA): UTC+3 = Etc/GMT-3.
    Ошибка — ValueError с понятным текстом.
    """
    text = value.strip()
    if not text:
        raise ValueError("пустой ввод")
    m = _OFFSET_RE.match(text)
    if m:
        sign, hours = m.group(1), int(m.group(2))
        if hours > 14:
            raise ValueError("смещение больше 14 часов")
        if hours == 0:
            return "UTC"
        inverted = "-" if sign == "+" else "+"
        name = f"Etc/GMT{inverted}{hours}"
    else:
        name = text
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError(f"неизвестный часовой пояс «{text}»") from exc
    return name
