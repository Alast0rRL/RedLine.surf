"""Выгрузка еды в Google Таблицу — зеркало SQLite (SPEC 9).

* Только свой лист (по умолчанию «Дневник_v2»), создаётся при первой выгрузке, если его нет.
  В «Дневник», «Итоги по дням», «Открытые задачи» не пишем никогда (проверка в Config и здесь).
* Колонки как в «Дневнике»: A Дата, B Приём пищи, C Продукт, D Количество, E Ккал, F Белки,
  G Жиры, H Углеводы, плюс I — ID записи в SQLite. По I находится «своя» строка: повторная
  выгрузка не создаёт дублей, правка обновляет строку, удаление её убирает.
* Удалённая или отменённая запись удаляется из листа (решение исполнителя по SPEC 7.3: «строка
  удаляется или помечается»; удаление — итоги в листе совпадают с ботом без фильтров).
* Черновики не выгружаются: в таблице только подтверждённое.
* Фоновая, пакетами: что изменилось — помечено sync_version > synced_version. Нет связи —
  копится и догоняется; ошибка Google пишется в лог и sync_log, бот работает дальше.

Работа с Google спрятана за интерфейсом Sheet: настоящая реализация — gspread (как в v1,
app/google_sheets.py), в тестах — заглушка в памяти. gspread синхронный, поэтому вызывается
в отдельном потоке (asyncio.to_thread), чтобы не останавливать бота.
"""
from __future__ import annotations

import asyncio
import logging
from datetime import date
from pathlib import Path
from typing import Protocol

import aiosqlite

from redhead.config import FORBIDDEN_SHEETS
from redhead.timeutil import fmt_date, to_iso, utcnow

log = logging.getLogger(__name__)

HEADER = ["Дата", "Приём пищи", "Продукт", "Количество", "Ккал", "Белки", "Жиры", "Углеводы", "ID записи (Mari v2)"]
ID_COL = 9            # колонка I (нумерация с 1, как в gspread.col_values)
BATCH = 200           # сколько изменённых записей выгружать за один проход
LOOP_IDLE_SEC = 300   # без изменений — проверка раз в 5 минут (догнать после обрыва связи)
RETRY_SEC = 60        # после ошибки Google — повтор через минуту
EXPORTED = ("confirmed", "auto_confirmed")


class Sheet(Protocol):
    """Минимум операций с листом. Строки нумеруются с 1, строка 1 — заголовок."""

    def ensure(self) -> None: ...
    def ids_column(self) -> list[str]: ...
    def update_rows(self, rows: dict[int, list]) -> None: ...
    def append_rows(self, rows: list[list]) -> None: ...
    def delete_row(self, row: int) -> None: ...


class GspreadSheet:
    """Настоящий лист через gspread 6 (сигнатуры сверены с исходником gspread 6.2.1:
    service_account(filename=...), Client.open_by_key, Spreadsheet.worksheet / add_worksheet(title, rows, cols),
    Worksheet.col_values(col), batch_update(data, value_input_option), append_rows(values, value_input_option),
    delete_rows(start_index))."""

    def __init__(self, key_path: Path, sheet_id: str, sheet_name: str) -> None:
        if sheet_name.strip().casefold() in FORBIDDEN_SHEETS:
            raise ValueError(f"Лист «{sheet_name}» — не лист Mari v2")
        self.key_path = key_path
        self.sheet_id = sheet_id
        self.sheet_name = sheet_name
        self._ws = None

    def ensure(self) -> None:
        if self._ws is not None:
            return
        import gspread  # импорт здесь: без настроенной таблицы библиотека не нужна

        client = gspread.service_account(filename=str(self.key_path))
        book = client.open_by_key(self.sheet_id)
        try:
            ws = book.worksheet(self.sheet_name)
        except gspread.exceptions.WorksheetNotFound:
            ws = book.add_worksheet(title=self.sheet_name, rows=1000, cols=len(HEADER))
            log.info("Таблица: создан лист «%s»", self.sheet_name)
        # Лист новый или его создали заранее пустым — нужен заголовок в строке 1: строка 1 при
        # поиске своих записей пропускается, и запись в ней задвоилась бы (Worksheet.row_values)
        if not any(ws.row_values(1)):
            ws.update([HEADER], "A1:I1", value_input_option="RAW")
        self._ws = ws

    def ids_column(self) -> list[str]:
        return [str(v or "") for v in self._ws.col_values(ID_COL)]

    def update_rows(self, rows: dict[int, list]) -> None:
        if rows:
            self._ws.batch_update([{"range": f"A{r}:I{r}", "values": [v]} for r, v in rows.items()],
                                  value_input_option="RAW")

    def append_rows(self, rows: list[list]) -> None:
        if rows:
            # RAW: значения сохраняются как есть, Google их не разбирает. Иначе название продукта
            # «=IMAGE(...)» стало бы формулой, а «1/2» — датой. Числа передаются числами и остаются
            # числами; дата — текстом «ДД.ММ.ГГГГ» (формат интерфейса, SPEC 2).
            self._ws.append_rows(rows, value_input_option="RAW")

    def delete_row(self, row: int) -> None:
        self._ws.delete_rows(row)

    def reset(self) -> None:
        """После ошибки — переподключиться заново (истёк токен, лист удалили вручную)."""
        self._ws = None


