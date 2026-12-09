"""Имена файлов заметок и вложений.

Формат имён совместим со старым плагином Obsidian Telegram Sync, чтобы новые
заметки лежали рядом со старыми в едином стиле:

* заметка — ``{{content:30}} - {{messageTime:HH_mm DD.MM.YYYY}}.md``
  (у плагина ``HH:mm``, но двоеточие запрещено в Windows и заменялось на ``_``);
* вложение — ``{{file:name}} - {{messageTime:YYYYMMDDHHmmssSSS}}.{{file:extension}}``.

Все части имени проходят через :func:`sanitize_component`, чтобы файл можно было
создать и на Windows, и на Linux, и чтобы вики-ссылка Obsidian ``![[...]]`` на
него не ломалась.
"""
from __future__ import annotations

import re
from datetime import datetime

# Заголовок заметки по типу сообщения — используется, когда у сообщения нет
# ни текста, ни подписи (или после очистки от них ничего не осталось).
KIND_TITLES: dict[str, str] = {
    "text": "Сообщение",
    "photo": "Фото",
    "video": "Видео",
    "voice": "Голосовое",
    "audio": "Аудио",
    "document": "Документ",
    "sticker": "Стикер",
    "animation": "GIF",
    "video_note": "Видеосообщение",
    "location": "Геолокация",
    "venue": "Место",
    "contact": "Контакт",
    "album": "Альбом",
    "other": "Сообщение",
}

# Подпапка для вложений внутри папки вложений — по типу файла.
# Неизвестные типы складываются в "documents" (см. subfolder_for).
SUBFOLDERS: dict[str, str] = {
    "photo": "photos",
    "video": "videos",
    "voice": "voices",
    "audio": "audios",
    "document": "documents",
    "video_note": "video_notes",
    "sticker": "stickers",
    "animation": "animations",
}

# Максимальная длина заголовка заметки — как {{content:30}} у плагина.
NOTE_TITLE_LEN = 30
# Максимальная длина имени вложения (без даты и расширения).
ATTACHMENT_BASE_LEN = 80
# Максимальная длина расширения вложения.
EXT_MAX_LEN = 10

# Символы, которые заменяются на "_":
# * \ / : * ? " < > |  — запрещены в именах файлов Windows (а "/" — и в Linux);
# * [ ] # ^            — ломают вики-ссылки Obsidian ![[имя#заголовок^блок]];
# * управляющие символы (коды 0–31 и 127) — невидимы и запрещены в Windows.
# Переводы строк и табы сюда не входят: их заранее превращаем в пробелы.
_FORBIDDEN_RE = re.compile(r'[\\/:*?"<>|\[\]#^\x00-\x1f\x7f]')
# Любые пробельные символы (включая \n, \r, \t) подряд — схлопываются в один пробел.
# Исключение — управляющие разделители \x1c–\x1f: Python считает их пробельными,
# но для нас это управляющие символы, и они должны стать "_".
_WHITESPACE_RE = re.compile(r"[^\S\x1c-\x1f]+")
# Зарезервированные имена устройств Windows. Windows не даёт создать файл с таким
# именем даже с «расширением» (con.txt), поэтому проверяется часть до первой точки.
_WINDOWS_RESERVED = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)
# Допустимые символы расширения: только латиница и цифры.
_EXT_BAD_RE = re.compile(r"[^A-Za-z0-9]")


