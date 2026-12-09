"""Текст с фото для учёта еды: скриншоты заказа (Ozon и т. п.) и этикетки (решение владельца 03.11.2026).

Распознавание текста — Tesseract (OCR, языки rus+eng), запускается как отдельная программа без
оболочки: картинка подаётся на вход, текст читается с выхода. На скриншотах телефона он читает
почти без ошибок и быстро (на снимках владельца — меньше секунды), видеокарта не нужна.
Модель с «зрением» для текста не используется: она путает цифры чаще, чем OCR.

Что здесь:
- ocr_image() — картинка → текст;
- extract_store_items() — текст скриншота заказа → товары с весом упаковки;
- looks_like_label() / parse_label() — текст этикетки → КБЖУ на 100 г.
Функции разбора — чистые (без сети и файлов), поэтому легко тестируются.
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import struct
from dataclasses import dataclass, field

from redhead.food.parse import MAX_ITEMS, MAX_NAME, ParsedItem, _PACK_RE, _UNITS, _to_number
from redhead.food.textnorm import norm


class OCRUnavailable(Exception):
    """Tesseract не установлен, упал или не уложился во время."""


OCR_LANGS = "rus+eng"
# --psm 4: «текст одной колонкой строк разной ширины» — так устроены карточки товаров и этикетки
OCR_PSM = "4"
OCR_TIMEOUT_SEC = 30
MAX_OCR_TEXT = 200_000   # символов; с одной картинки больше не бывает
# Больше стольких пикселей не распознаём: картинка-«бомба» (30000×30000 в паре сотен КБ PNG)
# при распаковке заняла бы гигабайты. Фото из Telegram — до 2560 px по стороне, скриншот — ~1200×2600
MAX_PIXELS = 25_000_000
# Предел памяти для tesseract (Linux): даже если что-то пропустили — упадёт он, а не весь сервер
OCR_MEMORY_LIMIT = 2 * 1024 ** 3


def image_size(data: bytes) -> tuple[int, int] | None:
    """Ширина и высота из заголовка JPEG или PNG (без распаковки картинки). None — другой формат
    или заголовок испорчен: такую картинку не распознаём."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24 and data[12:16] == b"IHDR":
        w, h = struct.unpack(">II", data[16:24])
        return w, h
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                return None
            marker = data[i + 1]
            seg_len = struct.unpack(">H", data[i + 2:i + 4])[0]
            # SOF0–SOF15, кроме DHT (C4), JPG (C8), DAC (CC): в них высота и ширина
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return w, h
            i += 2 + seg_len
    return None


def check_image(data: bytes) -> None:
    """Пропустить в распознавание только JPEG/PNG разумного размера. Иначе — OCRUnavailable."""
    size = image_size(data)
    if size is None:
        raise OCRUnavailable("формат картинки не JPEG/PNG")
    w, h = size
    if not 0 < w * h <= MAX_PIXELS:
        raise OCRUnavailable(f"картинка слишком большая: {w}×{h}")


def _limit_memory() -> None:  # pragma: no cover — выполняется в дочернем процессе
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (OCR_MEMORY_LIMIT, OCR_MEMORY_LIMIT))


async def ocr_image(data: bytes, timeout: float = OCR_TIMEOUT_SEC) -> str:
    """Распознать текст на картинке (JPEG/PNG). Без оболочки: аргументы — фиксированные строки,
    картинка идёт на стандартный вход, поэтому недоверенные данные не попадают в командную строку."""
    check_image(data)
    exe = shutil.which("tesseract")
    if exe is None:
        raise OCRUnavailable("tesseract не установлен")
    # Один поток (OMP_THREAD_LIMIT) — распознавание не займёт все ядра сервера
    env = {"PATH": os.environ.get("PATH", ""), "OMP_THREAD_LIMIT": "1"}
    proc = await asyncio.create_subprocess_exec(
        exe, "stdin", "stdout", "-l", OCR_LANGS, "--psm", OCR_PSM,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        env=env, preexec_fn=_limit_memory if os.name == "posix" else None)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(data), timeout)
    except asyncio.TimeoutError as exc:
        raise OCRUnavailable("распознавание не уложилось во время") from exc
    finally:
        # И при таймауте, и при остановке бота (отмена задачи) — не оставляем tesseract сиротой
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if proc.returncode != 0:
        raise OCRUnavailable(f"tesseract завершился с кодом {proc.returncode}")
    return out[: MAX_OCR_TEXT * 4].decode("utf-8", errors="replace")[:MAX_OCR_TEXT]


