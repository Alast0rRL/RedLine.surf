"""Преобразование сущностей Telegram (MessageEntity) в Markdown для Obsidian.

Telegram присылает текст без разметки плюс список сущностей (entities): «с такого
по такое место — жирный», «здесь ссылка» и т. д. Здесь они собираются обратно в
Markdown, который понимает Obsidian.

Про смещения: ``MessageEntity.offset`` и ``MessageEntity.length`` заданы в
единицах UTF-16 (code units), а не в символах Python. Источник — Bot API, см.
docstring полей в ``aiogram/types/message_entity.py`` («Offset in UTF-16 code
units ...», https://core.telegram.org/api/entities#entity-length). Эмодзи вроде
😀 занимает 2 единицы UTF-16, поэтому резать ``str`` по offset напрямую нельзя.
Мы используем механизм aiogram (:class:`TextDecoration`, ``add_surrogates`` /
``remove_surrogates``): текст кодируется в UTF-16-LE, и смещение ×2 — это индекс
в байтах.

Обход сущностей (``_unparse_entities``) переопределён по сравнению с aiogram,
потому что нам нужно больше контекста, чем даёт базовый класс:

* для ``code``/``pre`` и «автоматических» сущностей (url, email, …) нужен
  исходный текст без экранирования;
* для экранирования ``#`` и ``>`` нужно знать, стоит ли кусок в начале строки;
* блоки (``pre``, цитаты) должны начинаться и заканчиваться на отдельной строке.
"""
from __future__ import annotations

import re
from datetime import datetime
from urllib.parse import quote as url_quote

from aiogram.enums import MessageEntityType
from aiogram.types import MessageEntity
from aiogram.utils.text_decorations import TextDecoration, add_surrogates, remove_surrogates

__all__ = ["ObsidianMarkdownDecoration", "entities_to_markdown"]

# Сущности, текст которых выводится как есть, без экранирования:
# код (внутри кода Markdown не работает) и «распознанные» Telegram куски —
# ссылки, почта, упоминания и т. п. (экранирование сломало бы, например, URL
# с «_», который Obsidian подсвечивает как ссылку).
_RAW_TYPES = frozenset(
    {
        MessageEntityType.CODE,
        MessageEntityType.PRE,
        MessageEntityType.URL,
        MessageEntityType.EMAIL,
        MessageEntityType.MENTION,
        MessageEntityType.HASHTAG,
        MessageEntityType.CASHTAG,
        MessageEntityType.BOT_COMMAND,
        MessageEntityType.PHONE_NUMBER,
    }
)

# Блочные сущности: в Markdown они обязаны стоять на отдельных строках.
_BLOCK_TYPES = frozenset(
    {
        MessageEntityType.PRE,
        MessageEntityType.BLOCKQUOTE,
        MessageEntityType.EXPANDABLE_BLOCKQUOTE,
    }
)

# --- Правило экранирования обычного текста --------------------------------------
# Экранируем минимально — только то, что Obsidian иначе случайно превратит в
# форматирование:
# * «\» — сам символ экранирования (иначе «\*» из текста съест обратную косую);
# * «*», «_» — курсив/жирный; «`» — код; «[», «]» — ссылки и вики-ссылки;
#   «~» — зачёркивание;
# * «=» — только если стоят два и больше подряд («==» — подсветка Obsidian);
#   одиночное «a=b» не трогаем;
# * «<» — только если за ним идёт буква, «/» или «!» (начало HTML-тега/комментария:
#   Obsidian отрисовывает HTML); «1 < 2» не трогаем;
# * «#» и «>» — только в начале строки (с отступом до 3 пробелов): там они
#   превращаются в заголовок/тег и цитату. «#тег» в середине строки остаётся
#   тегом Obsidian — это полезно.
# Списки («- », «1. ») не экранируем: на вид они совпадают с исходным текстом.
_INLINE_ESCAPE_RE = re.compile(r"([\\*_`\[\]~])|(=(?==)|(?<==)=)|(<(?=[A-Za-z/!]))")
_LINE_START_RE = re.compile(r"(^|\n)([ ]{0,3})([#>])")


def _escape_text(value: str, line_start: bool) -> str:
    """Экранировать обычный текст по правилу выше.

    ``line_start`` — стоит ли начало ``value`` в начале строки итогового текста
    (нужно, чтобы правильно решить судьбу «#»/«>» в первой позиции).
    """
    value = _INLINE_ESCAPE_RE.sub(lambda m: "\\" + m.group(0), value)
    # «<%» — начало команды плагина Templater: при создании файла он может её выполнить.
    # Разрываем последовательность: «<\%» в просмотре выглядит как «<%», но не исполняется.
    value = value.replace("<%", "<\\%")

    def _line_start_sub(m: re.Match[str]) -> str:
        # Первая позиция куска экранируется, только если это начало строки.
        if m.start() == 0 and not m.group(1) and not line_start:
            return m.group(0)
        return f"{m.group(1)}{m.group(2)}\\{m.group(3)}"

    return _LINE_START_RE.sub(_line_start_sub, value)


