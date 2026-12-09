"""Вставка раздела «# Показатели» в ежедневную заметку Obsidian.

Модуль работает на ноутбуке владельца (Windows) в составе «забиралки», поэтому
использует ТОЛЬКО стандартную библиотеку Python: его копируют без pip.

Раздел бота — строка `# Показатели` и идущие сразу под ней строки таблицы (`| … |`)
и пустые строки. Первая любая другая строка (`# Чеклист ежедневный`, текст владельца …)
уже не раздел бота: так текст владельца не сотрётся, даже если под разделом нет
заголовка. Сервер присылает раздел именно в таком виде (заголовок + таблица). Маркеры
`<!-- mari:start/end -->` больше не используются (решение владельца 01.11.2026, SPEC 0.8):
сервер присылает готовый Markdown раздела вместе с заголовком, а здесь он подставляется
на место старого.

Главные гарантии:
* всё вне раздела не меняется НИ НА БАЙТ: кодировка UTF-8, BOM (если был),
  тип переводов строк (CRLF/LF), отсутствие перевода строки в конце файла;
  пустые строки в конце раздела (отступ до следующего заголовка) тоже сохраняются;
* если разметка неоднозначна (два раздела «# Показатели») — файл не трогаем,
  а поднимаем `DailyNoteError` с понятной русской причиной (уходит владельцу в Telegram);
* запись атомарна: новый текст пишется во временный файл в той же папке
  и подменяет заметку через `os.replace`; если владелец успел изменить
  заметку во время записи — всё пересчитывается заново.
"""
from __future__ import annotations

import hashlib
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Callable

# Заголовок раздела бота: первая строка блока, который присылает сервер
HEADING = "# Показатели"

# Строка таблицы Markdown: начинается с «|» (пробелы перед ней допускаются)
_TABLE_ROW_RE = re.compile(r"^[ \t]*\|")

# Старые маркеры (до SPEC 0.8). В заметках, созданных раньше, блок стоит между ними:
# при первом обновлении такой блок вместе с маркерами заменяется разделом «# Показатели».
LEGACY_START = "<!-- mari:start -->"
LEGACY_END = "<!-- mari:end -->"

# Встроенный шаблон новой ежедневной заметки (образец владельца от 01.11.2026, LF).
# Используется, если в хранилище нет своего шаблона. Раздел «# Показатели» заполняет бот;
# чеклист — следующий заголовок, поэтому отмеченные галочки бот не стирает.
BUILTIN_TEMPLATE = (
    "# Показатели\n"
    "\n"
    "# Чеклист ежедневный\n"
    "- [ ] Выспался\n"
    "- [ ] Подвигался (потренировался)\n"
    "- [ ] Сделал что-то по учебе\n"
    "\n"
    "# Выжимка\n"
    "\n"
    "# Сырой рассказ\n"
)

# Метка порядка байтов UTF-8. Obsidian её не пишет, но Блокнот Windows — может.
_BOM = b"\xef\xbb\xbf"

# Сколько раз пытаться подменить заблокированный файл (Windows: заметку держит
# антивирус, синхронизация или сам Obsidian) и пауза между попытками в секундах.
_REPLACE_ATTEMPTS = 5
_REPLACE_DELAY_S = 0.2