# ------------------------------------------------------------------ скриншоты заказа

# Служебные строки карточек магазина: заканчивают текущий товар и сами товаром не бывают
_NOISE_RE = re.compile(
    r"нет\s+в\s+наличии|покупали\s+раньше|похожие|найти\s+в\s+купленных|в\s+корзин|купить|оцени|"
    r"доставлен|получен|отзыв|избранн|в\s+наличии", re.IGNORECASE)
# Цена: «220 ₽», «220Р» (так OCR читает «₽»), «199 руб»
_PRICE_RE = re.compile(r"\d[\d\s]*(?:[.,]\d{1,2})?\s*(?:₽|руб\.?|Р(?![а-яё]))", re.IGNORECASE)
# Строка — только вес варианта товара («150 г» серым под названием)
_PACK_ONLY_RE = re.compile(rf"^\s*{_PACK_RE.pattern}\s*$", re.IGNORECASE)
# В строке есть хотя бы одно слово из трёх букв — иначе это мусор от иконок («2)», «© ©»)
_WORD_RE = re.compile(r"[а-яёa-z]{3}", re.IGNORECASE)
# Если товар не закрылся весом за столько строк — это не товар, начинаем заново
_MAX_TITLE_LINES = 4


def _fix_ocr(line: str) -> str:
    """Частые ошибки распознавания: «150r» / «150 r» — это «150 г»."""
    return re.sub(r"(\d)\s*r(?![a-zа-яё])", r"\1 г", line, flags=re.IGNORECASE)


def _strip_leading_junk(line: str) -> str:
    """Убрать в начале названия обрывки картинки товара («в Напиток», «‘ г Беляши»):
    слова, в которых меньше двух букв."""
    words = line.split()
    while words and len(re.findall(r"[а-яёa-z]", words[0], re.IGNORECASE)) < 2:
        words.pop(0)
    return " ".join(words)


def extract_store_items(text: str) -> list[ParsedItem]:
    """Товары со скриншота заказа: название (без бренда) и вес упаковки.

    Название товара в карточке переносится на несколько строк и заканчивается весом и брендом
    («Горячие чебуреки с мясом 2 шт,» / «160 г, Hot&fresh»), поэтому строки копятся, пока не
    встретится вес. Служебные строки («Нет в наличии», «покупали раньше», «Похожие», цены)
    обрывают незаконченный товар. Повторы (один товар на двух скриншотах) убираются.
    Кассовый чек (Пятёрочка и др.) устроен иначе — его разбирает extract_receipt_items().
    """
    if looks_like_receipt(text):
        return extract_receipt_items(text)
    out: list[ParsedItem] = []
    seen: set[str] = set()
    acc: list[str] = []
    for raw in text.splitlines():
        line = _fix_ocr(raw).strip()
        if not line:
            continue  # пустая строка бывает и посреди названия — товар не обрываем
        if _NOISE_RE.search(line) or _PRICE_RE.search(line):
            acc = []
            continue
        if not acc:
            line = _strip_leading_junk(line)
            if _PACK_ONLY_RE.match(line) or not _WORD_RE.search(line):
                continue
        acc.append(line)
        joined = " ".join(acc)
        m = _PACK_RE.search(joined)
        if m is None:
            if len(acc) >= _MAX_TITLE_LINES:
                acc = []
            continue
        acc = []
        name = " ".join(joined[: m.start()].split()).strip(" .,-:;")[:MAX_NAME]
        unit, factor = _UNITS[m.group(2).casefold()]
        amount = _to_number(m.group(1)) * factor
        key = norm(name)
        if not name or not key or key in seen:
            continue
        seen.add(key)
        out.append(ParsedItem(name, amount, unit))
        if len(out) >= MAX_ITEMS:
            break
    return out


# ------------------------------------------------------------------ кассовые чеки

