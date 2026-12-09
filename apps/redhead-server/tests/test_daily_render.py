"""Тесты рендера управляемого блока ежедневной заметки (`redhead/daily/render.py`)."""
from __future__ import annotations

from datetime import date

import daily_block
from redhead.daily.render import md_escape_cell, md_table, render_block


def test_render_block_structure() -> None:
    """Пустой день: «# Показатели», пустая строка, шапка таблицы с нулями (образец владельца)."""
    block = render_block(date(2026, 10, 31))
    assert block == (
        "# Показатели\n"
        "\n"
        "| Вода: 0 мл | Ккал: 0 |\n"
        "| --- | --- |"
    )
    # Без CR и без хвостового перевода строки
    assert "\r" not in block and not block.endswith("\n")


def test_render_block_does_not_depend_on_day_yet() -> None:
    """На этапе без данных блок одинаков для любого дня."""
    assert render_block(date(2026, 1, 1)) == render_block(date(2026, 12, 31))


def test_md_escape_cell() -> None:
    """None → пустая строка; `|` экранируется; переводы строк → пробел; пробелы по краям срезаются."""
    assert md_escape_cell(None) == ""
    assert md_escape_cell("Сыр | Гауда") == "Сыр \\| Гауда"
    assert md_escape_cell("строка1\nстрока2\r\nстрока3\rстрока4") == "строка1 строка2 строка3 строка4"
    assert md_escape_cell("  120 г  ") == "120 г"
    assert md_escape_cell(42) == "42"
    assert md_escape_cell(1.5) == "1.5"


def test_md_table_empty() -> None:
    """Нет строк → остаётся шапка таблицы (в ней итоги дня)."""
    assert md_table(["Продукт", "Ккал"], []) == "| Продукт | Ккал |\n| --- | --- |"


def test_md_table_escapes_and_formats() -> None:
    """Таблица: заголовки, разделитель, строки; `|` в названии продукта экранирован, None → пусто."""
    table = md_table(
        ["Продукт", "Ккал"],
        [["Чай | с лимоном", 5], ["Суп\nкуриный", None]],
    )
    assert table == (
        "| Продукт | Ккал |\n"
        "| --- | --- |\n"
        "| Чай \\| с лимоном | 5 |\n"
        "| Суп куриный |  |"
    )


def test_compat_with_picker_template() -> None:
    """Блок сервера + встроенный шаблон забиралки: после раздела без изменений идут чеклист, «# Выжимка», «# Сырой рассказ»."""
    block = render_block(date(2026, 10, 31))
    note = daily_block.apply_block(None, block, daily_block.BUILTIN_TEMPLATE).decode("utf-8")
    assert note.startswith(f"{block}\n\n# Чеклист ежедневный\n- [ ] Выспался\n")
    # Шаблонная часть после раздела — побайтно как в шаблоне
    tail = daily_block.BUILTIN_TEMPLATE.split("# Показатели\n", 1)[1]
    assert note == block + "\n" + tail
    # Повторное применение того же блока ничего не меняет
    assert daily_block.apply_block(note.encode(), block, None) == note.encode()
