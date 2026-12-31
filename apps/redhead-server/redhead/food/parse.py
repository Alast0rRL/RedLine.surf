"""Разбор текста о еде без модели: «хочу 2 яйца и гречку 150 г» → позиции.

Это быстрый путь и запасной вариант, если модель недоступна или ответила мусором
(SPEC 5.3: «запасной разбор по ключевым словам, как _parse_fallback в v1»).
Разбор нарочно простой: делим текст на части по запятым, «и», «+», переводам строк,
часть без разделителей режем ещё и по числам («2 яйца 4 сосиски» — две позиции),
в каждой части ищем число с единицей измерения, остальное — название продукта.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

# Слова в начале сообщения, по которым бот понимает, что текст о еде или воде
# (решение владельца 01.11.2026, вопрос 1 плана этапа 2). «хочу/буду» — до еды,
# «съел/поел/выпил» — после еды (SPEC 7.3 п. 7).
BEFORE_WORDS = ("хочу", "буду", "съем")
AFTER_WORDS = ("съел", "съела", "поел", "поела", "скушал", "скушала", "выпил", "выпила")
TRIGGER_RE = re.compile(r"^\s*(" + "|".join(BEFORE_WORDS + AFTER_WORDS) + r")(?![а-яё])", re.IGNORECASE)
# «выпил 300», «выпила 0,5 л», «выпил 250 мл воды», «выпил воды 300», «вода 300» — это вода, а не еда.
# Формы «вода/воды N» поддержаны для Redline (SPEC 0.36), где нет кнопки «💧 Вода».
WATER_RE = re.compile(
    r"^\s*(?:выпила?|вода|воды)\s+(?:воды\s+)?(\d+(?:[.,]\d+)?)\s*(мл|л|литр[а-я]*)?\.?(?:\s+воды)?\s*$",
    re.IGNORECASE)
# Просто объём с единицей: «250мл», «250 мл», «0,5 л», «300 мл воды» — тоже вода (владелец написал «250мл»
# в Redline 09.12.2026, а Мари не поняла). Единица обязательна: «250» без неё может быть граммами еды.
WATER_BARE_RE = re.compile(r"^\s*(\d+(?:[.,]\d+)?)\s*(мл|л|литр[а-я]*)\.?(?:\s+воды)?\s*$", re.IGNORECASE)

# Числа словами — только самые частые
_WORD_NUMBERS = {
    "один": 1, "одна": 1, "одно": 1, "одну": 1, "два": 2, "две": 2, "три": 3, "четыре": 4,
    "пять": 5, "шесть": 6, "пол": 0.5, "половину": 0.5, "половина": 0.5, "полтора": 1.5, "полторы": 1.5,
}
_UNITS = {
    "г": ("g", 1), "гр": ("g", 1), "грамм": ("g", 1), "грамма": ("g", 1), "граммов": ("g", 1),
    "кг": ("g", 1000), "мл": ("ml", 1), "л": ("ml", 1000), "литр": ("ml", 1000), "литра": ("ml", 1000),
    "шт": ("pcs", 1), "штук": ("pcs", 1), "штуки": ("pcs", 1), "штука": ("pcs", 1), "штуку": ("pcs", 1),
    # Куски и ломтики — тоже штуки: вес берётся из базы (вес штуки), если он там есть
    "кусок": ("pcs", 1), "куска": ("pcs", 1), "кусков": ("pcs", 1), "кусочек": ("pcs", 1),
    "кусочка": ("pcs", 1), "кусочков": ("pcs", 1), "ломтик": ("pcs", 1), "ломтика": ("pcs", 1),
    "ломтиков": ("pcs", 1),
    # «шаурма 700 ккал» — калории с упаковки: владелец знает их точнее любой оценки
    "ккал": ("kcal", 1), "калорий": ("kcal", 1), "калории": ("kcal", 1),
}
_NUM = r"\d+(?:[.,]\d+)?"
_UNIT = "|".join(sorted((re.escape(u) for u in _UNITS), key=len, reverse=True))
# Число и необязательная единица, единица — целым словом (чтобы «г» не съело начало «гречки»).
# Число со знаком «%» (жирность «1,3 %») — не количество.
_QTY_RE = re.compile(
    # (?<!\d[.,]) и (?![.,]\d) — не брать кусок числа: «2,5 %» не должно стать «2» и «5 %»
    rf"(?<![а-яё\w])(?<!\d[.,])({_NUM}|{'|'.join(_WORD_NUMBERS)})(?![.,]\d)\s*({_UNIT})?(?![а-яё\w])(?!\s*%)",
    re.IGNORECASE)

# --- Списки из магазина (заказ Ozon fresh и т. п.) ---
# Пример владельца: «Оладушки домашние 260 г, Мираторг», затем строки «1» (сколько упаковок)
# и «369 ₽» (цена). Цена и бренд — не еда; одна строка с весом — один продукт.
_PRICE_RE = re.compile(r"(?<![\w,.])\d[\d\s]*(?:[.,]\d{1,2})?\s*(?:₽|руб\.?|р\.)(?!\w)", re.IGNORECASE)
_PRICE_LINE_RE = re.compile(rf"^\s*{_PRICE_RE.pattern}\s*$", re.IGNORECASE)
# Строка-количество упаковок: «1», «2 шт», «x2», «× 3»
_COUNT_LINE_RE = re.compile(r"^\s*(?:[x×х]\s*)?(\d{1,2})\s*(?:шт\.?)?\s*$", re.IGNORECASE)
# Вес или объём упаковки: число + г/кг/мл/л
_PACK_RE = re.compile(rf"(?<![а-яё\w])({_NUM})\s*(г|гр|кг|мл|л)(?![а-яё\w])", re.IGNORECASE)
# После веса — «, Бренд» без цифр: признак строки из магазина
_BRAND_TAIL_RE = re.compile(r"^\s*,\s*[^\d,]+$")
# Запятая делит позиции, но не внутри числа: «0,2 кг» — одно число.
# Точка тоже делит: «Гречка. Отбивная» — но не внутри чисел («0.5 л») и не сокращение
# в конце строки («200 г.»): делим только когда после точки пробел и затем буква.
_SPLIT_RE = re.compile(
    r"\s*(?:(?<!\d),|,(?!\d)|;|\n|\+|\s+и\s+|\s+а\s+ещё\s+|\s+а\s+еще\s+|(?<=\S)\.(?=\s+[A-Za-zА-Яа-яЁё]))\s*",
    re.IGNORECASE)


@dataclass(frozen=True)
class ParsedItem:
    name: str
    amount: float | None   # число из текста (в единицах unit, кг и литры уже переведены в г/мл)
    unit: str | None       # g | ml | pcs | kcal (калории названы сразу) | None (не указано)


def strip_trigger(text: str) -> tuple[str, str | None]:
    """Убрать слово-сигнал в начале. Возвращает (текст, слово или None)."""
    m = TRIGGER_RE.match(text)
    if not m:
        return text.strip(), None
    return text[m.end():].strip(" :—-,"), m.group(1).casefold()


def is_after_meal(word: str | None) -> bool:
    return word in AFTER_WORDS


def parse_water(text: str) -> int | None:
    """«выпил 300» → 300 мл; «выпила 0,5 л» → 500. Не вода → None."""
    m = WATER_RE.match(text) or WATER_BARE_RE.match(text)
    if not m:
        return None
    value = float(m.group(1).replace(",", "."))
    unit = (m.group(2) or "мл").casefold()
    ml = value * 1000 if unit.startswith("л") else value
    return int(ml) if 0 < ml <= 5000 else None


def _to_number(token: str) -> float:
    low = token.casefold()
    if low in _WORD_NUMBERS:
        return float(_WORD_NUMBERS[low])
    return float(low.replace(",", "."))


# Пределы на недоверенный ввод (SPEC 11): столько хватает любой реальной порции, а длинное
# сообщение не превратится в сотни запросов к модели и карточку длиннее лимита Telegram
MAX_TEXT = 2000       # символов текста о еде (список заказа из магазина бывает длинным)
MAX_ITEMS = 30        # позиций в порции
MAX_NAME = 100        # символов в названии продукта
MAX_AMOUNT = 10000    # больше 10 кг / 10 л / 10 000 штук — опечатка; количество отбрасываем


def _split_by_numbers(chunk: str) -> list[str]:
    """Разрезать кусок без разделителей на позиции по числам.

    «2 жареных яйца 4 сосиски» — число стоит перед названием: позиция идёт до следующего числа.
    «курица 200 г рис 150 г» — число после названия: позиция заканчивается на числе.
    Порядок определяется заново для остатка, поэтому «гречка 150 г 2 яйца» тоже делится верно.
    """
    parts: list[str] = []
    rest = chunk
    while rest.strip():
        m = _QTY_RE.search(rest)
        if m is None:
            parts.append(rest)
            break
        if re.search(r"[а-яёa-z]", rest[: m.start()], re.IGNORECASE):
            # Название, потом число: позиция заканчивается на числе с единицей
            parts.append(rest[: m.end()])
            rest = rest[m.end():]
            continue
        # Число, потом название: позиция — до следующего числа, перед которым уже есть название
        end = len(rest)
        for nxt in _QTY_RE.finditer(rest, m.end()):
            if re.search(r"[а-яёa-z]", rest[m.end(): nxt.start()], re.IGNORECASE):
                end = nxt.start()
                break
        parts.append(rest[:end])
        rest = rest[end:]
    return parts


def _last_pack(line: str) -> re.Match[str] | None:
    """Последний вес/объём в строке (у «…, хлеб, 495 г, Домашний очаг» — 495 г)."""
    found = None
    for found in _PACK_RE.finditer(line):
        pass
    return found


def _is_store_list(lines: list[str]) -> bool:
    """Похоже на список из магазина: есть строка-цена или хотя бы две строки «… 260 г, Бренд»."""
    if len(lines) < 2:
        return False
    if any(_PRICE_LINE_RE.match(ln) for ln in lines):
        return True
    tails = 0
    for ln in lines:
        m = _last_pack(ln)
        if m and _BRAND_TAIL_RE.match(ln[m.end():]):
            tails += 1
    return tails >= 2


def _parse_store_list(lines: list[str]) -> list[ParsedItem]:
    """Строка с весом — один продукт (название до веса, бренд после — отбрасываем);
    строка-цена пропускается; строка-число — сколько упаковок предыдущего продукта."""
    out: list[ParsedItem] = []
    for raw in lines:
        if _PRICE_LINE_RE.match(raw):
            continue
        count = _COUNT_LINE_RE.match(raw)
        if count:
            n = int(count.group(1))
            if out and n > 1 and out[-1].amount is not None and out[-1].amount * n <= MAX_AMOUNT:
                last = out[-1]
                out[-1] = ParsedItem(last.name, last.amount * n, last.unit)
            continue
        line = _PRICE_RE.sub(" ", raw)
        m = _last_pack(line)
        # Без веса («хлеб») или после веса ещё количество («гречка 150 г, 2 яйца») — это не строка
        # заказа, а обычная фраза: разбираем её обычным способом, чтобы «2 яйца» не потерялись
        if m is None or _QTY_RE.search(line[m.end():]):
            out.extend(_parse_chunks(line))
            continue
        unit, factor = _UNITS[m.group(2).casefold()]
        amount = _to_number(m.group(1)) * factor
        name = " ".join(line[: m.start()].split()).strip(" .,-:")[:MAX_NAME]
        if not 0 < amount <= MAX_AMOUNT:
            amount, unit = None, None
        if name:
            out.append(ParsedItem(name, amount, unit))
    return out[:MAX_ITEMS]


def is_order_list(text: str) -> bool:
    """Список из магазина, где у каждого продукта есть вес: такой разбор надёжен, и модель его не
    переразбирает (иначе «Комплексный обед: плов, салат, хлеб, 495 г» становился тремя позициями
    по 495 г — проверка на FreeToken 01.11.2026)."""
    body, _ = strip_trigger(text[:MAX_TEXT])
    lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    if not _is_store_list(lines):
        return False
    items = _parse_store_list(lines)
    return bool(items) and all(it.amount for it in items)


def parse_items(text: str) -> list[ParsedItem]:
    """Разбить текст на позиции. Пустые части пропускаются; лишнее сверх пределов — отбрасывается."""
    body, _ = strip_trigger(text[:MAX_TEXT])
    lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    if _is_store_list(lines):
        return _parse_store_list(lines)
    # Цены («89 ₽») продуктами не бывают — убираем их и из обычного текста
    return _parse_chunks(_PRICE_RE.sub(" ", body))


def _parse_chunks(body: str) -> list[ParsedItem]:
    """Обычный разбор: делим на части по запятым, «и», переводам строк и по числам."""
    out: list[ParsedItem] = []
    chunks = [p for c in _SPLIT_RE.split(body)[: MAX_ITEMS * 2] for p in _split_by_numbers(c)]
    for chunk in chunks[: MAX_ITEMS * 2]:
        chunk = chunk.strip(" .!")
        if not chunk:
            continue
        m = _QTY_RE.search(chunk)
        amount: float | None = None
        unit: str | None = None
        name = chunk
        if m:
            amount = _to_number(m.group(1))
            if m.group(2):
                unit, factor = _UNITS[m.group(2).casefold()]
                amount *= factor
            name = (chunk[: m.start()] + " " + chunk[m.end():])
        name = " ".join(name.split()).strip(" .,-")[:MAX_NAME]
        if amount is not None and not 0 < amount <= MAX_AMOUNT:
            amount, unit = None, None
        if name:
            out.append(ParsedItem(name, amount, unit))
        if len(out) >= MAX_ITEMS:
            break
    return out