# Признак кассового чека: служебные строки, которых в карточках магазина нет
_RECEIPT_HINT_RE = re.compile(r"кассов\w*\s+чек|способ\s+расч[её]т|предмет\s+расч[её]т", re.IGNORECASE)
# Начало товара: номер позиции «1.», «12)» (OCR иногда читает точку как запятую)
# После номера — не цифра: строка «135.99 * 1 шт.» (цена) началом товара не считается
_RECEIPT_ITEM_RE = re.compile(r"^\s*\d{1,3}\s*[.,)]\s*([^\d\s].*)$")
# Номер позиции один на строке («1.»), название — со следующей строки: так приходит чек,
# скопированный из приложения магазина в Telegram (чек Пятёрочки 08.11.2026)
# Перед номером может стоять подпись Telegram при копировании сообщений: «[08.11.2026 16:22] Имя: 1.»
_RECEIPT_NUM_ONLY_RE = re.compile(r"^\s*(?:\[[\d.,: ]+\][^\n:]{0,64}:\s*)?\d{1,3}\s*[.,)]\s*$")
# Позиция-услуга («Доставка, сборка и упаковка», предмет расчета «Услуга») — это не еда
_RECEIPT_SERVICE_RE = re.compile(r"^\s*(?:предмет\s+расч[её]т\w*\s*:?\s*)?услуга\b", re.IGNORECASE)
# Строки-реквизиты под названием: «Цена * Кол», «НДС 10%» (OCR: «HOC 10%»), «Способ расчета»…
# Встретилась — название товара закончилось. «%» — реквизит, только если строка вида «НДС 10%»
# (короткое слово и процент): в названии процент бывает свой — «Био Злаки 3% БЗМЖ 130г»
_RECEIPT_FIELD_RE = re.compile(r"\*|^\s*\S{2,4}\s*\d{1,2}\s*%|цена|ндс|способ\s+расч|предмет\s+расч|"
                               r"признак\s+агент|поставщик", re.IGNORECASE)
# Начало чека: всё выше (почта, адрес магазина, ИНН продавца) — не товары
_RECEIPT_START_RE = re.compile(r"кассов\w*\s+чек", re.IGNORECASE)
# Реквизиты первого товара: шапка чека всегда выше них
_RECEIPT_FIRST_FIELD_RE = re.compile(r"цена\s*\*|способ\s+расч|предмет\s+расч", re.IGNORECASE)
# Чек, скопированный из письма, приходит текстом без переводов строк: «…Приход1.Био Злаки 130гЦена *
# Кол48.71 * 1 шт.= 48.71НДС 10%4.43Способ расчета…». Перед этими реквизитами ставим перевод строки,
# чтобы дальше разбирать так же, как чек с фото
_RECEIPT_BREAK_RE = re.compile(
    r"(?=кассов\w*\s+чек|приход|цена\s*\*|ндс\s*\d|способ\s+расч|предмет\s+расч|признак\s+агент|"
    r"телефон\s+поставщ|наименование\s+поставщ|инн\s+поставщ|итог|всего\s*[=:\d])", re.IGNORECASE)
# После «Приход» сразу идёт номер первого товара («Приход1.Био»)
_RECEIPT_AFTER_HEAD_RE = re.compile(r"(приход)\s*(?=\d{1,3}\s*[.,)]\s*[^\d\s])", re.IGNORECASE)
# ИНН поставщика (10 цифр у организации, 12 у ИП) слипается с номером следующего товара:
# «ИНН поставщика78257060862.Йогурт» — это ИНН 7825706086 и товар № 2
_SUPPLIER_INN_RE = re.compile(r"(инн\s+поставщика\s*)(\d{11,15})(?=[.,)]\s*[^\d\s])", re.IGNORECASE)
# Конец списка товаров: дальше итоги и оплата
_RECEIPT_END_RE = re.compile(r"^\s*(?:итог|всего|наличн|безналичн)", re.IGNORECASE)
# Количество в строке «Цена * Кол»: «135.99 * 1 шт. = 135.99» или весовой товар «* 0.856 кг»
_RECEIPT_QTY_RE = re.compile(r"\*\s*(\d+(?:[.,]\d+)?)\s*(кг)?", re.IGNORECASE)
# Отметки кассы перед названием: «[М]» (маркированный товар) и т. п.
_RECEIPT_MARK_RE = re.compile(r"\[[^\]]{0,4}\]")
# OCR путает «5» и «б» перед единицей: «0,9бл» — это «0,95л»
_B_FOR_5_RE = re.compile(r"(\d)[бБ](?=(?:г|гр|кг|мл|л)(?![а-яё\w]))")
# Сокращения кассы склеены точками («СЕЛ.ПОД ШУБОЙ») — после точки между буквами ставим пробел
_DOT_GLUE_RE = re.compile(r"(?<=[а-яёa-z])\.(?=[а-яёa-z])", re.IGNORECASE)
_MAX_RECEIPT_PCS = 20   # больше штук одной позиции в чеке — ошибка распознавания


