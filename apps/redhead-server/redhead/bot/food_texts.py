"""Тексты Мари: карточка порции, итоги дня, неделя.

Только форматирование — никаких изменений данных. Числа — с десятичной запятой (fmt_num),
даты — ДД.ММ.ГГГГ (SPEC 2). Разметка не используется: названия продуктов приходят от
пользователя и модели, экранировать их незачем.
"""
from __future__ import annotations

from zoneinfo import ZoneInfo

from redhead.food.calc import Nutrients, fmt_num
from redhead.food.service import DaySummary, Entry, Meal, WaterEntry
from redhead.timeutil import fmt_date

SOURCE_RU = {"base": "из базы", "web": "🔎 из интернета", "ref": "по составу", "llm": "⚠️ неточно", "guess": "≈ на глаз, уточню позже",
             "pending": "досчитаю позже"}


def macros(n: Nutrients) -> str:
    return f"{n.kcal} ккал · Б {fmt_num(n.p)} · Ж {fmt_num(n.f)} · У {fmt_num(n.c)}"


def entry_line(e: Entry) -> str:
    """«Яйцо — 2 шт (110 г): 171 ккал · Б 14,3 · Ж 12,1 · У 1,1 (из базы)»."""
    head = f"{e.pos.product} — {e.pos.qty_text}"
    if e.pos.nutrients is not None:
        source = SOURCE_RU.get(e.pos.source, e.pos.source)
        if e.pos.source == "web" and e.pos.source_url:
            source += f": {e.pos.source_url}"  # домен сайта, откуда взяты цифры
        line = f"{head}: {macros(e.pos.nutrients)} ({source})"
        return f"{line}\n   {e.pos.note}" if e.pos.note else line
    if e.pos.source == "pending":
        return f"{head}: ⏳ модель недоступна, досчитаю позже"
    return f"{head}: ⚠️ не поняла, сколько грамм — укажите в «✏️ Изменить порцию»"


def kcal_range(meal: Meal) -> tuple[int, int]:
    """Вилка калорий порции: у позиций без названного веса — по маленькой и большой порции. До десятков."""
    low = high = 0.0
    for e in meal.entries:
        if e.pos.nutrients is None:
            continue
        per_g = e.pos.per100.kcal / 100 if e.pos.per100 else 0
        low += per_g * e.pos.low_g if e.pos.rough else e.pos.nutrients.kcal
        high += per_g * e.pos.high_g if e.pos.rough else e.pos.nutrients.kcal
    return round(low / 10) * 10, round(high / 10) * 10


def remaining_line(summary: DaySummary, extra: Nutrients | None = None) -> str:
    """Сколько останется от нормы (ккал и белки как минимум — SPEC 7.3 п. 3)."""
    if summary.norms is None:
        return "Норма не посчитана: заполните профиль в /settings (пол, возраст, рост, вес)."
    eaten = summary.eaten + extra if extra is not None else summary.eaten
    n = summary.norms
    if n.p is None:  # ручная норма ккал без профиля — БЖУ не считаются
        return f"Останется от нормы: {n.kcal - eaten.kcal} ккал"
    return (f"Останется от нормы: {n.kcal - eaten.kcal} ккал, белки {fmt_num(round(n.p - eaten.p, 1))} г, "
            f"жиры {fmt_num(round(n.f - eaten.f, 1))} г, углеводы {fmt_num(round(n.c - eaten.c, 1))} г")


def meal_card(meal: Meal, summary: DaySummary, tz: str) -> str:
    title = {"draft": "🍽 Оценка порции", "confirmed": "✅ Добавлено", "auto_confirmed": "✅ Автоподтверждено",
             "cancelled": "❌ Отменено", "deleted": "🗑 Удалено"}.get(meal.status, "🍽 Порция")
    lines = [f"{title} — {meal.meal_name.lower()}, {meal.local_time}"]
    if meal.status in ("cancelled", "deleted"):
        return lines[0]
    lines.append("")
    lines += [f"{i}. {entry_line(e)}" for i, e in enumerate(meal.entries, 1)]
    lines += ["", f"Итого: {macros(meal.total)}"]
    if any(e.pos.rough for e in meal.entries):
        low, high = kcal_range(meal)
        lines.append(f"Вес не назван, поэтому примерно: от {low} до {high} ккал")
    if any(e.pos.source in ("llm", "guess") and e.pos.nutrients for e in meal.entries):
        lines.append("Есть упаковка? Напиши «Название 245 ккал на 100 г», запомню и пересчитаю.")
    # Черновик ещё не в итогах — показываем остаток «если съесть»; подтверждённая уже учтена
    lines.append(remaining_line(summary, meal.total if meal.status == "draft" else None))
    if meal.status == "draft" and meal.auto_confirm_at is not None:
        at = meal.auto_confirm_at.astimezone(ZoneInfo(tz)).strftime("%H:%M")
        lines.append(f"Если ничего не сделать, подтвержу сама в {at}.")
    return "\n".join(lines)


