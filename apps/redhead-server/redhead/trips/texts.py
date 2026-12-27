"""Тексты и кнопки поездок."""
from __future__ import annotations

from datetime import datetime
from typing import Any

MANUAL_HELP = "«поездка поезд 12.01 14:30 - 13.01 08:15 Пенза - Москва» (или «поездка самолет …»), время местное."
NOT_RECOGNISED = ("Не смогла найти в билете дату и время отправления, поездку не добавила. "
                  "Добавьте вручную: " + MANUAL_HELP)


def when(iso: str) -> str:
    return datetime.fromisoformat(iso).strftime("%d.%m %H:%M")


def title(trip: dict[str, Any]) -> str:
    head = "🚆 Поезд" if trip["kind"] == "train" else "✈️ Рейс"
    route = " → ".join(x for x in (trip["from"], trip["to"]) if x)
    return " ".join(x for x in (head, trip["number"], route) if x)


def card(trip: dict[str, Any]) -> str:
    lines = [title(trip), f"Отправление {when(trip['depart_at'])}"]
    if trip["arrive_at"]:
        lines.append(f"Прибытие {when(trip['arrive_at'])}")
    place = [f"вагон {trip['carriage']}" if trip["carriage"] else "",
             f"место {trip['seat']}" if trip["seat"] else ""]
    if any(place):
        lines.append(", ".join(x for x in place if x).capitalize())
    if trip["delay_min"]:
        lines.append(f"Изменение времени: {trip['delay_min']:+d} мин")
    return "\n".join(lines)


def actions(trip_id: int) -> list[dict[str, str]]:
    return [
        {"label": "Задержка +10 мин", "action": f"tr:delay:{trip_id}:10"},
        {"label": "Задержка +30 мин", "action": f"tr:delay:{trip_id}:30"},
        {"label": "Удалить поездку", "action": f"tr:del:{trip_id}"},
    ]


def reminder(code: str, trip: dict[str, Any]) -> str:
    head = {
        "d24": "🧳 Поездка через сутки.",
        "h3": "⏰ До отправления 3 часа — пора выезжать.",
        "m60": "✈️ Регистрация скоро закроется, обычно за 40 минут до вылета.",
        "m40": "⏰ До отправления 40 минут.",
        "arr15": "🏁 Через 15 минут прибытие.",
    }[code]
    return f"{head}\n{card(trip)}"
