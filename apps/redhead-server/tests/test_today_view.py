"""Итоги дня (/today, SPEC 0.12): краткий вид (ккал и вода с остатком), подробный вид и надписи кнопок записей."""
from __future__ import annotations

from datetime import date

from redhead.bot.food_texts import (NBSP, entry_button_text, progress_bar, today_short,
                                 today_text)
from redhead.food.estimate import Per100, Position
from redhead.food.calc import Norms, Nutrients
from redhead.food.service import DaySummary, Entry

DAY = date(2026, 11, 2)
ZERO = Nutrients(0, 0, 0, 0)


def summary(kcal: int, water: int, drafts: int = 0, norms: bool = True) -> DaySummary:
    return DaySummary(DAY, Nutrients(kcal, 10, 10, 10), Nutrients(drafts, 0, 0, 0), water, 2000,
                      Norms(2000, 120, 60, 200) if norms else None)


def test_short_view_main_numbers_only() -> None:
    text = today_short(summary(500, 750))
    assert text == ("📋 Итоги 02.11.2026\n\n"
                    "🍽 Еда: 500 из 2000 ккал\n"
                    "▓▓▓░░░░░░░ осталось 1500 ккал\n\n"
                    "💧 Вода: 750 из 2000 мл\n"
                    "▓▓▓▓░░░░░░ осталось 1250 мл")
    # Никаких БЖУ и списков в кратком виде
    assert "Белки" not in text and "Еда:\n" not in text


def test_short_view_over_norm_drafts_and_water_done() -> None:
    text = today_short(summary(2300, 2100, drafts=150))
    assert "▓▓▓▓▓▓▓▓▓▓ ⚠️ сверх нормы 300 ккал" in text
    assert "⏳ ждёт подтверждения: 150 ккал" in text
    assert "✅ цель выполнена" in text


def test_short_view_without_norms() -> None:
    text = today_short(summary(400, 0, norms=False))
    assert "🍽 Еда: 400 ккал" in text and "/settings" in text


def test_progress_bar_edges() -> None:
    assert progress_bar(0, 2000) == "░" * 10
    assert progress_bar(5000, 2000) == "▓" * 10
    assert progress_bar(10, 0) == ""


def test_details_no_orphan_units_and_over_norm() -> None:
    """«г» и «мл» не отрываются от числа, «осталось» — от числа; перебор — «сверх нормы», а не «-71,1»."""
    text = today_text(DaySummary(DAY, Nutrients(1484, 58.3, 64.3, 166.7), ZERO, 1250, 3000,
                                 Norms(2195, 200, 112.5, 95.6)), has_records=True)
    assert f"Белки: 58,3 из 200{NBSP}г, осталось{NBSP}141,7{NBSP}г" in text
    assert f"Углеводы: 166,7 из 95,6{NBSP}г, сверх{NBSP}нормы{NBSP}71,1{NBSP}г" in text
    assert f"💧 Вода: 1250 из 3000{NBSP}мл, осталось{NBSP}1750{NBSP}мл" in text
    assert "-71" not in text and "Записи за день — в ленте." in text


def make_entry(product: str, qty: str, kcal: int | None, source: str = "base",
               status: str = "confirmed") -> Entry:
    n = Nutrients(kcal, 1, 1, 1) if kcal is not None else None
    pos = Position(product, 1, "шт", 100, qty, Per100(100, 1, 1, 1), None, None, source, None, n)
    return Entry(1, 1, 1, pos, status, "2026-11-02", "18:44")


def test_entry_button_text() -> None:
    """Кнопка записи: название, количество без граммов в скобках, ккал; ≈ — оценка модели, ⏳ — черновик."""
    assert entry_button_text(make_entry("Яйцо", "3 шт (165 г)", 256)) == "Яйцо 3 шт · 256 ккал"
    assert entry_button_text(make_entry("Капучино", "2 шт (500 г)", 90, source="llm")) == "Капучино 2 шт · ≈90 ккал"
    assert entry_button_text(make_entry("Гречка", "150 г", 165, status="draft")) == "⏳ Гречка 150 г · 165 ккал"
    assert entry_button_text(make_entry("Суп", "300 г", None, source="pending")) == "Суп 300 г · ⚠️ не посчитано"
    long = entry_button_text(make_entry("Комплексный обед с котлетой и пюре", "495 г", 700))
    assert long == "Комплексный обед с ко… 495 г · 700 ккал"
