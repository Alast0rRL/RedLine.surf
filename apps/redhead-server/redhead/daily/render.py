"""Рендер управляемого блока Мари для ежедневной заметки Obsidian.

Сервер собирает Markdown раздела «# Показатели», который забиралка
(`picker/daily_block.py`) ставит на место такого же раздела в
`2.Everyday/ДД.ММ.ГГГГ.md` (раздел — до следующего заголовка «# …»; маркеров нет,
SPEC 0.8). Текст — с заголовком, переводами строк LF и без хвостового перевода
строки — так ожидает `daily_block.apply_block`.

Вид блока (образец владельца, 01.11.2026, SPEC 7.7):

    # Показатели

    | Вода: 1500 мл | Ккал: 642 |
    | --- | --- |
    | Сосиски 4 шт | 520 |
    | Яичница 2 шт | 122 |

Чеклист, «# Выжимка» и «# Сырой рассказ» — следующие разделы заметки:
их правит владелец, бот их не трогает.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date

from redhead.food.calc import fmt_num
from redhead.food.service import EATEN, DaySummary, Entry, FoodService

# Заголовок блока — совпадает с шаблоном ежедневной заметки
# (`daily_block.BUILTIN_TEMPLATE`), чтобы новая заметка выглядела одинаково.
TITLE = "# Показатели"


def md_escape_cell(value: object) -> str:
    """Подготовить значение к ячейке Markdown-таблицы.

    * `None` → пустая строка;
    * `|` → `\\|` (иначе символ разорвал бы ячейку, например «Чай | с лимоном»);
    * переводы строк (`\\r\\n`, `\\n`, `\\r`) → пробел: строка таблицы обязана
      умещаться в одну строку Markdown;
    * `<` → `&lt;`: название продукта пишет пользователь — HTML-разметка из него не
      должна попасть в заметку. Obsidian показывает `&lt;` как обычный «<».
      Строки таблицы начинаются с «|», а переводы строк убраны, поэтому заголовок
      «# …» из названия получиться не может и раздел бота не разорвёт;
    * пробелы по краям срезаются.
    """
    if value is None:
        return ""
    text = str(value)
    text = text.replace("\r\n", " ").replace("\n", " ").replace("\r", " ")
    text = text.replace("|", "\\|").replace("<", "&lt;")
    return text.strip()


def md_table(headers: list[str], rows: list[list[object]]) -> str:
    """Собрать Markdown-таблицу (без хвостового перевода строки).

    Строка заголовка выводится всегда, даже без строк данных: в заголовке
    блока стоят итоги дня (вода и ккал), и они нужны и в пустой день.
    Короткие строки дополняются пустыми ячейками до числа колонок заголовка.
    """
    def _row(cells: list[object]) -> str:
        padded = list(cells) + [None] * (len(headers) - len(cells))
        return "| " + " | ".join(md_escape_cell(cell) for cell in padded) + " |"

    lines = [_row(list(headers)), "| " + " | ".join("---" for _ in headers) + " |"]
    lines.extend(_row(row) for row in rows)
    return "\n".join(lines)


@dataclass(frozen=True)
class BlockData:
    """Данные дня для блока: итоги (вода, ккал) и позиции еды."""
    summary: DaySummary
    foods: list[Entry]


def _food_rows(foods: list[Entry]) -> list[list[object]]:
    """Строки «Продукт количество | ккал» — только съеденное (подтверждено или автоподтверждено).

    Черновики («ждёт подтверждения») не показываются: в заголовке стоит сумма
    только съеденного, и строки должны с ней сходиться. Позиция без цифр
    («досчитать позже») — «?» вместо ккал.
    """
    rows: list[list[object]] = []
    for e in foods:
        if e.status not in EATEN:
            continue
        n = e.pos.nutrients
        rows.append([f"{e.pos.product} {e.pos.qty_text}", fmt_num(n.kcal) if n else "?"])
    return rows


def render_block(day: date, data: BlockData | None = None) -> str:
    """Markdown блока Мари для дня `day` (LF, без хвостового перевода строки).

    data None — пустой день: «Вода: 0 мл | Ккал: 0» без строк еды.
    """
    _ = day  # дата уже учтена в data; параметр оставлен для единообразия вызовов
    water_ml, kcal, rows = 0, 0.0, []
    if data is not None:
        water_ml, kcal = data.summary.water_ml, data.summary.eaten.kcal
        rows = _food_rows(data.foods)
    table = md_table([f"Вода: {water_ml} мл", f"Ккал: {fmt_num(kcal)}"], rows)
    # Пустая строка между заголовком и таблицей — как в образце владельца
    return f"{TITLE}\n\n{table}"


async def render_day(food: FoodService, day: date) -> str:
    """Собрать данные дня из БД и отрисовать блок — то, что отдаёт API забиралке."""
    data = BlockData(await food.summary(day), await food.day_entries(day))
    return render_block(day, data)