def _wrap_inline(value: str, marker_open: str, marker_close: str | None = None) -> str:
    """Обернуть текст маркерами, вынеся пробелы по краям наружу.

    Telegram допускает «**жирный **» с пробелом внутри, а Markdown такую
    разметку не распознаёт. Поэтому ведущие/хвостовые пробельные символы
    ставим снаружи маркеров. Если внутри одни пробелы — маркеры не нужны.
    """
    close = marker_open if marker_close is None else marker_close
    core = value.strip()
    if not core:
        return value
    lead = value[: len(value) - len(value.lstrip())]
    trail = value[len(value.rstrip()) :]
    return f"{lead}{marker_open}{core}{close}{trail}"


# Пробел нулевой ширины: невидим, но разрывает опасные последовательности внутри кода,
# где обратный слэш показался бы буквально.
_ZWSP = "\u200b"

# Языки блоков кода, которые Obsidian-плагины ИСПОЛНЯЮТ (Dataview JS, Templater, запросы).
# Язык приходит от отправителя (например, в пересланном посте), поэтому такие блоки
# превращаем в обычный текст. Остальные языки — только по безопасному шаблону.
_DANGEROUS_LANGS = frozenset({"dataview", "dataviewjs", "tasks", "query", "templater", "button", "meta-bind",
                              "meta-bind-js", "js-engine", "run-js", "chart", "tracker", "excalidraw"})
_LANG_RE = re.compile(r"^[A-Za-z0-9_+.#-]{1,30}$")


def _safe_language(language: str) -> str:
    lang = (language or "").strip()
    if not _LANG_RE.match(lang) or lang.lower() in _DANGEROUS_LANGS:
        return ""
    return lang


def _defuse_code(value: str) -> str:
    """Обезвредить содержимое кода: «<%» (Templater) и инлайн-запросы Dataview «= …» / «$= …»."""
    value = value.replace("<%", "<" + _ZWSP + "%")
    if value.startswith(("=", "$=")):
        value = _ZWSP + value
    return value


def _fence_for(value: str, char: str = "`", min_len: int = 3) -> str:
    """Подобрать «забор» из обратных кавычек длиннее любой серии внутри текста."""
    longest = max((len(run) for run in re.findall(f"{re.escape(char)}+", value)), default=0)
    return char * max(min_len, longest + 1)


