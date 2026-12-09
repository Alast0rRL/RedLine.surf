"""Сборка заметки .md для Obsidian.

Формат согласован с владельцем: без frontmatter (решение 01.11.2026, SPEC 7.1), тело как у
старого плагина Telegram Sync:

    ![[0. Inbox/Telegram/photos/...]]   ← по строке на вложение
    <пустая строка>
    текст сообщения (Markdown)

Модуль не зависит от Telegram и не ходит в сеть: на вход — готовые тексты и описание
вложений, на выход — строка Markdown. Поэтому легко тестируется.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

# Лимит скачивания файлов ботом через облачный Bot API — 20 МБ.
MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024

# --- Правило экранирования обычного текста --------------------------------------
# Экранируем минимально — только то, что Obsidian иначе случайно превратит в
# форматирование:
# * «\» — сам символ экранирования (иначе «\*» из текста съест обратную косую);
# * «*», «_» — курсив/жирный; «`» — код; «[», «]» — ссылки и вики-ссылки;
#   «~» — зачёркивание;
# * «=» — только если стоят два и больше подряд («==» — подсветка Obsidian);
# * «<» — только если за ним идёт буква, «/» или «!» (начало HTML-тега/комментария);
# * «#» и «>» — только в начале строки.
_INLINE_ESCAPE_RE = re.compile(r"([\\*_`\[\]~])|(=(?==)|(?<==)=)|(<(?=[A-Za-z/!]))")
_LINE_START_RE = re.compile(r"(^|\n)([ ]{0,3})([#>])")


def _escape_text(value: str, line_start: bool) -> str:
    """Экранировать обычный текст по правилу выше."""
    value = _INLINE_ESCAPE_RE.sub(lambda m: "\\" + m.group(0), value)
    # «<%» — начало команды плагина Templater: при создании файла он может её выполнить.
    value = value.replace("<%", "<\\%")

    def _line_start_sub(m: re.Match[str]) -> str:
        if m.start() == 0 and not m.group(1) and not line_start:
            return m.group(0)
        return f"{m.group(1)}{m.group(2)}\\{m.group(3)}"

    return _LINE_START_RE.sub(_line_start_sub, value)


def escape_plain(value: str) -> str:
    """Экранировать недоверенный текст (имя файла, источника, места)."""
    return _escape_text(value, line_start=False)


@dataclass
class AttachmentView:
    """Вложение, как оно попадёт в заметку (после попытки скачать)."""

    kind: str
    subfolder: str
    file_name: str
    status: str               # ok | too_large | download_failed
    size: int | None
    original_name: str | None = None


def _one_line(text: str) -> str:
    """Имя источника — в одну строку: переводы строк и управляющие символы → пробел."""
    return " ".join("".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in text).split())


def _md_link_text(text: str) -> str:
    """Недоверенная строка в одну строку с экранированием Markdown."""
    return escape_plain(_one_line(text))


def _size_mb(size: int | None) -> str:
    if not size:
        return "размер неизвестен"
    return f"{size / 1024 / 1024:.1f} МБ".replace(".", ",")


def build_note(
    texts: list[str],
    attachments: list[AttachmentView],
    *,
    inbox_rel: str,
    limit_bytes: int = MAX_DOWNLOAD_BYTES,
) -> str:
    """Собрать полный текст заметки.

    texts — готовые Markdown-фрагменты по порядку (одно или несколько сообщений);
    attachments — вложения заметки. Свойств (frontmatter) нет — решение владельца
    01.11.2026 (SPEC 7.1): только тело, как у старого плагина.
    """
    body: list[str] = []

    embeds = [
        f"![[{inbox_rel}/{a.subfolder}/{a.file_name}]]" for a in attachments if a.status == "ok"
    ]
    warnings = []
    for a in attachments:
        shown = a.original_name or a.file_name
        if a.status == "too_large":
            warnings.append(
                f"> ⚠️ Файл «{_md_link_text(shown)}» ({_size_mb(a.size)}) больше лимита "
                f"({limit_bytes // (1024 * 1024)} МБ) — не скачан, оригинал в Telegram."
            )
        elif a.status == "download_failed":
            warnings.append(
                f"> ⚠️ Файл «{_md_link_text(shown)}» не удалось скачать — оригинал в Telegram."
            )
    if embeds:
        body.append("\n".join(embeds))
    if warnings:
        body.append("\n".join(warnings))

    body.extend(t for t in texts if t)

    return "\n\n".join(body) + "\n"
