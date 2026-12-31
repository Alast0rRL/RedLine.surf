"""Утренняя сводка: сон за ночь, итоги вчера и за неделю — блоки для plans/greeting.py.

Что в сводке (решение владельца 21.11.2026, SPEC 0.24 — «убери кардио и силовые, оставь калории
и воду», БЖУ «вообще убери пока что»):
* сон — последняя ночь (сессия, закончившаяся сегодня): длительность без пробуждений, время, норма 7–9 ч;
  строкой ниже — оценка часов и глубокий сон рядом с обычным для владельца (31.12.2026), если часы их дали;
* вчера — ккал против нормы и вода;
* за неделю (7 дней по вчера) — ккал против нормы × дни с записями и среднее мл воды в день
  (тоже по дням с записями, SPEC 0.29).

Источники: учёт еды Мари (FoodService.summary) и показатели шестиугольника (HexService.days) —
туда пишут часы (POST /health) и ручной /sleep. Нет данных — так и пишем, а не 0.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any

SLEEP_MIN_H, SLEEP_MAX_H = 7, 9      # сон 7–9 ч — как в шестиугольнике (карточка «Сон», SPEC 0.14)
WEEK_DAYS = 7


@dataclass(frozen=True)
class Morning:
    """Блоки сводки. sleep — строка сна или None (тогда сон дошлём отдельно, как придёт);
    yesterday / week — строки блоков «Вчера» и «За неделю» с заголовком."""
    sleep: str | None
    yesterday: list[str] = field(default_factory=list)
    week: list[str] = field(default_factory=list)

    @property
    def has_sleep(self) -> bool:
        return self.sleep is not None


def _num(n: float) -> str:
    """9340 → «9 340» (неразрывный пробел между тысячами — число не переносится)."""
    return f"{int(round(n)):,}".replace(",", " ")


def _duration(minutes: int) -> str:
    h, m = divmod(minutes, 60)
    return f"{h} ч {m:02d} мин" if m else f"{h} ч"


def _hhmm(minutes: float) -> str:
    m = int(minutes)
    return f"{m // 60:02d}:{m % 60:02d}"


def sleep_text(metrics: dict[str, float], asleep: int | None = None) -> str | None:
    """«😴 Сон: 7 ч 20 мин (00:40–08:00) ✅ в норме». Нет сна за ночь — None.
    Время сна хранится минутами от полуночи; через полночь — по модулю суток (как в score.py).
    asleep — чистый сон в минутах без перерывов, если часы его знают."""
    if "sleep_start" not in metrics or "sleep_end" not in metrics:
        return None
    start, end = metrics["sleep_start"], metrics["sleep_end"]
    minutes = asleep or int(end - start) % 1440
    if minutes < SLEEP_MIN_H * 60:
        verdict = f"⚠️ меньше нормы {SLEEP_MIN_H}–{SLEEP_MAX_H} ч"
    elif minutes > SLEEP_MAX_H * 60:
        verdict = f"больше нормы {SLEEP_MIN_H}–{SLEEP_MAX_H} ч"
    else:
        verdict = "✅ в норме"
    return f"😴 Сон: {_duration(minutes)} ({_hhmm(start)}–{_hhmm(end)}) {verdict}"


def quality_text(quality: dict[str, Any] | None, usual: dict[str, int] | None) -> str | None:
    """«✨ Качество: 82 из 100 · глубокий сон 1 ч 20 мин, обычно 1 ч 05 мин». Часы ничего не дали — None."""
    if not quality:
        return None
    parts = []
    if quality.get("score"):
        parts.append(f"{quality['score']} из 100")
    if quality.get("deep"):
        habit = f", обычно {_duration(usual['deep'])}" if usual and usual.get("deep") else ""
        parts.append(f"глубокий сон {_duration(quality['deep'])}{habit}")
    return "✨ Качество: " + " · ".join(parts) if parts else None


async def _sleep(hexes: Any, today: date) -> str | None:
    """Строка сна за ночь на today и строка качества под ней."""
    from redhead.redline.dashboard import USUAL_DAYS, usual_sleep  # здесь, а не сверху: круговой импорт

    metrics = (await hexes.days(today, today)).get(today, {})
    nights = await hexes.sleep_days(today - timedelta(days=USUAL_DAYS), today)
    night = nights.pop(today, None) or {}
    line = sleep_text(metrics, night.get("minutes"))
    quality = quality_text(night.get("quality"), usual_sleep(list(nights.values())))
    return f"{line}\n{quality}" if line and quality else line


def _kcal_verdict(eaten: int, goal: int) -> str:
    """«✅» в пределах нормы, «⚠️ перебор 255» — сверх неё."""
    diff = eaten - goal
    return f"⚠️ перебор {_num(diff)}" if diff > 0 else "✅"


def yesterday_lines(s: Any) -> list[str]:
    """«Вчера»: ккал против нормы и вода по DaySummary (mari/food/service.py)."""
    lines = [f"Вчера, {s.day:%d.%m}:"]
    if s.eaten.kcal <= 0:
        lines.append("🍽 ничего не записано")
    elif s.norms is None:
        lines.append(f"🍽 {_num(s.eaten.kcal)} ккал (норма не посчитана — профиль в /settings)")
    else:
        lines.append(f"🍽 {_num(s.eaten.kcal)} из {_num(s.norms.kcal)} ккал "
                     f"{_kcal_verdict(s.eaten.kcal, s.norms.kcal)}")
    if s.drafts.kcal:
        lines[-1] += f" (+{_num(s.drafts.kcal)} не подтверждено)"
    mark = " ✅" if s.water_ml >= s.water_goal_ml else ""
    lines.append(f"💧 {_num(s.water_ml)} из {_num(s.water_goal_ml)} мл{mark}")
    return lines


def week_lines(days: list[Any]) -> list[str]:
    """«За неделю» по 7 DaySummary. Ккал — против дневной нормы × число дней с записями: день без
    учёта не считаем недобором (то же правило, что /week, SPEC 0.21). Вода — среднее мл в день по тому
    же правилу: сумма / число дней, где вода записана; ✅ — среднее не ниже цели (SPEC 0.29)."""
    lines = ["За неделю:"]
    fed = [d for d in days if d.eaten.kcal > 0]
    norms = days[-1].norms if days else None
    if not fed:
        lines.append("🍽 записей о еде нет")
    else:
        eaten = sum(d.eaten.kcal for d in fed)
        avg = f" · в среднем {_num(eaten / len(fed))} в день"
        if norms is None:
            lines.append(f"🍽 {_num(eaten)} ккал{avg}")
        else:
            goal = norms.kcal * len(fed)
            lines.append(f"🍽 {_num(eaten)} из {_num(goal)} ккал {_kcal_verdict(eaten, goal)}{avg}")
    watered = [d.water_ml for d in days if d.water_ml]
    if not watered:
        lines.append("💧 записей о воде нет")
    else:
        avg_water = round(sum(watered) / len(watered))
        water_goal = days[-1].water_goal_ml
        mark = " ✅" if avg_water >= water_goal else ""
        lines.append(f"💧 в среднем {_num(avg_water)} из {_num(water_goal)} мл в день{mark}")
    return lines


async def build_morning(food: Any, hexes: Any, today: date) -> Morning:
    """Сводка на утро дня today: сон (ночь на today), вчера и 7 дней по вчера.
    food — FoodService, hexes — HexService (типы не импортируем, чтобы не тянуть зависимости по кругу)."""
    yesterday = today - timedelta(days=1)
    week = [await food.summary(yesterday - timedelta(days=i)) for i in range(WEEK_DAYS - 1, -1, -1)]
    return Morning(await _sleep(hexes, today), yesterday_lines(week[-1]), week_lines(week))


async def sleep_followup(hexes: Any, today: date) -> str | None:
    """Строка о сне, если утром его не было, а теперь часы прислали. Нет — None."""
    return await _sleep(hexes, today)