def sheet_row(r: aiosqlite.Row) -> list:
    """Строка листа из записи food_entries + food_meals."""
    return [fmt_date(date.fromisoformat(r["local_date"])), r["meal_name"], r["product"], r["qty_text"],
            r["kcal"] if r["kcal"] is not None else "", r["p"] if r["p"] is not None else "",
            r["f"] if r["f"] is not None else "", r["c"] if r["c"] is not None else "", str(r["id"])]


class SheetSync:
    def __init__(self, db: aiosqlite.Connection, lock: asyncio.Lock, sheet: Sheet) -> None:
        self.db = db
        self.lock = lock
        self.sheet = sheet

    async def pending(self) -> list[aiosqlite.Row]:
        """Изменённые записи, кроме черновиков (их в листе нет и пока не должно быть)."""
        cur = await self.db.execute(
            "SELECT e.*, m.meal_name FROM food_entries e JOIN food_meals m ON m.id = e.meal_id "
            "WHERE e.sync_version > e.synced_version AND e.status != 'draft' ORDER BY e.id LIMIT ?", (BATCH,))
        return list(await cur.fetchall())

    async def sync_once(self) -> int:
        """Один проход выгрузки. Возвращает число обработанных записей. Ошибки Google — наружу.

        Лист проверяется (и при необходимости создаётся) в первом же проходе после запуска,
        даже без данных (SPEC 9: «создаётся ботом при первом запуске»); дальше — из памяти."""
        await asyncio.to_thread(self.sheet.ensure)
        rows = await self.pending()
        if not rows:
            return 0
        ids = await asyncio.to_thread(self.sheet.ids_column)
        # Номер строки листа по ID записи. Строка 1 — заголовок; если ID встретился дважды
        # (кто-то скопировал строку руками), лишние удалим.
        where: dict[str, list[int]] = {}
        for i, value in enumerate(ids, start=1):
            if i > 1 and value:
                where.setdefault(value, []).append(i)

        to_delete: list[int] = []
        updates: dict[int, list] = {}
        appends: list[list] = []
        for r in rows:
            found = where.get(str(r["id"]), [])
            if r["status"] in EXPORTED:
                if found:
                    updates[found[0]] = sheet_row(r)
                    to_delete += found[1:]
                else:
                    appends.append(sheet_row(r))
            else:  # cancelled / deleted — строки в листе быть не должно
                to_delete += found

        # Сначала обновления (номера строк ещё верные), затем удаления снизу вверх, затем добавления
        await asyncio.to_thread(self.sheet.update_rows, updates)
        for row in sorted(set(to_delete), reverse=True):
            await asyncio.to_thread(self.sheet.delete_row, row)
        await asyncio.to_thread(self.sheet.append_rows, appends)

        # Отметить выгруженное. Условие по версии: если запись изменили, пока шла выгрузка,
        # пометка останется и запись уйдёт в следующий проход.
        async with self.lock:
            await self.db.executemany(
                "UPDATE food_entries SET synced_version = ? WHERE id = ? AND sync_version = ?",
                [(r["sync_version"], r["id"], r["sync_version"]) for r in rows])
            await self.db.execute("INSERT INTO sync_log(at, ok, rows) VALUES (?, 1, ?)", (to_iso(utcnow()), len(rows)))
            await self.db.commit()
        log.info("Таблица: выгружено записей %s (новых %s, обновлено %s, удалено строк %s)",
                 len(rows), len(appends), len(updates), len(set(to_delete)))
        return len(rows)

    async def log_error(self, exc: Exception) -> None:
        async with self.lock:
            await self.db.execute("INSERT INTO sync_log(at, ok, rows, error) VALUES (?, 0, 0, ?)",
                                  (to_iso(utcnow()), type(exc).__name__))
            await self.db.commit()

    async def run(self, changed: asyncio.Event) -> None:
        """Фоновый цикл: выгрузка после изменений (событие) и раз в 5 минут на всякий случай."""
        while True:
            # Сбросить событие ДО выгрузки: правка, сделанная во время выгрузки, снова его взведёт
            changed.clear()
            try:
                while await self.sync_once() == BATCH:
                    pass  # большая очередь — выгружаем пакетами подряд
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 — Google недоступен, ключ не тот и т. п.
                log.warning("Таблица: выгрузка не удалась (%s), повтор через %s с", type(exc).__name__, RETRY_SEC)
                await self.log_error(exc)
                reset = getattr(self.sheet, "reset", None)
                if reset:
                    reset()
                # Пауза при ошибке — в любом случае, даже если владелец что-то правит: не долбим Google
                await asyncio.sleep(RETRY_SEC)
                continue
            try:
                await asyncio.wait_for(changed.wait(), timeout=LOOP_IDLE_SEC)
            except TimeoutError:
                pass