# ------------------------------------------------------------------ вода (SPEC 7.2)


def water_line(summary: DaySummary) -> str:
    left = max(0, summary.water_goal_ml - summary.water_ml)
    return f"💧 Вода: {summary.water_ml} из {summary.water_goal_ml} мл, осталось {left} мл"


def water_added(w: WaterEntry, summary: DaySummary) -> str:
    return f"💧 +{w.ml} мл\n{water_line(summary)}"


# ------------------------------------------------------------------ итоги дня (/today, SPEC 7.5, 0.12)
# Два вида одного сообщения (решение владельца 02.11.2026, SPEC 0.12):
# * краткий (по умолчанию) — только главное: сколько съедено ккал и выпито воды и сколько осталось;
# * подробный — БЖУ, напоминания, записи.

# Длина полоски прогресса в символах: 10 — шаг 10 %, умещается в строку на телефоне
BAR_LEN = 10


def progress_bar(fact: float, goal: float) -> str:
    """«▓▓▓░░░░░░░» — доля от цели. Больше цели — полоска полная (перебор пишется словами рядом)."""
    if goal <= 0:
        return ""
    # «+ 0.5» и int — обычное округление (25 % → 3 деления); round() в Python округляет 2,5 до 2
    filled = min(BAR_LEN, int(BAR_LEN * fact / goal + 0.5))
    return "▓" * filled + "░" * (BAR_LEN - filled)


def today_short(s: DaySummary) -> str:
    """Краткие итоги: ккал и вода — сколько есть и сколько осталось до нормы."""
    lines = [f"📋 Итоги {fmt_date(s.day)}", ""]
    if s.norms is not None:
        left = s.norms.kcal - s.eaten.kcal
        rest = f"осталось {left} ккал" if left >= 0 else f"⚠️ сверх нормы {-left} ккал"
        lines += [f"🍽 Еда: {s.eaten.kcal} из {s.norms.kcal} ккал",
                  f"{progress_bar(s.eaten.kcal, s.norms.kcal)} {rest}"]
    else:
        lines += [f"🍽 Еда: {s.eaten.kcal} ккал", "Норма не посчитана — заполните профиль в /settings"]
    # Черновики в «съедено» не входят — коротко напомним, что они ждут подтверждения
    if s.drafts.kcal:
        lines.append(f"⏳ ждёт подтверждения: {s.drafts.kcal} ккал")
    w_left = s.water_goal_ml - s.water_ml
    w_rest = f"осталось {w_left} мл" if w_left > 0 else "✅ цель выполнена"
    lines += ["", f"💧 Вода: {s.water_ml} из {s.water_goal_ml} мл",
              f"{progress_bar(s.water_ml, s.water_goal_ml)} {w_rest}"]
    return "\n".join(lines)


# Неразрывный пробел: не переносить строку в этом месте. Им склеены число с единицей и
# «осталось» с числом — на узком экране переносится весь хвост «осталось 141,7 г», а не одна «г».
NBSP = " "


def _goal_line(label: str, fact: float, goal: float, unit: str) -> str:
    """«Белки: 58,3 из 200 г, осталось 141,7 г»; больше нормы — «сверх нормы 71,1 г»."""
    u = f"{NBSP}{unit}" if unit else ""
    left = round(goal - fact, 1)
    rest = f"осталось{NBSP}{fmt_num(left)}{u}" if left >= 0 else f"сверх{NBSP}нормы{NBSP}{fmt_num(-left)}{u}"
    return f"{label}: {fmt_num(fact)} из {fmt_num(goal)}{u}, {rest}"


def today_text(s: DaySummary, has_records: bool) -> str:
    """Подробные итоги: ккал и БЖУ с остатком, вода. Записи дня — отдельно, текстом не дублируются."""
    lines = [f"📋 Итоги {fmt_date(s.day)} — подробно", ""]
    if s.norms is not None and s.norms.p is not None:
        lines += [_goal_line("Ккал", s.eaten.kcal, s.norms.kcal, ""),
                  _goal_line("Белки", s.eaten.p, s.norms.p, "г"),
                  _goal_line("Жиры", s.eaten.f, s.norms.f, "г"),
                  _goal_line("Углеводы", s.eaten.c, s.norms.c, "г")]
    elif s.norms is not None:
        # Ручная норма ккал без профиля: БЖУ без цели, только съеденное
        lines += [_goal_line("Ккал", s.eaten.kcal, s.norms.kcal, ""), f"Съедено: {macros(s.eaten)}"]
    else:
        lines += [f"Съедено: {macros(s.eaten)}",
                  "Норма не посчитана: заполните профиль в /settings."]
    if s.drafts.kcal:
        lines.append(f"⏳ Ждёт подтверждения: {s.drafts.kcal}{NBSP}ккал")
    lines.append(_goal_line("💧 Вода", s.water_ml, s.water_goal_ml, "мл"))
    lines += ["", "Записи за день — в ленте." if has_records else "Записей за день нет."]
    return "\n".join(lines)