def looks_like_receipt(text: str) -> bool:
    """Похоже на кассовый чек: есть «кассовый чек», «способ расчета» или «предмет расчета»."""
    return bool(_RECEIPT_HINT_RE.search(text))


def _unglue_receipt(text: str) -> str:
    """Чек одной строкой (текст из письма) → по строке на реквизит, номер товара — с начала строки.

    На чек с фото не влияет: там реквизиты и так стоят с начала строки, лишний перевод строки
    перед ними даёт лишь пустую строку, которую разбор пропускает.
    """
    expected = 2  # номер товара, который ждём после очередного ИНН поставщика (первый идёт после «Приход»)

    def split_inn(m: re.Match[str]) -> str:
        nonlocal expected
        digits = m.group(2)
        # Сначала пробуем номер, который должен идти по порядку; не совпал — считаем ИНН из 10 цифр
        inn_len = next((n for n in (10, 12) if digits[n:] == str(expected)),
                       10 if len(digits) - 10 <= 3 else 12)
        try:
            expected = int(digits[inn_len:]) + 1
        except ValueError:
            pass
        return f"{m.group(1)}{digits[:inn_len]}\n{digits[inn_len:]}"

    text = _SUPPLIER_INN_RE.sub(split_inn, text)
    text = _RECEIPT_AFTER_HEAD_RE.sub("\\1\n", text)
    return _RECEIPT_BREAK_RE.sub("\n", text)


def _receipt_item(lines: list[str]) -> ParsedItem | None:
    """Одна позиция чека: строки от номера до следующего номера → название и количество.

    Название — первая строка и следующие до первого реквизита (длинное переносится на 2–3 строки).
    Вес берётся из названия («…ШУБОЙ 250г») и умножается на число штук; весовой товар без веса
    в названии — по количеству в кг; иначе — штуки.
    None — нет названия (сразу реквизиты) или это услуга (доставка).
    """
    if not lines or _RECEIPT_FIELD_RE.search(lines[0]):
        return None
    if any(_RECEIPT_SERVICE_RE.match(line) for line in lines):
        return None
    name_lines: list[str] = lines[:1]
    for line in lines[1:]:
        if _RECEIPT_FIELD_RE.search(line):
            break
        name_lines.append(line)
    qty_m = next((m for m in map(_RECEIPT_QTY_RE.search, lines) if m), None)
    raw = _B_FOR_5_RE.sub(r"\g<1>5", _fix_ocr(" ".join(name_lines)))
    raw = _RECEIPT_MARK_RE.sub(" ", raw)
    packs = list(_PACK_RE.finditer(raw))
    pack = packs[-1] if packs else None  # вес стоит в конце названия
    name = raw[: pack.start()] if pack else raw
    name = " ".join(_DOT_GLUE_RE.sub(". ", name).split()).strip(" .,-:;")[:MAX_NAME]
    if not _WORD_RE.search(name):
        return None
    qty = _to_number(qty_m.group(1)) if qty_m else None
    if pack is not None:
        unit, factor = _UNITS[pack.group(2).casefold()]
        amount = _to_number(pack.group(1)) * factor
        if qty_m and not qty_m.group(2) and qty is not None and qty == int(qty) and 1 < qty <= _MAX_RECEIPT_PCS:
            amount *= qty  # две упаковки — вдвое больше
        return ParsedItem(name, amount, unit)
    if qty_m and qty_m.group(2):
        return ParsedItem(name, round(qty * 1000), "g")  # весовой товар: 0.856 кг → 856 г
    if qty is not None and qty == int(qty) and 1 <= qty <= _MAX_RECEIPT_PCS:
        return ParsedItem(name, qty, "pcs")
    return ParsedItem(name, None, None)