class ObsidianMarkdownDecoration(TextDecoration):
    """Отрисовка сущностей Telegram в Markdown-диалекте Obsidian."""

    # --- инлайновое форматирование -------------------------------------------
    def bold(self, value: str) -> str:
        return _wrap_inline(value, "**")

    def italic(self, value: str) -> str:
        return _wrap_inline(value, "*")

    def underline(self, value: str) -> str:
        # В Markdown нет подчёркивания — используем HTML-тег, Obsidian его рисует.
        return _wrap_inline(value, "<u>", "</u>")

    def strikethrough(self, value: str) -> str:
        return _wrap_inline(value, "~~")

    def spoiler(self, value: str) -> str:
        # Спойлера в Obsidian нет; ближайший аналог «спрятанного» — подсветка ==x==.
        return _wrap_inline(value, "==")

    # --- код ----------------------------------------------------------------
    def code(self, value: str) -> str:
        value = _defuse_code(value)
        # Если внутри есть обратная кавычка — забор длиннее самой длинной серии
        # кавычек и пробелы-прокладки (по CommonMark они срезаются при показе).
        if "`" in value:
            fence = _fence_for(value, min_len=2)
            return f"{fence} {value} {fence}"
        return f"`{value}`"

    def pre(self, value: str) -> str:
        return self.pre_language(value, "")

    def pre_language(self, value: str, language: str) -> str:
        # Забор не короче ``` и длиннее любой серии ` внутри кода.
        value = value.replace("<%", "<" + _ZWSP + "%")
        fence = _fence_for(value)
        body = value[:-1] if value.endswith("\n") else value
        return f"{fence}{_safe_language(language)}\n{body}\n{fence}"

    # --- ссылки ---------------------------------------------------------------
    def link(self, value: str, link: str) -> str:
        # Текст ссылки уже экранирован (в т. ч. «]»). В адресе пробелы и скобки
        # кодируем — иначе Markdown-ссылка оборвётся.
        safe_url = url_quote(link, safe=":/?#[]@!$&'*+,;=%~-._")
        safe_url = safe_url.replace("(", "%28").replace(")", "%29")
        return f"[{value}]({safe_url})"

    def custom_emoji(self, value: str, custom_emoji_id: str) -> str:
        # Кастомный эмодзи в Obsidian не показать — оставляем обычный эмодзи-заменитель.
        return value

    def date_time(
        self,
        value: str,
        unix_time: int | datetime,
        date_time_format: str | None = None,
    ) -> str:
        # Дата/время — просто текст, как его видит пользователь.
        return value

    # --- цитаты ---------------------------------------------------------------
    def blockquote(self, value: str) -> str:
        lines = value.split("\n")
        # Хвостовой перевод строки не должен давать пустую строку «> ».
        if len(lines) > 1 and lines[-1] == "":
            lines.pop()
        return "\n".join(f"> {line}" if line else ">" for line in lines)

    def expandable_blockquote(self, value: str) -> str:
        # Сворачиваемых цитат в чистом Markdown нет — обычная цитата.
        return self.blockquote(value)

    # --- обычный текст --------------------------------------------------------
    def quote(self, value: str) -> str:
        """Экранирование обычного текста (считаем, что он в начале строки)."""
        return _escape_text(value, line_start=True)

    # --- обход сущностей ------------------------------------------------------
    def unparse(self, text: str, entities: list[MessageEntity] | None = None) -> str:
        """Собрать Markdown из текста и сущностей."""
        # Сортировка: по смещению, а при равном — сначала более длинная (внешняя).
        ordered = sorted(entities or [], key=lambda e: (e.offset, -e.length))
        raw = add_surrogates(text)
        return self._render(raw, ordered, 0, len(raw), line_start=True)

    def _render(
        self,
        text: bytes,
        entities: list[MessageEntity],
        start: int,
        end: int,
        line_start: bool,
    ) -> str:
        """Рекурсивно отрисовать байтовый (UTF-16-LE) диапазон ``[start, end)``.

        ``entities`` — сущности, начинающиеся внутри диапазона, по порядку.
        Вложенные сущности (стоящие внутри текущей) отрисовываются рекурсивно,
        как в ``TextDecoration._unparse_entities`` aiogram. ``line_start`` —
        находится ли ``start`` в начале строки итогового текста.
        """
        parts: list[str] = []
        # После блока следующий текст должен начаться с новой строки.
        need_newline = False

        def at_line_start() -> bool:
            # Где мы сейчас: если уже что-то вывели — смотрим на последний символ.
            for part in reversed(parts):
                if part:
                    return part.endswith("\n")
            return line_start

        def emit(piece: str) -> None:
            nonlocal need_newline
            if need_newline and piece and not piece.startswith("\n"):
                parts.append("\n")
            if piece:
                need_newline = False
            parts.append(piece)

        pos = start
        for index, entity in enumerate(entities):
            ent_start = entity.offset * 2
            if ent_start < pos:
                # Уже обработана как вложенная в предыдущую.
                continue
            ent_end = min(ent_start + entity.length * 2, end)
            if ent_start > pos:
                emit(_escape_text(remove_surrogates(text[pos:ent_start]), at_line_start()))

            is_block = entity.type in _BLOCK_TYPES
            if is_block and not at_line_start():
                # Блок обязан начинаться с новой строки.
                emit("\n")

            if entity.type in _RAW_TYPES:
                inner = remove_surrogates(text[ent_start:ent_end])
            else:
                nested = [e for e in entities[index + 1 :] if e.offset * 2 < ent_end]
                inner = self._render(
                    text, nested, ent_start, ent_end, line_start=is_block or at_line_start()
                )
            emit(self.apply_entity(entity, inner))
            if is_block:
                need_newline = True
            pos = ent_end

        if pos < end:
            emit(_escape_text(remove_surrogates(text[pos:end]), at_line_start()))
        return "".join(parts)


_decoration = ObsidianMarkdownDecoration()


def entities_to_markdown(text: str | None, entities: list[MessageEntity] | None) -> str:
    """Текст сообщения + сущности Telegram → Markdown для заметки Obsidian.

    ``text`` None или пусто → пустая строка; ``entities`` None → только
    экранирование обычного текста.
    """
    if not text:
        return ""
    return _decoration.unparse(text, entities)



def escape_plain(value: str) -> str:
    """Экранировать недоверенный текст вне entities (название места, имя контакта, опрос…)."""
    return _escape_text(value, line_start=False)
