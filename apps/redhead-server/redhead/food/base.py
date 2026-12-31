"""База продуктов (SPEC 7.3): заполнение стартовыми данными и поиск.

Порядок поиска по SPEC: точное совпадение → частичное → синонимы. Если ничего не нашлось,
вызывающий код спрашивает модель (оценка с пометкой «оценка модели»).

База небольшая (сотни строк), поэтому для поиска она целиком держится в памяти и
перечитывается после каждого изменения (remember).
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import aiosqlite

from redhead.food.textnorm import STOPWORDS, norm, stems
from redhead.timeutil import to_iso, utcnow

SEED_FILE = Path(__file__).with_name("seed_foods.json")
# Типичный вес штуки и порции для продуктов, у которых его нет в исходных базах (решение владельца 01.11.2026)
WEIGHTS_FILE = Path(__file__).with_name("typical_weights.json")


@dataclass(frozen=True)
class Food:
    """Продукт базы: КБЖУ на 100 г."""
    id: int
    name: str
    kcal: float
    p: float
    f: float
    c: float
    piece_g: float | None
    serving_g: float | None
    samples: int
    source: str


@dataclass(frozen=True)
class Match:
    food: Food
    how: str  # exact | partial | synonym | typo — для отладки и тестов
    # Слова синонима, по которому нашёлся продукт: нужны оценщику, чтобы отличить полное
    # совпадение от слабого («тушёнку» → «Мясо тушеное» — совпадение прочное, а лишний бренд — нет)
    phrase: str = ""


async def seed_foods(db: aiosqlite.Connection, path: Path = SEED_FILE) -> int:
    """Заполнить базу стартовыми продуктами, если она пустая. Возвращает число добавленных.

    Только при пустой таблице: владелец мог поправить продукт или «запомнить» новый,
    и повторная загрузка не должна этого перетирать.
    """
    cur = await db.execute("SELECT count(*) FROM foods")
    if (await cur.fetchone())[0]:
        return 0
    items = json.loads(path.read_text(encoding="utf-8"))
    now = to_iso(utcnow())
    added = 0
    for it in items:
        cur = await db.execute(
            "INSERT OR IGNORE INTO foods(name, name_norm, kcal, p, f, c, piece_g, serving_g, samples, source, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (it["name"], norm(it["name"]), it["kcal"], it["p"], it["f"], it["c"], it.get("piece_g"),
             it.get("serving_g"), it.get("samples", 0), it["source"], now, now),
        )
        if not cur.rowcount:
            continue
        added += 1
        for syn in it.get("synonyms", []):
            await db.execute("INSERT OR IGNORE INTO food_synonyms(synonym, food_id) VALUES (?, ?)",
                             (syn, cur.lastrowid))
    await db.commit()
    await apply_typical_weights(db)  # новая база сразу с типичными весами
    return added


async def apply_typical_weights(db: aiosqlite.Connection, path: Path = WEIGHTS_FILE) -> int:
    """Дописать типичный вес штуки и порции туда, где он пустой. Возвращает число изменённых продуктов.

    Запускается при каждом старте: так веса попадают и в уже заполненную базу на сервере.
    Заполняется только пустое (COALESCE) и только у стартовых продуктов — вес, который
    владелец задал сам, и запомненные им продукты (source = 'user') не меняются.
    """
    data = json.loads(path.read_text(encoding="utf-8"))["foods"]
    changed = 0
    for name, w in data.items():
        cur = await db.execute(
            "UPDATE foods SET piece_g = COALESCE(piece_g, ?), serving_g = COALESCE(serving_g, ?) "
            "WHERE name_norm = ? AND source != 'user' "
            "AND ((piece_g IS NULL AND ? IS NOT NULL) OR (serving_g IS NULL AND ? IS NOT NULL))",
            (w["piece_g"], w["serving_g"], norm(name), w["piece_g"], w["serving_g"]),
        )
        changed += cur.rowcount
    await db.commit()
    return changed


MIN_TYPO_LEN = 5  # короче — одна буква меняет само слово: «сок»/«сыр», «каша»/«чаша»


def _one_typo(a: str, b: str) -> bool:
    """Основы отличаются одной буквой (заменена, лишняя или пропущена), первая буква та же: «онегир» — «онигир»."""
    if min(len(a), len(b)) < MIN_TYPO_LEN or a[0] != b[0] or abs(len(a) - len(b)) > 1:
        return False
    i = 0
    while i < min(len(a), len(b)) and a[i] == b[i]:
        i += 1
    return a[i + (len(a) >= len(b)):] == b[i + (len(b) >= len(a)):]


class FoodBase:
    def __init__(self, db: aiosqlite.Connection) -> None:
        self.db = db
        self._foods: list[Food] | None = None
        self._synonyms: list[tuple[list[str], Food]] = []

    async def _load(self) -> list[Food]:
        if self._foods is None:
            cur = await self.db.execute(
                "SELECT id, name, kcal, p, f, c, piece_g, serving_g, samples, source FROM foods")
            self._foods = [Food(**dict(r)) for r in await cur.fetchall()]
            by_id = {f.id: f for f in self._foods}
            cur = await self.db.execute("SELECT synonym, food_id FROM food_synonyms")
            syns = [(r[0].split(), by_id[r[1]]) for r in await cur.fetchall() if r[1] in by_id]
            # Длинные синонимы раньше: «масл растител» должно победить «масл»
            syns.sort(key=lambda s: -len(" ".join(s[0])))
            self._synonyms = syns
        return self._foods

    def invalidate(self) -> None:
        self._foods = None

    async def get(self, food_id: int) -> Food | None:
        for f in await self._load():
            if f.id == food_id:
                return f
        return None

    async def lookup(self, name: str) -> Match | None:
        """Найти продукт по названию из текста владельца («гречку», «2 яйца» → «яйца»)."""
        foods = await self._load()
        q_norm = norm(name)
        if not q_norm:
            return None

        # 1. Точное совпадение названия
        for f in foods:
            if norm(f.name) == q_norm:
                return Match(f, "exact")

        # 2. Частичное: по основам слов. Подходит продукт, у которого основы запроса — часть
        # его основ («гречк» ⊂ «гречк варен»), или наоборот, его основы — часть запроса
        # («гречка варёная с маслом» → «Гречка варёная»).
        # Сначала — только продукты с тем же «главным» (первым) словом: иначе «масло» нашлось бы
        # как «Кускус с маслом», а «картошку» — как «Вареники с картошкой».
        # Среди подходящих: меньше лишних слов → больше прошлых замеров (продукт «обычный»)
        # → короче название.
        q_list = stems(name)
        q = set(q_list)
        head_best: tuple[tuple[int, int, int], Food] | None = None
        any_best: tuple[tuple[int, int, int], Food] | None = None
        if q:
            for f in foods:
                fs_list = stems(f.name)
                fs = set(fs_list)
                if not fs:
                    continue
                if q <= fs:
                    extra = len(fs - q)
                elif fs <= q:
                    extra = len(q - fs)
                else:
                    continue
                key = (extra, -f.samples, len(f.name))
                if fs_list[0] == q_list[0] and (head_best is None or key < head_best[0]):
                    head_best = (key, f)
                if any_best is None or key < any_best[0]:
                    any_best = (key, f)
        if head_best is not None:
            return Match(head_best[1], "partial")

        # 3. Синонимы: каждая часть синонима — начало какого-то слова запроса, и синоним
        # обязательно касается главного (первого) слова. Иначе второстепенное слово давало
        # чужой продукт с пометкой «из базы»: «Лазанья мясная» → «Мясо», «Оладушки домашние» →
        # «Домашняя еда» (пример владельца 01.11.2026). Такие блюда пусть оценит модель.
        words = [w for w in q_norm.split() if w not in STOPWORDS]
        for parts, f in self._synonyms:
            if (words and any(words[0].startswith(part) for part in parts)
                    and all(any(w.startswith(part) for w in words) for part in parts)):
                return Match(f, "synonym", " ".join(parts))

        # 4. Частичное совпадение не по главному слову — последний шанс перед моделью.
        # Только если продукт покрывает хотя бы половину слов запроса: иначе «Комплексный обед:
        # котлета с пюре, салат, хлеб» (8 слов) считался бы целиком как «Картофельное пюре».
        if any_best is not None:
            covered = len(set(stems(any_best[1].name)) & q)
            if covered * 2 >= len(q):
                return Match(any_best[1], "partial")

        # 5. Опечатка: те же слова, но в каждом не больше одной неверной буквы (31.12.2026: «онегири» шли мимо
        # базы к модели). Число слов должно совпасть, а подходящий продукт — быть единственным.
        close = [f for f in foods if len(fs := stems(f.name)) == len(q_list)
                 and all(a == b or _one_typo(a, b) for a, b in zip(q_list, fs))]
        if len(close) == 1:
            return Match(close[0], "typo")
        return None

    async def remember(self, name: str, kcal: float, p: float, f: float, c: float,
                       piece_g: float | None = None, serving_g: float | None = None) -> Food:
        """Сохранить продукт в базу («запомнить продукт», SPEC 7.3). Если такой уже есть —
        обновить цифры (владелец подтвердил оценку). Вызывающий держит блокировку БД."""
        if not norm(name):
            # Название из одних знаков («!!», «——») дало бы пустой ключ поиска
            raise ValueError("в названии нет букв или цифр")
        now = to_iso(utcnow())
        await self.db.execute(
            "INSERT INTO foods(name, name_norm, kcal, p, f, c, piece_g, serving_g, samples, source, created_at, "
            "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'user', ?, ?) "
            "ON CONFLICT(name_norm) DO UPDATE SET kcal = excluded.kcal, p = excluded.p, f = excluded.f, "
            "c = excluded.c, piece_g = coalesce(excluded.piece_g, piece_g), "
            "serving_g = coalesce(excluded.serving_g, serving_g), source = 'user', updated_at = excluded.updated_at",
            (name, norm(name), kcal, p, f, c, piece_g, serving_g, now, now),
        )
        await self.db.commit()
        self.invalidate()
        match = await self.lookup(name)
        assert match is not None and match.how == "exact"
        return match.food
