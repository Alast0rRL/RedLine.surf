"""Справочник ингредиентов и подсчёт блюда по составу (31.12.2026).

Модель плохо помнит калории, зато знает, из чего состоит блюдо. Поэтому она только раскладывает порцию
на продукты с граммами, а калории складывает программа по справочнику (reference.json, в основном USDA).
Продукта нет в справочнике — модель берёт ближайший похожий (замена видна в карточке) либо, если похожего
нет, называет калории сама; когда таких калорий много, вся оценка помечается неточной.
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import ClassVar

from pydantic import BaseModel, Field

from redhead.food.textnorm import norm, stems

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
                out.setdefault(key, dish.model_copy(update={"name": name[:1].upper() + name[1:]}))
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