def sanitize_component(text: str, max_len: int, fallback: str) -> str:
    """Сделать из произвольной строки безопасную часть имени файла (без расширения).

    Порядок шагов важен: сначала нормализуем пробелы, затем убираем запрещённые
    символы, затем обрезаем длину и ещё раз чистим хвост (после обрезки в конце
    могли оказаться точка или пробел). Если в итоге ничего не осталось — ``fallback``.
    Кириллица, эмодзи и прочий Unicode сохраняются как есть.
    """
    # 1. Переводы строк, табы и серии пробелов → один пробел, края обрезаем.
    value = _WHITESPACE_RE.sub(" ", text).strip()
    # 2. Запрещённые для ФС и Obsidian символы, а также управляющие → "_".
    value = _FORBIDDEN_RE.sub("_", value)
    # 3. Точки и пробелы в конце имени Windows молча отбрасывает — убираем сами,
    #    иначе имя на диске не совпадёт с именем в ссылке. Имя из одних точек
    #    («.», «..») при этом становится пустым и уйдёт в fallback.
    value = value.rstrip(". ")
    # 4. Ведущая точка делает файл скрытым в Linux — заменяем её на "_".
    if value.startswith("."):
        value = "_" + value[1:]
    # 5. Зарезервированные имена Windows (CON, con.txt, COM1 …) → префикс "_".
    if value.split(".", 1)[0].upper() in _WINDOWS_RESERVED:
        value = "_" + value
    # 6. Обрезка по длине (по code points Python; модификатор эмодзи может
    #    отрезаться — это допустимо) и повторная чистка хвоста.
    value = value[:max_len].rstrip(". ")
    return value or fallback


def note_title(text: str | None, kind: str) -> str:
    """Заголовок заметки — аналог ``{{content:30}}`` плагина.

    Берём первые 30 символов текста (или подписи) после замены переводов строк
    пробелами и очищаем их. Если текста нет или после очистки ничего не осталось —
    заголовок по типу сообщения из :data:`KIND_TITLES`.
    """
    fallback = KIND_TITLES.get(kind, "Сообщение")
    if not text:
        return fallback
    # Переводы строк → пробелы ДО обрезки, чтобы «\r\n» не съедал два символа лимита.
    flat = text.replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    return sanitize_component(flat[:NOTE_TITLE_LEN], NOTE_TITLE_LEN, fallback)


def note_file_name(title: str, received_local: datetime) -> str:
    """Имя файла заметки: «Заголовок - ДД.ММ.ГГ.md» (решение владельца 01.11.2026, SPEC 7.1).

    Дата — локальная дата получения сообщения (пояс владельца), без времени. Если за день
    пришло несколько заметок с одинаковым началом, добавляется « (2)», « (3)» … (with_counter).
    """
    return f"{title} - {received_local:%d.%m.%y}.md"


def with_counter(file_name: str, n: int) -> str:
    """Добавить счётчик « (n)» перед расширением, чтобы избежать коллизии имён.

    ``n == 1`` (и меньше) — первый вариант, имя возвращается без изменений.
    Расширением считается часть после последней точки; если точки нет (или она
    первая — скрытый файл), суффикс ставится в конец.
    """
    if n <= 1:
        return file_name
    dot = file_name.rfind(".")
    if dot <= 0:
        return f"{file_name} ({n})"
    return f"{file_name[:dot]} ({n}){file_name[dot:]}"


def _clean_ext(ext: str) -> str:
    """Очистить расширение: только [A-Za-z0-9], нижний регистр, не длиннее 10.

    Так в расширение не просочатся «../», точки и прочее. Пусто → «bin».
    """
    value = _EXT_BAD_RE.sub("", ext).lower()[:EXT_MAX_LEN]
    return value or "bin"


def attachment_file_name(base: str, ext: str, received_local: datetime) -> str:
    """Имя файла вложения: «имя - ГГГГММДДЧЧММССмсс.ext» (как у плагина).

    Миллисекунды берутся из микросекунд времени получения. Имя очищается через
    :func:`sanitize_component` (до 80 символов, пусто → «file»), расширение —
    через :func:`_clean_ext`.
    """
    safe_base = sanitize_component(base, ATTACHMENT_BASE_LEN, "file")
    stamp = f"{received_local:%Y%m%d%H%M%S}{received_local.microsecond // 1000:03d}"
    return f"{safe_base} - {stamp}.{_clean_ext(ext)}"


def subfolder_for(kind: str) -> str:
    """Подпапка вложений по типу сообщения; неизвестный тип → «documents»."""
    return SUBFOLDERS.get(kind, "documents")
