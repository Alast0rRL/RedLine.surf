"""Сборка одного утреннего сообщения из готовых блоков — без модели.

История: 18.11.2026 (SPEC 0.22) вступление писала модель Big Pickle. Решение владельца 21.11.2026
(SPEC 0.24): «убери от модели» — вступление повторяло цифры ниже, а сообщение ждало ответа модели
до 40 секунд. Теперь всё сообщение — заранее известный текст, в порядке, который набросал владелец:

    ☀️ Доброе утро!              (на ночной смене — 🌙 Добрый вечер!)
    ⛑ Вахта: день 11 из 45 · осталось 34 дня     (Google Календарь, mari/gcal.py)
    ❄️ Москва: снег, −3…+2 °C · 💨 ветер умеренный (Open-Meteo, mari/weather.py)

    😴 Сон: …                    (часы; нет сна — дошлём отдельным сообщением, как появится)

    📋 Задачи на сегодня: …       (Google Tasks)

    Вчера, 20.11:  ккал и вода    (mari/plans/morning.py)

    За неделю:     ккал и вода

    🗒 План из кайдзена: …        (если пришёл)
"""
from __future__ import annotations

from datetime import date
from typing import Any

from redhead.gcal import Where, where_lines
from redhead.gtasks import Task
from redhead.weather import NoForecast, Weather

NO_WEATHER_LINE = "🌤 Погода: город не задан — /city Москва"
NO_TASKS_LINE = "📋 Задачи: нет доступа к Google Tasks"
NO_SLEEP_LINE = "😴 Сон: часы ещё не прислали — пришлю, как только появится"
PLAN_HEADER = "🗒 План из кайдзена:"
HELLO_DAY = "☀️ Доброе утро!"
HELLO_NIGHT = "🌙 Добрый вечер!"   # ночная смена: владелец просыпается в 18:00


def tasks_lines(tasks: list[Task] | None) -> list[str]:
    """Блок задач: нет доступа / пусто / заголовок и пункты с пометкой просроченных."""
    if tasks is None:
        return [NO_TASKS_LINE]
    if not tasks:
        return ["📋 Задач на сегодня нет"]
    lines = ["📋 Задачи на сегодня:"]
    for task in tasks:
        late = f" (просрочено {task.due.strftime('%d.%m')})" if task.overdue and task.due else ""
        lines.append(f"• {task.title}{late}")
    return lines


def tasks_digest(tasks: list[Task] | None, heading: str, shift_day: date) -> str:
    """Список задач после обеда и в конце дня (SPEC 0.30).

    shift_day — день, к которому относится список: ночная смена началась вчера, и вчерашние
    задачи в 1:00 и 6:00 ещё не просрочены.
    """
    if tasks is None:
        return NO_TASKS_LINE
    if not tasks:
        return f"{heading}: задач не осталось"
    lines = [f"{heading}, задачи:"]
    for task in tasks:
        late = f" (просрочено {task.due:%d.%m})" if task.due and task.due < shift_day else ""
        lines.append(f"• {task.title}{late}")
    return "\n".join(lines)


def compose_morning(morning: Any | None, weather: Weather | NoForecast | None, tasks: list[Task] | None,
                    night: bool, plan_text: str | None = None, where: Where | None = None) -> str:
    """Одно сообщение из блоков (порядок — в описании модуля).

    morning — Morning из plans/morning.py (sleep, yesterday, week) или None, если сводка не собралась:
    тогда сон и итоги пропускаем, а место, погода, задачи и план всё равно уходят.
    """
    lines = [HELLO_NIGHT if night else HELLO_DAY]
    lines += where_lines(where)
    lines.append(weather.line() if weather else NO_WEATHER_LINE)
    if morning is not None:
        lines += ["", morning.sleep or NO_SLEEP_LINE]
    lines += [""] + tasks_lines(tasks)
    if morning is not None:
        for block in (morning.yesterday, morning.week):
            if block:
                lines += [""] + list(block)
    if plan_text:
        lines += ["", PLAN_HEADER, plan_text]
    return "\n".join(lines)