def extract_receipt_items(text: str) -> list[ParsedItem]:
    """Товары кассового чека (скриншот чека из приложения магазина).

    Чек устроен так: «1. П.КАФЕ Салат СЕЛ.ПОД ШУБОЙ 250г», ниже реквизиты («Цена * Кол
    135.99 * 1 шт.», «НДС», «Способ расчета», «Предмет расчета»), затем следующий номер.
    Шапка («КАССОВЫЙ ЧЕК», «Приход») стоит до первого номера и в товары не попадает,
    итоги и оплата — после «Итог». Повторы (один чек на двух скриншотах) убираются.
    Чек, скопированный из письма одной строкой, сначала разбивается на строки (_unglue_receipt).
    """
    # Шапка «Кассовый чек» ищется только выше реквизитов первого товара: ниже эти слова — уже не
    # шапка (например, вставленный вместе с чеком ответ бота «Похоже на кассовый чек…», 08.11.2026)
    first_field =_RECEIPT_FIRST_FIELD_RE.search(text)
    start = _RECEIPT_START_RE.search(text, 0, first_field.start() if first_field else len(text))
    if start is not None:
        text = text[start.start():]  # шапку письма и адрес магазина не разбираем
    blocks: list[list[str]] = []
    collecting = False
    for raw in _unglue_receipt(text).splitlines():
        line = raw.strip()
        if not line:
            continue
        if _RECEIPT_END_RE.match(line):
            collecting = False
            continue
        if _RECEIPT_NUM_ONLY_RE.match(line):
            blocks.append([])  # название будет на следующей строке
            collecting = True
            continue
        m = _RECEIPT_ITEM_RE.match(line)
        if m:
            blocks.append([m.group(1)])
            collecting = True
        elif collecting:
            blocks[-1].append(line)
    out: list[ParsedItem] = []
    seen: set[str] = set()
    for block in blocks:
        item = _receipt_item(block)
        if item is None or not norm(item.name) or norm(item.name) in seen:
            continue
        seen.add(norm(item.name))
        out.append(item)
        if len(out) >= MAX_ITEMS:
            break
    return out


# ------------------------------------------------------------------ этикетки

@dataclass(frozen=True)
class LabelValues:
    """КБЖУ на 100 г с этикетки. suspicious — калории сильно расходятся с 4·Б + 9·Ж + 4·У
    (скорее всего, OCR ошибся в цифре): владельцу показываем с предупреждением."""
    kcal: float
    p: float
    f: float
    c: float
    suspicious: bool = field(default=False, compare=False)


_N = r"(\d+(?:[.,]\d+)?)"
# После названия — до 25 знаков без цифр («, г», « — », «: »), затем число
_P_RE = re.compile(rf"белк\w*[^\d\n]{{0,25}}?{_N}", re.IGNORECASE)
_F_RE = re.compile(rf"жир\w*[^\d\n]{{0,25}}?{_N}", re.IGNORECASE)
_C_RE = re.compile(rf"углевод\w*[^\d\n]{{0,25}}?{_N}", re.IGNORECASE)
# Калории — число прямо перед «ккал» (а не перед «кДж»: 1050 кДж ≈ 251 ккал)
_KCAL_RE = re.compile(rf"{_N}\s*к\s*кал", re.IGNORECASE)
_LABEL_HINT_RE = re.compile(r"ккал|кдж|пищев\w*\s+ценн|энергетическ|на\s+100\s*г", re.IGNORECASE)


def looks_like_label(text: str) -> bool:
    """Похоже на этикетку: есть хотя бы два из «белки/жиры/углеводы» и слово про ценность или ккал."""
    keys = sum(bool(r.search(text)) for r in (_P_RE, _F_RE, _C_RE))
    return keys >= 2 and bool(_LABEL_HINT_RE.search(text))


def _num(m: re.Match[str] | None) -> float | None:
    return float(m.group(1).replace(",", ".")) if m else None


def parse_label(text: str) -> LabelValues | None:
    """КБЖУ на 100 г с этикетки. None — не нашли всех трёх (белки, жиры, углеводы) или цифры
    невозможные (ошибка распознавания). Ккал нет — считаем по формуле 4·Б + 9·Ж + 4·У."""
    p, f, c = _num(_P_RE.search(text)), _num(_F_RE.search(text)), _num(_C_RE.search(text))
    if p is None or f is None or c is None:
        return None
    if not all(0 <= x <= 100 for x in (p, f, c)) or p + f + c > 105:
        return None
    calc = 4 * p + 9 * f + 4 * c
    kcal = _num(_KCAL_RE.search(text))
    if kcal is None:
        return LabelValues(round(calc), p, f, c)
    if not 0 <= kcal <= 950:
        return None
    suspicious = abs(calc - kcal) > max(40, 0.3 * kcal)
    return LabelValues(kcal, p, f, c, suspicious)
