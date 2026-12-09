"""Тексты и кнопки режима «Вахта» для Redline (SPEC 0.17/0.21).

Кнопки — действия ленты (префикс vh:), как callback_data в Telegram-боте.
"""
from __future__ import annotations

from redhead.bot import food_texts as FT
from redhead.food.service import DaySummary
from redhead.timeutil import fmt_date
from redhead.vahta.service import SHIFTS, VAHTA_TZ, WATER_ML, Shift, Stats


def card_text(on: bool, prev_tz: str | None, shift: Shift, every: int = 15) -> str:
    """Карточка режима: состояние, смена и что меняется на вахте. every — интервал повтора, мин."""
    begin = {s.key.removesuffix("_start"): s.deadline for s in shift.starts}
    meals = "\n".join(f"  {m.name} — " + (f"в {begin[m.key]:%H:%M} напомню, " if m.key in begin else "")
                      + f"внести до {m.deadline:%H:%M}" for m in shift.meals)
    water = ", ".join(f"{w.deadline:%H:%M}" for w in shift.water)
    lines = [
        "⛑ Режим «Вахта»: " + ("включён ✅" if on else "выключен (обычный режим)"),
        f"Смена: {shift.name.lower()}",
        "",
        "На вахте:",
        f"• часовой пояс {VAHTA_TZ} (МСК+2)"
        + (f", после вахты вернётся {prev_tz}" if on and prev_tz else ", после вахты вернётся прежний"),
        "• обычные напоминания на паузе",
        "• слежу, чтобы еда была внесена:",
        meals,
        f"Не внесено к сроку — напоминаю каждые {every} мин (меняется в ⚙️ Настройки), "
        "пока не внесёшь или не нажмёшь «Не ел».",
        f"• 💊 цинк — как только внесён обед (с {shift.zinc.count_from:%H:%M}), до {shift.zinc.nag_until:%H:%M}",
        f"• 💧 вода по {WATER_ML} мл в {water}; если пил за час до этого — не напоминаю",
    ]
    return "\n".join(lines)


def card_actions(on: bool, shift: Shift) -> list[dict[str, str]]:
    """Кнопки карточки вахты: включить/выключить, смена, итоги недели."""
    toggle = ({"label": "⏹ Выключить вахту", "action": "vh:off"} if on
              else {"label": "▶️ Включить вахту", "action": "vh:on"})
    actions = [toggle]
    for s in SHIFTS.values():
        actions.append({"label": ("✅ " if s.key == shift.key else "") + s.name, "action": f"vh:{s.key}"})
    actions.append({"label": "📊 Итоги недели", "action": "vh:stats"})
    return actions


def stats_text(days: list[DaySummary], st: Stats) -> str:
    """Итоги недели (SPEC 0.21): еда и вода за 7 дней из учёта + как шла вахта (по проверкам)."""
    lines = [f"📊 Итоги недели {fmt_date(days[0].day)} — {fmt_date(days[-1].day)}", ""]
    fed = [d for d in days if d.eaten.kcal]
    if fed:
        lines.append(f"🍽 В среднем {round(sum(d.eaten.kcal for d in fed) / len(fed))} ккал в день "
                     f"(дней с записями: {len(fed)})")
        total = FT.week_total_line(days)
        if total:
            lines.append(total)
    else:
        lines.append("🍽 Записей о еде нет")
    watered = [d.water_ml for d in days if d.water_ml]
    avg_water = round(sum(watered) / len(watered)) if watered else 0
    lines.append(f"💧 Вода: в среднем {avg_water} мл в день из {days[-1].water_goal_ml}")
    lines += ["", "⛑ Вахта:"]
    meals = st.on_time + st.late + st.skipped + st.missed
    if meals:
        lines.append(f"🍽 Внесено вовремя {st.on_time} из {meals}, после напоминаний {st.late}, "
                     f"«не ел» {st.skipped}, не внесено {st.missed}")
    else:
        lines.append("🍽 Проверок еды не было")
    if st.zinc_total:
        lines.append(f"💊 Цинк: принят {st.zinc_taken} из {st.zinc_total}")
    if st.water_drank + st.water_self + st.water_missed:
        lines.append(f"💧 Напоминания о воде: выпил {st.water_drank}, записал сам {st.water_self}, "
                     f"пропущено {st.water_missed}")
    return "\n".join(lines)
