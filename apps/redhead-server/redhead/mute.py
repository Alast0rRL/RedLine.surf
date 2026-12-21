"""Мут (тишина) напоминаний: владелец может временно выключить отправку.

Глушит только напоминания (обычные, вахта, окно еды) — мониторинг, план и сводку не трогает.
Состояние хранится в settings: UTC-время окончания или "forever".
"""
from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from redhead.settings_repo import Settings
from redhead.timeutil import from_iso, to_iso, utcnow
from redhead.vahta.service import night_shift_on

KEY_MUTE = "mute_until"  # UTC ISO или "forever"; нет ключа — мута нет


async def mute_until(settings: Settings, now: datetime | None = None) -> datetime | str | None:
    """Текущий мут: datetime (UTC) если он ещё в будущем, "forever", иначе None.

    Истёкший ключ удаляется.
    """
    raw = await settings.get(KEY_MUTE)
    if not raw:
        return None
    if raw == "forever":
        return "forever"
    try:
        until = from_iso(raw)
    except ValueError:
        await settings.delete(KEY_MUTE)
        return None
    if until.tzinfo is None:
        until = until.replace(tzinfo=ZoneInfo("UTC"))
    current = now or utcnow()
    if until > current:
        return until
    await settings.delete(KEY_MUTE)
    return None


async def is_muted(settings: Settings, now: datetime | None = None) -> bool:
    """Включён ли мут прямо сейчас."""
    return await mute_until(settings, now) is not None


def day_end(now_utc: datetime, tz: ZoneInfo, night_shift: bool) -> datetime:
    """Конец «дня» в UTC.

    Обычный режим: ближайшая локальная полночь (начало следующего локального дня).
    Ночная смена: ближайшие 10:00 по локальному времени (смена 19:00–7:00, ужин
    после смены до сна в 10:00 — дальше начинаются новые сутки смены). Если сейчас
    ровно/после 10:00 — 10:00 следующего дня.
    """
    local = now_utc.astimezone(tz)
    if night_shift:
        candidate = local.replace(hour=10, minute=0, second=0, microsecond=0)
        if local >= candidate:
            candidate += timedelta(days=1)
    else:
        next_day = (local + timedelta(days=1)).date()
        candidate = datetime(next_day.year, next_day.month, next_day.day, 0, 0, tzinfo=tz)
    return candidate.astimezone(ZoneInfo("UTC"))


async def mute_day(settings: Settings, now: datetime | None = None) -> datetime:
    """Включить мут до конца «дня» и вернуть момент окончания (UTC)."""
    current = now or utcnow()
    tz = ZoneInfo(await settings.tz())
    night = await night_shift_on(settings)
    until = day_end(current, tz, night)
    await settings.set(KEY_MUTE, to_iso(until))
    return until


async def mute_forever(settings: Settings) -> None:
    """Включить мут бессрочно."""
    await settings.set(KEY_MUTE, "forever")


async def unmute(settings: Settings) -> bool:
    """Снять мут. Возвращает True, если мут был."""
    raw = await settings.get(KEY_MUTE)
    if not raw:
        return False
    await settings.delete(KEY_MUTE)
    return True


def until_label(until: datetime, now: datetime, tz: ZoneInfo) -> str:
    """Человекочитаемая метка времени окончания мута."""
    local = until.astimezone(tz)
    local_now = now.astimezone(tz)
    next_midnight = (local_now + timedelta(days=1)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    if local == next_midnight:
        return "конца дня"
    when = local.strftime("%H:%M")
    if local.date() != local_now.date():
        when = f"{when} {local.strftime('%d.%m')}"
    return when


async def status_text(settings: Settings, now: datetime | None = None) -> str:
    """Текст статуса мута для экрана/команды."""
    current = now or utcnow()
    until = await mute_until(settings, current)
    if until is None:
        return "🔔 Напоминания включены"
    if until == "forever":
        return "🔕 Напоминания выключены бессрочно"
    tz = ZoneInfo(await settings.tz())
    return f"🔕 Напоминания выключены до {until_label(until, current, tz)}"


def mute_actions(muted: bool) -> list[dict[str, str]]:
    """Кнопки управления мутом."""
    if not muted:
        return [
            {"label": "🔕 До конца дня", "action": "mu:day"},
            {"label": "🔕 Бессрочно", "action": "mu:forever"},
        ]
    return [{"label": "🔔 Включить", "action": "mu:off"}]


async def mute_block(settings: Settings, now: datetime | None = None) -> dict[str, str]:
    """Блок мута для главного экрана и ответа POST /mute: state on | day | forever и подпись."""
    current = now or utcnow()
    until = await mute_until(settings, current)
    if until is None:
        return {"state": "on", "label": "Включены"}
    if until == "forever":
        return {"state": "forever", "label": "Выключены"}
    tz = ZoneInfo(await settings.tz())
    return {"state": "day", "label": "до " + until_label(until, current, tz)}