BUTTON_NAME_LEN = 22


def short_qty(e: Entry) -> str:
    """«3 шт (165 г)» → «3 шт»: короткое количество для списка."""
    return e.pos.qty_text.split(" (")[0]


def entry_button_text(e: Entry) -> str:
    """«Яйцо 3 шт · 256 ккал». ⏳ — черновик (не в итогах), ≈ — цифры не из базы (могут ошибаться)."""
    name = e.pos.product if len(e.pos.product) <= BUTTON_NAME_LEN else e.pos.product[:BUTTON_NAME_LEN - 1] + "…"
    kcal = f"{e.pos.nutrients.kcal} ккал" if e.pos.nutrients else "⚠️ не посчитано"
    if e.pos.nutrients and e.pos.source in ("web", "ref", "llm", "guess"):
        kcal = "≈" + kcal
    return f"{'⏳ ' if e.status == 'draft' else ''}{name} {short_qty(e)} · {kcal}"


def entry_menu_text(e: Entry) -> str:
    """Меню одной записи: всё про неё — время, граммы, БЖУ, откуда цифры."""
    status = "\n⏳ Ждёт подтверждения — в итоги пока не входит." if e.status == "draft" else ""
    return f"🍽 {e.local_time} {entry_line(e)}{status}"


# ------------------------------------------------------------------ неделя (/week, SPEC 7.5)


def week_total_line(days: list[DaySummary]) -> str | None:
    """Сумма ккал за неделю против нормы (SPEC 0.21). Норма — дневная × число дней с записями:
    дни без учёта не считаем недобором. Нет записей или нормы — None."""
    fed = [d for d in days if d.eaten.kcal]
    norms = days[-1].norms if days else None
    if not fed or norms is None:
        return None
    eaten, goal = sum(d.eaten.kcal for d in fed), norms.kcal * len(fed)
    diff = eaten - goal
    verdict = f"⚠️ перебор {fmt_num(diff)}" if diff > 0 else f"✅ недобор {fmt_num(-diff)}"
    return f"За неделю: {fmt_num(eaten)} из {fmt_num(goal)} ккал (норма × {len(fed)} дн.) — {verdict}"


def week_text(days: list[DaySummary]) -> str:
    """Сводка за 7 дней «по тренду, а не по одному дню»: средние по дням с записями и
    сравнение последних трёх дней с предыдущими."""
    lines = [f"📈 Неделя {fmt_date(days[0].day)} — {fmt_date(days[-1].day)}", ""]
    for d in days:
        if d.eaten.kcal or d.water_ml:
            lines.append(f"{d.day:%d.%m}: {d.eaten.kcal} ккал, Б {fmt_num(d.eaten.p)} г, вода {d.water_ml} мл")
        else:
            lines.append(f"{d.day:%d.%m}: —")
    fed = [d for d in days if d.eaten.kcal]
    if not fed:
        lines += ["", "За неделю записей о еде нет."]
        return "\n".join(lines)
    avg_kcal = round(sum(d.eaten.kcal for d in fed) / len(fed))
    avg_p = round(sum(d.eaten.p for d in fed) / len(fed), 1)
    # Вода — тоже по дням, где она записана: пустые дни (не вёл учёт) не тянут среднее вниз
    watered = [d.water_ml for d in days if d.water_ml]
    lines += ["", f"В среднем за дни с записями ({len(fed)}): {avg_kcal} ккал, белки {fmt_num(avg_p)} г"]
    if watered:
        lines.append(f"Вода в среднем: {round(sum(watered) / len(watered))} мл в день "
                     f"(цель {days[-1].water_goal_ml})")
    norms = days[-1].norms
    if norms is not None:
        within = sum(1 for d in fed if d.eaten.kcal <= norms.kcal)
        lines.append(f"Норма {norms.kcal} ккал: в норме {within} из {len(fed)} дней")
    total = week_total_line(days)
    if total:
        lines.append(total)
    recent = [d.eaten.kcal for d in days[-3:] if d.eaten.kcal]
    earlier = [d.eaten.kcal for d in days[:-3] if d.eaten.kcal]
    if recent and earlier:
        diff = round(sum(recent) / len(recent) - sum(earlier) / len(earlier))
        # Разница меньше 5 % — «ровно»: дневные колебания не считаем трендом
        if abs(diff) < 0.05 * max(1, sum(earlier) / len(earlier)):
            trend = "ровно"
        else:
            trend = f"{'больше' if diff > 0 else 'меньше'} на {abs(diff)} ккал"
        lines.append(f"Последние 3 дня по сравнению с предыдущими: {trend}")
    return "\n".join(lines)
