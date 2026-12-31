"""Справочник ингредиентов и подсчёт блюда по составу (31.12.2026).

Модель плохо помнит калории, зато знает, из чего состоит блюдо. Поэтому она только раскладывает порцию
на продукты с граммами, а калории складывает программа по справочнику (reference.json, в основном USDA).
Продукта нет в справочнике — модель берёт ближайший похожий (замена видна в карточке) либо, если похожего
нет, называет калории сама; когда таких калорий много, вся оценка помечается неточной.
"""
from __future__ import annotations

import json
from statistics import median
from functools import lru_cache
from pathlib import Path
from typing import ClassVar

from pydantic import BaseModel, Field

from redhead.food.base import _one_typo
from redhead.food.textnorm import norm, stem, stems

REFERENCE_FILE = Path(__file__).with_name("reference.json")
# Готовые составы частых блюд: считаются сразу, без модели
DISHES_FILE = Path(__file__).with_name("dishes.json")
# Доля калорий «на глаз» модели, с которой оценка блюда считается неточной
GUESS_LIMIT = 0.25
NOTE_MAX = 200


@lru_cache(maxsize=1)
def reference() -> dict[str, tuple[str, float, float, float, float]]:
    """Нормализованное название → (название, ккал, Б, Ж, У на 100 г)."""
    rows = json.loads(REFERENCE_FILE.read_text(encoding="utf-8"))["foods"]
    return {norm(r[0]): (r[0], r[1], r[2], r[3], r[4]) for r in rows}