class DailyNoteError(Exception):
    """Ошибка обновления ежедневной заметки.

    Атрибут `reason` — понятный владельцу русский текст: забиралка отправляет
    его в Telegram, поэтому без технических подробностей вроде стека вызовов.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


# ---------------------------------------------------------------- разбор текста


def _split_lines(text: str) -> list[str]:
    """Разбить текст на строки, СОХРАНЯЯ окончания строк.

    Режем только по `\\n` (окончание `\\r\\n` остаётся в строке целиком).
    `str.splitlines` не подходит: он режет ещё и по `\\x0b`, `\\u2028` и т. п.,
    из-за чего «строки» не совпали бы с тем, что видит Obsidian.
    Склейка `"".join(...)` всегда возвращает исходный текст байт в байт.
    """
    lines = text.split("\n")
    result = [line + "\n" for line in lines[:-1]]
    if lines[-1]:
        # Последняя строка без перевода строки (файл не заканчивается на \n)
        result.append(lines[-1])
    return result


def _line_content(line: str) -> str:
    """Содержимое строки без окончания `\\n` / `\\r\\n`."""
    return line.rstrip("\n").rstrip("\r")


def _detect_newline(text: str) -> str:
    """Стиль переводов строк: если в тексте есть хоть один CRLF — CRLF, иначе LF."""
    return "\r\n" if "\r\n" in text else "\n"


def _normalize_block(block_markdown: str, newline: str) -> str:
    """Привести блок к нужному стилю переводов строк.

    Сервер присылает блок с LF, но на всякий случай CRLF/CR тоже приводим к LF,
    затем срезаем ведущие/хвостовые пустые строки (`strip("\\n")`) и переводим
    в стиль заметки. Результат — без завершающего перевода строки.
    """
    text = block_markdown.replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    return text.replace("\n", newline)


def _is_blank(line: str) -> bool:
    return not _line_content(line).strip()


def _find_section(lines: list[str]) -> tuple[int, int] | None:
    """Найти раздел «# Показатели»: (первая строка, строка после раздела) или None, если его нет.

    Раздел — заголовок и следующие за ним строки таблицы и пустые строки; первая другая
    строка его заканчивает. Два раздела — `DailyNoteError`: непонятно, какой обновлять.
    """
    starts = [i for i, line in enumerate(lines) if _line_content(line).strip() == HEADING]
    if not starts:
        return None
    if len(starts) > 1:
        raise DailyNoteError(f"в заметке несколько разделов «{HEADING}» — непонятно, какой обновлять")
    start = starts[0]
    end = len(lines)
    for idx in range(start + 1, len(lines)):
        content = _line_content(lines[idx])
        if content.strip() and not _TABLE_ROW_RE.match(content):
            end = idx
            break
    return start, end


def _find_legacy_block(lines: list[str]) -> tuple[int, int] | None:
    """Старый блок между маркерами: (строка START, строка END) или None.

    Ищем только корректную пару, где каждый маркер стоит на своей строке; любая другая
    разметка — не наша, её не трогаем (раздел тогда просто вставится сверху).
    """
    starts = [i for i, ln in enumerate(lines) if _line_content(ln).strip() == LEGACY_START]
    ends = [i for i, ln in enumerate(lines) if _line_content(ln).strip() == LEGACY_END]
    if len(starts) == 1 and len(ends) == 1 and starts[0] < ends[0]:
        return starts[0], ends[0]
    return None


def _frontmatter_end(lines: list[str]) -> int:
    """Число строк YAML frontmatter в начале заметки (0, если его нет).

    Frontmatter — первая строка `---` и закрывающая строка `---` ниже.
    Пробелы в конце строки-черты допускаются. Без закрывающей черты это
    не frontmatter, а просто текст.
    """
    if not lines or _line_content(lines[0]).rstrip() != "---":
        return 0
    for idx in range(1, len(lines)):
        if _line_content(lines[idx]).rstrip() == "---":
            return idx + 1
    return 0


def _apply_to_text(text: str, block_markdown: str) -> str:
    """Подставить раздел в уже декодированный текст (без BOM)."""
    newline = _detect_newline(text)
    block = _normalize_block(block_markdown, newline)
    lines = _split_lines(text)

    section = _find_section(lines)
    if section is not None:
        start, end = section
        # Пустые строки в конце раздела — отступ владельца до следующего заголовка: оставляем
        keep_from = end
        while keep_from > start + 1 and _is_blank(lines[keep_from - 1]):
            keep_from -= 1
        prefix = "".join(lines[:start])
        suffix = "".join(lines[keep_from:])
        # Раздел шёл до конца файла без перевода строки в конце — так и оставляем
        no_final_newline = keep_from == len(lines) and not text.endswith("\n")
        middle = block if no_final_newline else block + newline
        return prefix + middle + suffix

    legacy = _find_legacy_block(lines)
    if legacy is not None:
        # Заметка из времён маркеров: старый блок вместе с маркерами → раздел «# Показатели»
        start, end = legacy
        return "".join(lines[:start]) + block + newline + "".join(lines[end + 1:])

    # Раздела нет: вставляем в начало, но после frontmatter (он обязан быть первым)
    head_count = _frontmatter_end(lines)
    head = "".join(lines[:head_count])
    if head and not head.endswith("\n"):
        # Файл целиком — frontmatter без перевода строки в конце: иначе заголовок
        # приклеился бы к закрывающей черте. Единственный случай, когда добавляем символ вне раздела.
        head += newline
    rest = "".join(lines[head_count:])
    return head + block + newline + (newline if rest else "") + rest


# ---------------------------------------------------------------- публичный интерфейс


def apply_block(original: bytes | None, block_markdown: str, template_text: str | None) -> bytes:
    """Вернуть новые байты заметки с подставленным блоком.

    * `original=None` — заметки ещё нет: берём `template_text` (пустой/None →
      `BUILTIN_TEMPLATE`) и заменяем в нём раздел «# Показатели» (нет раздела —
      вставляем сверху); результат — UTF-8 без BOM, переводы строк как в шаблоне.
    * `original` — байты существующей заметки: BOM снимается и возвращается
      на место, текст декодируется строго как UTF-8, стиль переводов строк
      сохраняется; раздел заменяется, а если его нет — вставляется сверху /
      сразу после frontmatter.

    Функция чистая (ничего не пишет на диск) и идемпотентная:
    `apply_block(apply_block(x)) == apply_block(x)`.
    """
    if original is None:
        template = template_text or BUILTIN_TEMPLATE
        return _apply_to_text(template, block_markdown).encode("utf-8")

    bom = b""
    body = original
    if body.startswith(_BOM):
        bom, body = _BOM, body[len(_BOM):]
    try:
        text = body.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise DailyNoteError("заметка не в UTF-8") from exc
    return bom + _apply_to_text(text, block_markdown).encode("utf-8")


def _read_note(path: Path) -> bytes | None:
    """Прочитать заметку целиком; `None`, если файла нет."""
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise DailyNoteError(f"не удалось прочитать заметку {path.name}: {exc}") from exc


def _digest(data: bytes | None) -> str | None:
    """sha256 содержимого; `None` означает «файла нет» (отличается от пустого файла)."""
    return None if data is None else hashlib.sha256(data).hexdigest()


def _replace_with_retry(tmp: Path, path: Path) -> None:
    """`os.replace` с повторами при PermissionError.

    На Windows подмена падает с PermissionError, пока файл открыт другим
    процессом (Obsidian, антивирус, синхронизация). Обычно это доли секунды,
    поэтому ждём `_REPLACE_DELAY_S` и пробуем снова, всего `_REPLACE_ATTEMPTS` раз.
    """
    for attempt in range(_REPLACE_ATTEMPTS):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt + 1 >= _REPLACE_ATTEMPTS:
                break
            time.sleep(_REPLACE_DELAY_S)
    raise DailyNoteError(f"заметка {path.name} занята другой программой, записать не удалось")


def update_daily_note(
    path: Path,
    block_markdown: str,
    template_text: str | None,
    max_retries: int = 3,
    _before_replace: Callable[[], None] | None = None,
) -> bool:
    """Атомарно обновить раздел «# Показатели» в заметке `path`.

    Возвращает True, если файл изменён (или создан), False — если блок уже
    актуален и файл не трогали (mtime тоже не меняется).

    Алгоритм (одна попытка):
    1. прочитать байты заметки (нет файла → None) и запомнить sha256;
    2. посчитать новые байты через `apply_block`; совпали со старыми → выход, False;
    3. записать их во временный файл `.mari-*.tmp` в ТОЙ ЖЕ папке (тогда `os.replace`
       атомарен — тот же диск), flush + fsync;
    4. перечитать заметку: если она изменилась (владелец печатает прямо сейчас,
       файл появился или исчез) — удалить временный файл и начать заново;
    5. `os.replace(tmp, path)` с повторами при PermissionError.

    Всего делается не больше `max_retries` попыток (минимум одна); если файл
    менялся каждый раз — `DailyNoteError("файл менялся во время записи")`.
    Временный файл удаляется при любой ошибке.

    `_before_replace` — точка подмены для тестов: вызывается между шагами 3 и 4,
    чтобы сымитировать правку заметки владельцем во время записи.
    """
    path = Path(path)
    for _attempt in range(max(1, max_retries)):
        # Шаги 1–2: прочитать и посчитать новый текст
        original = _read_note(path)
        original_digest = _digest(original)
        new = apply_block(original, block_markdown, template_text)
        if new == original:
            return False

        if original is None:
            # Новая заметка: папки дня может ещё не быть
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise DailyNoteError(f"не удалось создать папку {path.parent.name}: {exc}") from exc

        # Шаг 3: временный файл рядом с заметкой
        try:
            fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=".mari-", suffix=".tmp")
        except OSError as exc:
            raise DailyNoteError(f"не удалось создать временный файл рядом с {path.name}: {exc}") from exc
        tmp = Path(tmp_name)
        replaced = False
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(new)
                fh.flush()
                os.fsync(fh.fileno())
            _copy_permissions(path if original is not None else None, tmp)

            if _before_replace is not None:
                _before_replace()

            # Шаг 4: не изменилась ли заметка, пока мы писали временный файл
            if _digest(_read_note(path)) != original_digest:
                continue  # временный файл удалит finally

            # Шаг 5: атомарная подмена
            _replace_with_retry(tmp, path)
            replaced = True
            return True
        except OSError as exc:
            raise DailyNoteError(f"не удалось записать заметку {path.name}: {exc}") from exc
        finally:
            if not replaced:
                try:
                    tmp.unlink()
                except FileNotFoundError:
                    pass
                except OSError:
                    # Не смогли удалить мусор — не повод скрывать исходную ошибку
                    pass
    raise DailyNoteError("файл менялся во время записи")


def _copy_permissions(source: Path | None, tmp: Path) -> None:
    """Дать временному файлу права, как у заметки.

    `mkstemp` создаёт файл с правами 0600; после `os.replace` заметка получила
    бы их же. Для существующей заметки копируем её права, для новой ставим
    обычные 0644. На Windows это практически ни на что не влияет (только флаг
    «только чтение»), ошибки игнорируем — это не повод срывать запись.
    """
    try:
        if source is not None:
            os.chmod(tmp, os.stat(source).st_mode & 0o7777)
        else:
            os.chmod(tmp, 0o644)
    except OSError:
        pass