class DishPart(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    ref: str | None = None      # название из справочника
    same: bool = True           # False — в справочнике только похожий продукт
    grams: float = Field(ge=0, le=3000)
    kcal: float | None = Field(default=None, ge=0, le=900)  # на 100 г, только если ref нет
    p: float | None = Field(default=None, ge=0, le=100)
    f: float | None = Field(default=None, ge=0, le=100)
    c: float | None = Field(default=None, ge=0, le=100)


class LLMDish(BaseModel):
    """Состав одной обычной порции блюда."""
    parts: list[DishPart] = Field(min_length=1, max_length=20)
    piece_g: float | None = Field(default=None, gt=0, le=3000)
    low_g: float | None = Field(default=None, gt=0, le=3000)
    high_g: float | None = Field(default=None, gt=0, le=3000)

    JSON_EXAMPLE: ClassVar[str] = (
        '{"parts": [{"name": "макароны", "ref": "Макароны варёные", "same": true, "grams": 180}, '
        '{"name": "сыр Ламбер", "ref": "Сыр твёрдый", "same": false, "grams": 25}, '
        '{"name": "соус ткемали", "ref": null, "same": false, "grams": 20, "kcal": 45, "p": 0.5, "f": 0.3, "c": 10}], '
        '"piece_g": null, "low_g": 160, "high_g": 320}')


def dish_prompt() -> str:
    names = "; ".join(r[0] for r in reference().values())
    return (
        "Ты повар-технолог. Разложи одну обычную порцию названного блюда или продукта на составные части с весом "
        "каждой в граммах в ГОТОВОМ виде. Калории считать не нужно, их посчитает программа по справочнику. "
        "Правила: сумма grams — вес всей порции. Не забывай масло для жарки и заправки (сколько реально остаётся в "
        "блюде), майонез, сметану, сахар, панировку и муку. Воду и бульон в супах, кашах, соусах и напитках указывай "
        "отдельной частью «Вода», но к варёным крупам, макаронам и овощам воду не добавляй: она уже учтена. "
        "Крупы и макароны бери варёными, мясо — готовым. Рецепт — обычный российский домашний или магазинный; "
        "уточнения из названия (бренд, жирность, «с маслом») учитывай. Простой продукт — одна часть. "
        "ref — точное название из справочника ниже. Нет точного, но есть похожий по калорийности продукт — укажи его "
        "и same = false. Совсем ничего похожего — ref = null и свои kcal, p, f, c на 100 г. "
        "piece_g — вес одной штуки, если это едят штуками (пирожок, блин, сырник), иначе null. "
        "low_g и high_g — вес маленькой и большой порции.\nСправочник: " + names)


class Dish(BaseModel):
    """Посчитанное блюдо: КБЖУ на 100 г, веса и пометки для карточки."""
    name: str = ""        # как называть в карточке (у готовых составов), иначе — словами владельца
    kcal: float
    p: float
    f: float
    c: float
    piece_g: float | None = None
    serving_g: float | None = None
    low_g: float | None = None
    high_g: float | None = None
    source: str = "llm"   # ref — по справочнику, llm — заметная часть калорий названа моделью
    note: str = ""
    refs: tuple[str, ...] = ()   # что уже входит в готовый состав: «оливье с майонезом» — майонез не прибавляем дважды


def count_dish(dish: LLMDish) -> Dish | None:
    """Сложить калории частей. None — состав непригоден (нет веса или цифр)."""
    total = kcal = p = f = c = guessed = 0.0
    swaps: list[str] = []
    for part in dish.parts:
        if part.grams <= 0:
            continue
        row = reference().get(norm(part.ref)) if part.ref else None
        if row is not None:
            values = row[1:]
            if not part.same and norm(part.name) != norm(row[0]):
                swaps.append(f"{part.name} посчитано как «{row[0]}»")
        elif part.kcal is not None:
            values = (part.kcal, part.p or 0, part.f or 0, part.c or 0)
            guessed += part.kcal * part.grams / 100
        else:
            return None
        k = part.grams / 100
        total += part.grams
        kcal, p, f, c = kcal + values[0] * k, p + values[1] * k, f + values[2] * k, c + values[3] * k
    if total <= 0:
        return None
    # Вилка порции: разумная и обязательно вокруг обычного веса, иначе — ±30 %
    low = dish.low_g if dish.low_g and 0.3 * total <= dish.low_g < total else 0.7 * total
    high = dish.high_g if dish.high_g and total < dish.high_g <= 2.5 * total else 1.3 * total
    k = 100 / total
    # Штука тяжелее всей порции не бывает
    piece = dish.piece_g if dish.piece_g and dish.piece_g <= total * 1.05 else None
    return Dish(kcal=round(kcal * k, 1), p=round(p * k, 1), f=round(f * k, 1), c=round(c * k, 1),
                piece_g=piece, serving_g=round(total), low_g=round(low), high_g=round(high),
                source="llm" if guessed > GUESS_LIMIT * kcal else "ref", note="; ".join(swaps)[:NOTE_MAX])


def _key(name: str) -> frozenset[str] | None:
    # «без» меняет блюдо на противоположное («чай без сахара»), а в основах слов его не видно
    return None if "без" in norm(name).split() else frozenset(stems(name)) or None


@lru_cache(maxsize=1)
def _dishes() -> dict[frozenset[str], Dish]:
    out: dict[frozenset[str], Dish] = {}
    for d in json.loads(DISHES_FILE.read_text(encoding="utf-8"))["dishes"]:
        dish = count_dish(LLMDish(parts=[DishPart(name=n, ref=n, grams=g) for n, g in d["parts"]],
                                  piece_g=d["piece_g"], low_g=d["low_g"], high_g=d["high_g"]))
        for name in (d["name"], *d["also"]):
            key = _key(name)
            if key and dish is not None:
                out.setdefault(key, dish.model_copy(update={"name": name[:1].upper() + name[1:],
                                                            "refs": tuple(n for n, _ in d["parts"])}))
    return out


def known_dish(name: str) -> Dish | None:
    """Частое блюдо с готовым составом. Только полное совпадение слов: уточнение меняет калории."""
    key = _key(name)
    return _dishes().get(key) if key else None


@lru_cache(maxsize=1)
def _ingredients() -> dict[frozenset[str], Dish]:
    return {frozenset(stems(n)): Dish(kcal=k, p=p, f=f, c=c, source="ref") for n, k, p, f, c in reference().values()}


def ingredient(name: str) -> Dish | None:
    """Простой продукт прямо из справочника («груша»). Веса порции в нём нет — нужен названный вес."""
    key = _key(name)
    return _ingredients().get(key) if key else None


# ------------------------------------------------------------------ «блюдо с продуктом» и опечатки (31.12.2026)
# Обычный вес добавки к тарелке, г. Ключи — как говорят: «яичница с курицей».
ADDONS: dict[str, tuple[str, float]] = {
    "курицей": ("Куриная грудка жареная", 60), "мясом": ("Говядина варёная", 60), "говядиной": ("Говядина варёная", 60),
    "свининой": ("Свинина жареная", 60), "индейкой": ("Индейка", 60), "фаршем": ("Говяжий фарш жареный", 60),
    "колбасой": ("Колбаса докторская", 40), "ветчиной": ("Ветчина", 40), "беконом": ("Бекон жареный", 25),
    "сосиской": ("Сосиски молочные", 50), "сосисками": ("Сосиски молочные", 100), "печенью": ("Печень куриная", 70),
    "рыбой": ("Треска", 80), "лососем": ("Лосось запечённый", 60), "сёмгой": ("Лосось запечённый", 60),
    "тунцом": ("Тунец консервированный в воде", 60), "креветками": ("Креветки", 60),
    "крабовыми палочками": ("Крабовые палочки", 50), "яйцом": ("Яйцо варёное", 55), "яйцами": ("Яйцо варёное", 110),
    "сыром": ("Сыр твёрдый", 25), "творогом": ("Творог 5 %", 70), "сметаной": ("Сметана 15 %", 25),
    "майонезом": ("Майонез", 20), "кетчупом": ("Кетчуп", 20), "маслом": ("Масло сливочное", 8),
    "растительным маслом": ("Масло растительное", 8), "молоком": ("Молоко 2,5 %", 60), "сливками": ("Сливки 20 %", 25),
    "помидором": ("Помидор", 60), "помидорами": ("Помидор", 60), "огурцом": ("Огурец свежий", 60),
    "грибами": ("Грибы жареные", 60), "луком": ("Лук жареный", 20), "зеленью": ("Зелень", 5),
    "капустой": ("Капуста тушёная", 70), "картошкой": ("Картофель варёный", 100), "картофелем": ("Картофель варёный", 100),
    "рисом": ("Рис белый варёный", 150), "гречкой": ("Гречка варёная", 150), "макаронами": ("Макароны варёные", 150),
    "пюре": ("Картофельное пюре", 150), "фасолью": ("Фасоль варёная", 60), "кукурузой": ("Кукуруза консервированная", 40),
    "горошком": ("Горошек зелёный консервированный", 40), "хлебом": ("Хлеб ржаной", 30), "батоном": ("Хлеб белый", 30),
    "бананом": ("Банан", 100), "яблоком": ("Яблоко", 100), "изюмом": ("Изюм", 15), "орехами": ("Орех грецкий", 15),
    "сахаром": ("Сахар", 10), "мёдом": ("Мёд", 15), "вареньем": ("Варенье", 20), "сгущёнкой": ("Молоко сгущённое", 20),
    "лимоном": ("Лимон", 10), "шоколадом": ("Шоколад молочный", 15),
}
# Простая основа, которой нет среди блюд: порция, г
SIDES: dict[str, tuple[str, float]] = {
    "гречка": ("Гречка варёная", 200), "рис": ("Рис белый варёный", 200), "макароны": ("Макароны варёные", 200),
    "спагетти": ("Макароны варёные", 200), "паста": ("Макароны варёные", 200), "лапша": ("Лапша яичная варёная", 200),
    "картошка": ("Картофель варёный", 200), "картофель": ("Картофель варёный", 200), "булгур": ("Булгур варёный", 200),
    "перловка": ("Перловка варёная", 200), "кускус": ("Кускус варёный", 200), "творог": ("Творог 5 %", 150),
    "хлеб": ("Хлеб белый", 30), "чай": ("Чай", 250), "кофе": ("Кофе", 200),
}
_SPLIT = {"с", "со", "и"}


@lru_cache(maxsize=1)
def _tables() -> tuple[dict[frozenset[str], tuple[str, float]], dict[frozenset[str], tuple[str, str, float]]]:
    addons: dict[frozenset[str], tuple[str, float]] = {}
    for word, row in ADDONS.items():
        addons.setdefault(frozenset(stems(word)), row)
    sides = {frozenset(stems(w)): (w[:1].upper() + w[1:], *row) for w, row in SIDES.items()}
    return addons, sides


def _close(query: frozenset[str], keys) -> frozenset[str] | None:
    """Ключ с теми же словами, где в длинном слове могла быть одна неверная буква. Несколько — не угадываем."""
    if query in keys:
        return query
    found = [k for k in keys if len(k) == len(query) and len(k & query) >= len(k) - 1
             and all(any(_one_typo(q, w) for w in k - query) for q in query - k)]
    return found[0] if len(found) == 1 else None


def recipe(name: str) -> Dish | None:
    """Состав без модели: частое блюдо (и с опечаткой) или блюдо с добавками — «яичница с курицей»."""
    key = _key(name)
    if key is None:
        return None
    hit = _close(key, _dishes())
    if hit is not None:
        return _dishes()[hit]
    chunks: list[list[str]] = [[]]
    for word in norm(name).split():
        if word in _SPLIT:
            chunks.append([])
        else:
            chunks[-1].append(word)
    if len(chunks) < 2 or not all(chunks):
        return None
    addons, sides = _tables()
    base_key = frozenset(stem(w) for w in chunks[0])
    parts: list[tuple[str, tuple[float, float, float, float], float]] = []
    inside: tuple[str, ...] = ()
    if (hit := _close(base_key, _dishes())) is not None:
        base = _dishes()[hit]
        title, inside = base.name, base.refs
        parts.append((title, (base.kcal, base.p, base.f, base.c), base.serving_g or 0))
    elif (hit := _close(base_key, sides)) is not None:
        title, ref, grams = sides[hit]
        parts.append((title, reference()[norm(ref)][1:], grams))
    else:
        return None
    for chunk in chunks[1:]:
        part = frozenset(stem(w) for w in chunk)
        if (hit := _close(part, addons)) is not None:
            ref, grams = addons[hit]
            # «сосисками» и «сосиской» дают одну основу — вес берём по самому слову
            ref, grams = ADDONS.get(" ".join(chunk), (ref, grams))
            if ref in inside:  # «оливье с майонезом»: он уже в составе
                continue
            parts.append((ref, reference()[norm(ref)][1:], grams))
        elif (hit := _close(part, _dishes())) is not None:  # «пюре с котлетой»
            dish = _dishes()[hit]
            parts.append((dish.name, (dish.kcal, dish.p, dish.f, dish.c), dish.piece_g or 0.6 * (dish.serving_g or 0)))
        else:
            return None
    total = sum(g for _, _, g in parts)
    kcal, p, f, c = (round(sum(v[i] * g for _, v, g in parts) / total, 1) for i in range(4))
    tail = name.split(maxsplit=len(chunks[0]))[len(chunks[0]):]
    return Dish(name=" ".join([title, *tail]), kcal=kcal, p=p, f=f, c=c, serving_g=round(total),
                low_g=round(0.7 * total), high_g=round(1.4 * total), source="ref")


# Заправки: в жирном блюде базы они уже посчитаны
DRESSINGS = {"Майонез", "Сметана 15 %", "Масло сливочное", "Масло растительное", "Сливки 20 %"}
DRESSED_FAT = 10  # г жира на 100 г


def with_addons(name: str, base: Dish, base_name: str = "") -> Dish | None:
    """Похожее блюдо плюс названные добавки: «салат с майонезом» — это «Салат» и ложка майонеза.
    None — прибавлять нечего (добавки незнакомы или уже входят в блюдо)."""
    words = norm(name).split()
    if "без" in words:
        return None
    chunks: list[list[str]] = [[]]
    for word in words:
        if word in _SPLIT:
            chunks.append([])
        else:
            chunks[-1].append(word)
    addons, _ = _tables()
    known = set(stems(base_name))
    extra: list[tuple[tuple[float, float, float, float], float]] = []
    for chunk in chunks[1:]:
        part = frozenset(stem(w) for w in chunk)
        hit = _close(part, addons) if part else None
        if hit is None or hit <= known:
            continue
        ref, grams = ADDONS.get(" ".join(chunk), addons[hit])
        if ref in DRESSINGS and base.f >= DRESSED_FAT:
            continue
        extra.append((reference()[norm(ref)][1:], grams))
    if not extra:
        return None
    own = base.piece_g or base.serving_g or 200
    add = sum(g for _, g in extra)
    total = own + add
    kcal, p, f, c = (round((v * own + sum(e[i] * g for e, g in extra)) / total, 1)
                     for i, v in enumerate((base.kcal, base.p, base.f, base.c)))
    return base.model_copy(update={
        "kcal": kcal, "p": p, "f": f, "c": c,
        "piece_g": base.piece_g + add if base.piece_g else None,
        "serving_g": round((base.serving_g or (0 if base.piece_g else 200)) + add) or None,
        "low_g": round(base.low_g + add) if base.low_g else None,
        "high_g": round(base.high_g + add) if base.high_g else None})


def guess(name: str) -> Dish:
    """Прикидка без состава и без модели; названные добавки («с майонезом») прибавляются."""
    base = _guess(name)
    return with_addons(name, base) or base


def _guess(name: str) -> Dish:
    """Состава нет, а модель недоступна: середина среди блюд с тем же главным словом,
    иначе — обычная домашняя еда. Точный подсчёт заменит её, как только модель ответит."""
    words = stems(name)
    same = [d for k, d in _dishes().items() if words and words[0] in k]
    if not same:
        return Dish(kcal=170, p=8, f=8, c=17, serving_g=250, low_g=150, high_g=400, source="guess")
    mid = lambda field: round(median(getattr(d, field) or 0 for d in same), 1)  # noqa: E731
    return Dish(kcal=mid("kcal"), p=mid("p"), f=mid("f"), c=mid("c"), serving_g=round(mid("serving_g")),
                low_g=round(mid("low_g")), high_g=round(mid("high_g")), source="guess")
