"""Оценка порции: текст владельца → позиции с граммами и КБЖУ (SPEC 7.3, 5.3).

Порядок:
1. Быстрый путь: простой разбор (parse.py) + поиск в базе. Если все позиции нашлись и у всех
   понятны граммы — модель не нужна (ответ мгновенный, цифры «из базы»). Точное совпадение с
   базой не требует и сети: слабым считается только неполное совпадение (лишний бренд в запросе).
2. Продукт, которого нет в базе или который нашёлся неточно (например, «Кругетсы Горячая
   штучка» свелось к общему продукту), ищем в интернете через Tavily (websearch.py), а КБЖУ
   из найденных фрагментов достаёт та же модель JSON-ответом. Источник «🔎 из интернета» виден
   владельцу в карточке. Ключа Tavily нет, поиск недоступен или цифры не годятся — идём дальше.
3. Иначе, если модель настроена, она разбирает текст на продукты (название в именительном
   падеже, количество, единица) — это её главная роль по SPEC 5.3. Бренд в названии сохраняем:
   без поиска модель хотя бы знает, что это за марка. Если модель ответила мусором — остаётся
   результат простого разбора.
4. Продукт, которого нет ни в базе, ни в интернете или который нашёлся в базе неточно («салат крабовый» —
   как просто «Салат»), модель раскладывает на части с граммами, а калории складывает программа по справочнику
   (reference.py) — пометка «по составу». Не вышло — модель оценивает КБЖУ сама, пометка «неточно».
   Ответы кэшируются (llm_cache): один и тот же продукт второй раз не спрашиваем.
   Вес не назван — берётся обычная порция владельца (food_portions), её нет — типичная с вилкой.
5. Модель недоступна или думает дольше ANSWER_BUDGET_SEC — сразу прикидка (source='guess'): она входит в
   итоги с пометкой «на глаз», а фоновый пересчёт заменит её точным подсчётом, когда модель ответит.
"""
from __future__ import annotations

import asyncio
import logging
import time
from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import ClassVar, Literal

import aiosqlite
from pydantic import BaseModel, Field, model_validator

from redhead.food.base import Food, FoodBase, Match
from redhead.food.calc import Nutrients, fmt_num, for_grams
from redhead.food.parse import ParsedItem, is_order_list, parse_items
from redhead.food.websearch import WebEvidence, WebSearchClient, domain_of
from redhead.food.reference import Dish, LLMDish, count_dish, dish_prompt, guess, ingredient, known_dish, recipe, with_addons
from redhead.food.textnorm import norm, stems
from redhead.llm.client import LLMClient, LLMUnavailable
from redhead.timeutil import from_iso, to_iso, utcnow

log = logging.getLogger(__name__)

# Число без единицы: от стольких и больше считаем граммами («рис 150»), меньше — штуками («2 яйца»)
GRAMS_THRESHOLD = 10
# Через сколько снова спросить модель о продукте, на который она ответила негодным
FAIL_RETRY_AFTER = timedelta(days=1)
# Жёсткий лимит ожидания ответа модели: подвисшая сеть/сервер не должны блокировать HTTP-ответ.
LLM_TIMEOUT_SEC = 45
# Сколько всего ждать модель, пока владелец смотрит на экран. Home ждёт ответа 30 с и потом пишет
# «Не записалось» (31.12.2026), поэтому дольше не думаем: остаток досчитает фоновая задача.
ANSWER_BUDGET_SEC = 22
_deadline: ContextVar[float | None] = ContextVar("food_llm_deadline", default=None)


def _stem_covered(query: str, words: set[str]) -> bool:
    """Основа слова запроса есть среди основ продукта (с учётом грубого стеммера textnorm)."""
    if len(query) < 3:
        return False
    return any(len(word) >= 3 and (word.startswith(query) or query.startswith(word)) for word in words)


def is_weak_match(name: str, match: Match) -> bool:
    """Слабое совпадение с базой: в запросе есть значащее слово, которого нет в найденном продукте.

    Именно так выглядит бренд: «Гречка варёная Горячая штучка» находится в базе как «Гречка
    варёная», но цифры нужны конкретного продукта — значит, ищем в интернете. Точное совпадение слабым
    не бывает (сохраняем мгновенный путь без сети). Цифры («1,3 %») и служебные слова не считаем,
    а слова синонима добавляем к названию: «тушёнку» → «Мясо тушеное» — прочное совпадение.
    """
    if match.how in ("exact", "typo"):
        return False
    query = [w for w in stems(name) if not w.isdigit()]
    if not query:
        return False
    food = set(stems(match.food.name)) | set(stems(match.phrase))
    return any(not _stem_covered(word, food) for word in query)


# ------------------------------------------------------------------ схемы ответов модели

class LLMItem(BaseModel):
    name: str = Field(min_length=1, max_length=100, description="продукт в именительном падеже")
    amount: float | None = Field(default=None, gt=0, le=10000)
    unit: Literal["g", "ml", "pcs"] | None = None


class LLMParse(BaseModel):
    items: list[LLMItem] = Field(max_length=30)

    JSON_EXAMPLE: ClassVar[str] = ('{"items": [{"name": "яйцо", "amount": 2, "unit": "pcs"}, '
                                   '{"name": "гречка варёная", "amount": 150, "unit": "g"}, '
                                   '{"name": "чай", "amount": null, "unit": null}]}')


class LLMEstimate(BaseModel):
    """КБЖУ на 100 г. Пределы — физические: жирнее масла (≈900 ккал) еды не бывает."""
    kcal: float = Field(ge=0, le=950)
    p: float = Field(ge=0, le=100)
    f: float = Field(ge=0, le=100)
    c: float = Field(ge=0, le=100)
    piece_g: float | None = Field(default=None, gt=0, le=3000, description="вес одной штуки, г")
    serving_g: float | None = Field(default=None, gt=0, le=3000, description="обычная порция, г")

    # parts — состав блюда, который модель раскладывает перед подсчётом (см. ESTIMATE_PROMPT).
    # В модели ответа его нет: pydantic лишние поля пропускает, нужен только итог на 100 г
    JSON_EXAMPLE: ClassVar[str] = (
        '{"parts": [{"name": "плов", "share": 0.55, "kcal": 180}, {"name": "салат из капусты", "share": 0.3, '
        '"kcal": 70}, {"name": "хлеб", "share": 0.15, "kcal": 240}], '
        '"kcal": 156, "p": 6.5, "f": 5.5, "c": 20, "piece_g": null, "serving_g": 450}')

    @model_validator(mode="after")
    def _sane(self) -> "LLMEstimate":
        # Белков, жиров и углеводов вместе не может быть больше 100 г на 100 г (запас на округление)
        if self.p + self.f + self.c > 105:
            raise ValueError("Б+Ж+У больше 100 г на 100 г")
        return self


PARSE_PROMPT = (
    "Ты помощник по учёту питания. Пользователь пишет по-русски, что собирается съесть или съел. "
    "Раздели текст на отдельные продукты или блюда. Для каждого укажи: name — название в именительном "
    "падеже единственного числа (например «яйцо», «гречка варёная»), уточнения из текста сохраняй: «салат крабовый», «пюре с маслом»; amount — число из текста или null; "
    "unit — g (граммы, килограммы переведи в граммы), ml (миллилитры, литры переведи), pcs (штуки) "
    "или null, если единица не указана. Ничего не выдумывай: если количества нет — amount = null. "
    "Если в тексте нет еды и напитков (например, «хочу в отпуск»), верни пустой список items. "
    "Текст может быть списком из интернет-магазина: строка «Название 260 г, Бренд» — один продукт, "
    "amount — вес упаковки; магазин и маркетплейс (Ozon fresh и т. п.) в name не включай, а бренд "
    "и производителя (Горячая штучка, Мираторг и т. п.) сохраняй: по ним продукт ищется в интернете "
    "и в базе, а модель без поиска хотя бы знает марку; "
    "строки с ценой («369 ₽») пропусти; строка из одного числа после продукта — число упаковок: "
    "умножь на него вес. Готовое блюдо или комплексный обед из нескольких частей — одна позиция."
)
# Оценка «по частям» (проверка владельцем 01.11.2026): без неё Qwen3 считал комплексный обед
# «плов, салат, хлеб» как 280 ккал на 100 г (будто весь обед — жирный плов), с ней — 142, что
# совпадает с обычными значениями (плов ~160–180, витаминный салат ~60, хлеб ~250). Лазанья — 185
# вместо 220. Цена — примерно вдвое дольше ответ (~15 с вместо ~8), но оценки кэшируются.
PHOTO_PROMPT = (
    "Ты помощник по учёту питания. На фото — еда, которую человек собирается съесть или съел. "
    "Перечисли отдельные блюда и продукты, которые видно на фото. Для каждого: name — название по-русски "
    "в именительном падеже (например «гречка варёная», «куриная котлета»); amount — примерный вес в граммах "
    "по размеру порции на фото (для напитков — миллилитры); unit — g или ml. Посуду, приборы и упаковку "
    "не считай. Если еды на фото нет — верни пустой список items."
)
ESTIMATE_PROMPT = (
    "Ты справочник пищевой ценности, в том числе для готовой еды из магазина (Ozon fresh, ВкусВилл и т. п.). "
    "Сначала разложи продукт или блюдо на составные части (parts) с примерной долей каждой по весу "
    "(доли в сумме 1) и калорийностью части на 100 г — например, комплексный обед: основное блюдо, "
    "гарнир, салат, хлеб. Простой продукт — одна часть. Магазинные готовые блюда обычно умеренной "
    "жирности. Потом дай средние значения на 100 г всего продукта как взвешенную сумму частей: "
    "kcal (ккал), p (белки, г), f (жиры, г), c (углеводы, г). Если продукт обычно считают штуками — "
    "piece_g (вес одной штуки, г), иначе null: это вес одного изделия, а не всей порции — например, "
    "пышка или оладья ~50–60 г, блин ~50 г, пирожок ~80 г, сырник ~50 г, банан ~120 г. "
    "serving_g — обычная порция в граммах или null."
)
# Подсказка про вес одной штуки (проверка владельцем 02.11.2026): без неё модель дала пышке
# piece_g 150 г — как всей порции, и «4 пышки» превратились в 600 г и 1680 ккал


class WebKBJU(BaseModel):
    """КБЖУ на 100 г, извлечённое моделью ТОЛЬКО из фрагментов веб-поиска."""
    found: bool
    name: str = ""  # название из источника — только для журнала, позиция остаётся под wording владельца
    kcal: float | None = Field(default=None, ge=0, le=900)
    protein: float | None = Field(default=None, ge=0, le=100)
    fat: float | None = Field(default=None, ge=0, le=100)
    carbs: float | None = Field(default=None, ge=0, le=100)
    url: str = ""
    JSON_EXAMPLE: ClassVar[str] = (
        '{"found": true, "name": "Кругетсы Горячая штучка", "kcal": 320, "protein": 8, '
        '"fat": 12, "carbs": 40, "url": "https://shop.ru/product"}')


WEB_EXTRACT_PROMPT = (
    "Ты извлекаешь пищевую ценность из результатов веб-поиска. Используй ТОЛЬКО приведённый ответ "
    "и фрагменты страниц: не добавляй свои знания и не выдумывай числа. Данные должны быть на 100 г "
    "именно для продукта «{name}». Если во фрагментах КБЖУ другого продукта или данных нет — "
    "верни found=false. Иначе верни found=true, числа kcal, protein, fat, carbs (граммы на 100 г) "
    "и url самого подходящего источника из списка (пустая строка, если цифры есть только в ответе)."
)


def web_evidence_text(evidence: WebEvidence) -> str:
    """Ответ поиска и фрагменты — в один текст для модели (общая функция и в тестах)."""
    lines = ["Ответ поиска:", evidence.answer or "(нет)"]
    lines += [f"{i}. {s.domain}: {s.text}" for i, s in enumerate(evidence.sources, 1)]
    return "\n".join(lines)


@dataclass(frozen=True)
class WebProduct:
    """Проверенные цифры из интернета: КБЖУ на 100 г и домен источника."""
    kcal: float
    p: float
    f: float
    c: float
    domain: str


def validate_web_kbju(est: WebKBJU) -> WebProduct | None:
    """Отсечь негодную выжимку: нет данных, телесные пределы, расхождение ккал с БЖУ как у этикетки."""
    if not est.found or None in (est.kcal, est.protein, est.fat, est.carbs):
        return None
    kcal, p, f, c = est.kcal, est.protein, est.fat, est.carbs
    if not (0 <= kcal <= 900 and 0 <= p <= 100 and 0 <= f <= 100 and 0 <= c <= 100) or p + f + c > 105:
        return None
    calc = 4 * p + 9 * f + 4 * c
    if calc > 0 and abs(calc - kcal) > max(40, 0.3 * kcal):
        # Как у фото этикетки (ocr.parse_label): предупреждаем и не берём явно битые цифры
        log.warning("Tavily: ккал %.0f не сходятся с 4Б+9Ж+4У = %.0f", kcal, calc)
        return None
    return WebProduct(kcal, p, f, c, domain_of(est.url))


# ------------------------------------------------------------------ позиция

@dataclass(frozen=True)
class Per100:
    kcal: float
    p: float
    f: float
    c: float


@dataclass(frozen=True)
class Position:
    """Одна позиция порции. nutrients None — не посчитано (нет граммов или нет цифр продукта)."""
    product: str
    amount: float | None
    unit: str | None
    grams: float | None
    qty_text: str
    per100: Per100 | None
    piece_g: float | None
    serving_g: float | None
    source: str              # base | web | ref | llm | guess | pending (старые записи)
    food_id: int | None
    nutrients: Nutrients | None
    source_url: str = ""     # домен источника из интернета (только для подписи в карточке)
    low_g: float | None = None   # маленькая и большая порция: заполнены, если вес владелец не назвал
    high_g: float | None = None
    note: str = ""           # чем заменили продукт, которого нет в справочнике

    @property
    def rough(self) -> bool:
        """Вес порции — наша догадка: показываем вилку калорий и кнопки «меньше / обычная / больше»."""
        return self.amount is None and self.low_g is not None and self.high_g is not None


def resolve_grams(amount: float | None, unit: str | None, piece_g: float | None,
                  serving_g: float | None) -> tuple[float | None, str]:
    """Граммы и подпись количества для колонки «Количество».

    * «150 г» / «300 мл» — как есть (мл ≈ г: для напитков и супов точности хватает);
    * штуки — через вес штуки: «2 шт (110 г)»; веса штуки нет — штука = обычная порция
      («2 шт» капучино = 2 × 200 г); нет и порции — граммы неизвестны;
    * число без единицы: у штучного продукта — штуки, иначе от 10 и больше — граммы;
    * без количества — обычная порция («1 порция (200 г)») или одна штука.
    """
    if unit == "g" and amount:
        return amount, f"{fmt_num(amount)} г"
    if unit == "ml" and amount:
        return amount, f"{fmt_num(amount)} мл"
    if unit is None and amount:
        if piece_g:
            unit = "pcs"
        elif amount >= GRAMS_THRESHOLD:
            return amount, f"{fmt_num(amount)} г"
        else:
            unit = "pcs"
    if unit == "pcs" and amount:
        if piece_g:
            grams = amount * piece_g
            return grams, f"{fmt_num(amount)} шт ({fmt_num(grams)} г)"
        # Веса штуки нет, но есть обычная порция — «2 капучино» = 2 чашки, «1 суп» = 1 тарелка.
        # Без этого напитки и блюда «по штукам» оставались без граммов (проверка владельцем 02.11.2026)
        if serving_g:
            grams = amount * serving_g
            return grams, f"{fmt_num(amount)} шт ({fmt_num(grams)} г)"
        return None, f"{fmt_num(amount)} шт"
    # Количества нет
    if serving_g:
        return serving_g, f"1 порция ({fmt_num(serving_g)} г)"
    if piece_g:
        return piece_g, f"1 шт ({fmt_num(piece_g)} г)"
    return None, "?"


def build_position(product: str, amount: float | None, unit: str | None, per100: Per100 | None,
                   piece_g: float | None, serving_g: float | None, source: str,
                   food_id: int | None, source_url: str = "") -> Position:
    grams, qty = resolve_grams(amount, unit, piece_g, serving_g)
    nutrients = (for_grams(per100.kcal, per100.p, per100.f, per100.c, grams)
                 if per100 is not None and grams else None)
    return Position(product, amount, unit, grams, qty, per100, piece_g, serving_g, source, food_id,
                    nutrients, source_url)


def with_grams(pos: Position, grams: float) -> Position:
    """Владелец указал граммы вручную («✏️ граммы по позиции»). Напиток остаётся в мл."""
    unit = "ml" if pos.unit == "ml" else "g"
    return replace(build_position(pos.product, grams, unit, pos.per100, pos.piece_g, pos.serving_g,
                                  pos.source, pos.food_id, pos.source_url), note=pos.note)


# Доля обычной порции для «меньше» и «больше», когда модель вилку не назвала
LOW_SHARE, HIGH_SHARE = 0.7, 1.3


def with_range(pos: Position, low_g: float | None = None, high_g: float | None = None) -> Position:
    """Вес не назван и взята типичная порция — приложить вилку. Одну штуку («банан») не трогаем."""
    if pos.amount is not None or not pos.serving_g or pos.nutrients is None or pos.grams != pos.serving_g:
        return pos
    return replace(pos, low_g=low_g or pos.grams * LOW_SHARE, high_g=high_g or pos.grams * HIGH_SHARE)


SIZES = {"s": "маленькая порция", "n": "обычная порция", "l": "большая порция"}


def with_size(pos: Position, size: str) -> Position:
    """Кнопка «меньше / обычная / больше». Вилка остаётся, чтобы нажать можно было и другую кнопку."""
    if pos.low_g is None or pos.high_g is None or not pos.serving_g:
        return pos
    grams = {"s": pos.low_g, "n": pos.serving_g, "l": pos.high_g}[size]
    return replace(with_grams(pos, grams), qty_text=f"{SIZES[size]} ({fmt_num(grams)} г)",
                   low_g=pos.low_g, high_g=pos.high_g)


def scaled(pos: Position, factor: float) -> Position:
    """Множитель порции (×0,5 и т. п.).

    Есть исходное количество — масштабируем его в тех же единицах (4 шт × 0,5 = 2 шт);
    нет (взята обычная порция) — масштабируем граммы."""
    if pos.amount:
        return replace(build_position(pos.product, pos.amount * factor, pos.unit, pos.per100, pos.piece_g,
                                      pos.serving_g, pos.source, pos.food_id, pos.source_url), note=pos.note)
    if pos.grams:
        return with_grams(pos, pos.grams * factor)
    return pos


# ------------------------------------------------------------------ оценщик

MAX_PHOTO_ITEMS = 10
# Источники базы, цифры которых никто не сверял (заполнены старой Мари и по памяти)
UNVERIFIED = ("v1",)
PARALLEL = 3  # столько продуктов считаем у модели одновременно


_WITH = ("ом", "ем", "ой", "ей", "ью", "ами", "ями")  # творительный падеж: «с чем»


def _join_known(items: list[ParsedItem]) -> list[ParsedItem]:
    """Разбор режет по «и»: «салат из помидоров и огурцов» — одно известное блюдо, а не два продукта."""
    out: list[ParsedItem] = []
    for it in items:
        joined = f"{out[-1].name} и {it.name}" if out else ""
        # «гречка с курицей и грибами» — добавки к одному блюду; «яичница с курицей и помидор» — две позиции
        extra = it.name.casefold().endswith(_WITH) and {"с", "со"} & set(joined.casefold().split())
        if out and it.amount is None and (known_dish(joined) or (recipe(joined) if extra else None)) is not None:
            out[-1] = replace(out[-1], name=joined)
        else:
            out.append(it)
    return out


class FoodEstimator:
    def __init__(self, db: aiosqlite.Connection, base: FoodBase, llm: LLMClient | None,
                 lock: asyncio.Lock, vision: LLMClient | None = None,
                 web: WebSearchClient | None = None) -> None:
        self.db = db
        self.base = base
        self.llm = llm if llm is not None and llm.configured else None
        self.lock = lock
        # Модель с «зрением» для фото тарелки (LLM_VISION_MODEL, этап 4). Нет — фото тарелки не считаем
        self.vision = vision if vision is not None and vision.configured else None
        # WebSearchClient подключён в рабочем боте; в тестах его нет — сеть не дёргаем
        self.web = web

    async def estimate_items(self, items: list[ParsedItem]) -> list[Position]:
        """Готовый список продуктов (со скриншота заказа или от модели по фото) → позиции:
        из базы, иначе оценка модели, иначе «досчитать позже». Текст заново не разбираем."""
        limit = asyncio.Semaphore(PARALLEL)

        async def one(it: ParsedItem) -> Position:
            async with limit:
                pos = await self._from_base(it)
                return await self.finish(it, pos if pos is not None else await self._unknown(it))

        return list(await asyncio.gather(*(one(it) for it in items)))

    async def finish(self, it: ParsedItem, pos: Position) -> Position:
        """Вес порции: названные калории → обычная порция владельца → типичная с вилкой."""
        if it.unit == "kcal":
            return self._at_kcal(it, pos)
        if it.amount is None and pos.per100 is not None:
            grams = await self.portion(pos.product)
            if grams:
                own = replace(pos, serving_g=grams)
                return replace(with_grams(own, grams), amount=None, unit=None,
                               qty_text=f"твоя порция ({fmt_num(grams)} г)")
            if pos.low_g is None:
                return with_range(pos)
        return pos

    async def portion(self, product: str) -> float | None:
        cur = await self.db.execute("SELECT grams FROM food_portions WHERE name_norm = ?", (norm(product),))
        row = await cur.fetchone()
        return row[0] if row else None

    @staticmethod
    def _at_kcal(it: ParsedItem, pos: Position) -> Position:
        """Калории названы сразу («шаурма 700 ккал») — берём их, а граммы и БЖУ подгоняем под них."""
        if it.unit != "kcal" or not it.amount or pos.per100 is None or pos.per100.kcal <= 0:
            return pos
        grams = it.amount / pos.per100.kcal * 100
        return replace(with_grams(pos, grams), qty_text=f"≈{fmt_num(round(grams))} г")

    async def _ask_json(self, llm: LLMClient, *args, **kwargs):
        """Вызов модели с жёстким таймаутом: подвисший сервер не блокирует HTTP-ответ."""
        end = _deadline.get()
        wait = LLM_TIMEOUT_SEC if end is None else min(LLM_TIMEOUT_SEC, end - time.monotonic())
        if wait <= 0:
            raise LLMUnavailable("время на ответ вышло")
        try:
            return await asyncio.wait_for(llm.ask_json(*args, **kwargs), timeout=wait)
        except asyncio.TimeoutError as exc:
            log.warning("Модель не ответила за %.0f с", wait)
            raise LLMUnavailable("таймаут ответа модели") from exc

    async def items_from_photo(self, image: bytes) -> list[ParsedItem]:
        """Фото тарелки → продукты с примерным весом (модель с «зрением»). Пусто — еды не видно.
        LLMUnavailable — модель для фото не настроена или недоступна."""
        if self.vision is None:
            raise LLMUnavailable("модель для фото не настроена (LLM_VISION_MODEL)")
        parsed = await self._ask_json(self.vision, PHOTO_PROMPT, "Что на фото и сколько это весит?", LLMParse,
                                      image=image)
        if parsed is None:
            return []
        # На одной тарелке больше 10 блюд не бывает; каждое неизвестное — отдельный запрос к модели
        return [ParsedItem(i.name, i.amount, i.unit) for i in parsed.items][:MAX_PHOTO_ITEMS]

    async def estimate(self, text: str) -> list[Position]:
        """Текст → позиции. Пустой список — в тексте не нашлось ни одного продукта."""
        token = _deadline.set(time.monotonic() + ANSWER_BUDGET_SEC)
        try:
            return await self._estimate(text)
        finally:
            _deadline.reset(token)

    async def _estimate(self, text: str) -> list[Position]:
        items = _join_known(parse_items(text))
        # Быстрый путь — только если каждая позиция нашлась в базе прочно. Слабое совпадение — признак
        # того, что в «позиции» несколько блюд без запятых: «рис котлета салат» находился как «Рис
        # варёный», и котлета с салатом терялись (баг из бота, 14.12.2026) — такое разбирает модель.
        if items and all([await self._strong(it) for it in items]):
            positions = [await self.finish(it, await self._from_base(it)) for it in items]
            if all(p.grams for p in positions):
                return positions  # быстрый путь: всё из базы
        # Список заказа (строка = продукт с весом) разобран надёжно — модель его не переразбирает:
        # иначе «Комплексный обед: плов, салат, хлеб, 495 г» превращался в три позиции по 495 г
        # Названные калории модель тоже не разбирает: такой единицы в её ответе нет
        if self.llm is not None and items and not is_order_list(text) and all(it.unit != "kcal" for it in items):
            try:
                parsed = await self._ask_json(self.llm, PARSE_PROMPT, text, LLMParse)
            except LLMUnavailable as exc:
                log.warning("Модель недоступна при разборе: %s", exc)
                parsed = None
            if parsed is not None and parsed.items:
                items = [ParsedItem(i.name, i.amount, i.unit) for i in parsed.items]
        return await self.estimate_items(items)

    async def _strong(self, it: ParsedItem) -> bool:
        """Модель не нужна: блюдо с готовым составом или прочная находка в базе (каждое слово запроса есть в ней)."""
        if recipe(it.name) is not None:
            return True
        match = await self.base.lookup(it.name)
        return match is not None and not is_weak_match(it.name, match)

    async def _from_base(self, it: ParsedItem) -> Position | None:
        match = await self.base.lookup(it.name)
        # Готовый состав главнее непроверенных цифр старой Мари; продукты самого владельца главнее состава
        own = (match is not None and match.food.source not in UNVERIFIED
               and (match.how == "exact" or set(stems(match.food.name)) == set(stems(it.name))))
        if not own and recipe(it.name) is not None:
            return await self._unknown(it)
        if match is None and it.amount and it.unit in ("g", "ml"):
            simple = ingredient(it.name)
            if simple is not None:
                return build_position(it.name[:1].upper() + it.name[1:], it.amount, it.unit,
                                      Per100(simple.kcal, simple.p, simple.f, simple.c), None, None, "ref", None)
        # Интернет — только для незнакомого или неточно найденного продукта. У точного совпадения
        # сеть не трогаем: ответ остаётся мгновенным, как и раньше.
        if (self.web is not None and self.web.configured and norm(it.name)
                and (match is None or is_weak_match(it.name, match))):
            product = await self._from_web(it.name)
            if product is not None:
                # Сохраняем wording владельца целиком: после «💾 запомнить» в базу попадёт
                # брендированное название, а не безликий продукт из чужого сайта
                name = it.name[:1].upper() + it.name[1:]
                return build_position(name, it.amount, it.unit,
                                      Per100(product.kcal, product.p, product.f, product.c),
                                      None, None, "web", None, product.domain)
        if match is None:
            return None
        f = match.food
        # Неточное совпадение без интернета: «салат крабовый» нашёлся как «Салат» (90 ккал), «отбивная с сыром» — как
        # отбивная. Уточнение меняет калории, поэтому спрашиваем модель; база остаётся на случай, если её нет.
        if is_weak_match(it.name, match):
            pos = await self._unknown(it, f)
            if pos.source in ("ref", "llm"):
                return pos
            if pos.source == "guess":  # прикидка по похожему продукту базы — лучше, чем по всей кухне
                near = Dish(kcal=f.kcal, p=f.p, f=f.f, c=f.c, piece_g=f.piece_g, serving_g=f.serving_g)
                near = with_addons(it.name, near, f.name) or near  # «салат с майонезом» — «Салат» плюс майонез
                return build_position(pos.product, it.amount, it.unit, Per100(near.kcal, near.p, near.f, near.c),
                                      near.piece_g, near.serving_g, "guess", None)
        return build_position(f.name, it.amount, it.unit, Per100(f.kcal, f.p, f.f, f.c), f.piece_g,
                              f.serving_g, "base", f.id)

    async def _from_web(self, name: str) -> WebProduct | None:
        """Tavily → фрагменты → та же модель JSON-ответом → проверенные КБЖУ. Любой сбой → None."""
        if self.web is None or self.llm is None:
            return None
        query = f"{name} калорийность на 100 г белки жиры углеводы"
        evidence = await self.web.search(query)
        if evidence is None:
            return None
        try:
            answer = await self._ask_json(self.llm, WEB_EXTRACT_PROMPT.format(name=name),
                                          web_evidence_text(evidence), WebKBJU)
        except LLMUnavailable as exc:
            log.warning("Модель недоступна при разборе поиска: %s", exc)
            return None
        return validate_web_kbju(answer) if answer is not None else None

    async def _unknown(self, it: ParsedItem, similar: Food | None = None) -> Position:
        """Блюдо по составу или оценка модели. similar — похожий продукт базы: его вес порции берём, если модель веса не знает."""
        name = it.name[:1].upper() + it.name[1:]
        try:
            est = await self.estimate_product(it.name)
        except LLMUnavailable:
            est = None
        if est is None:
            est = guess(it.name)
        name = est.name or name
        piece, serving = est.piece_g, est.serving_g
        if similar is not None and piece is None and serving is None:
            piece, serving = similar.piece_g, similar.serving_g
        pos = build_position(name, it.amount, it.unit, Per100(est.kcal, est.p, est.f, est.c),
                             piece, serving, est.source, None)
        return replace(with_range(pos, est.low_g, est.high_g), note=est.note)

    async def estimate_product(self, name: str) -> Dish | None:
        """Состав блюда от модели, калории из справочника; с кэшем. LLMUnavailable — модели нет."""
        known = recipe(name)
        if known is not None:
            return known
        # «est4» — подсчёт по составу; старые оценки модели «на память» (est3 и раньше) больше не читаются
        key = "est4:" + norm(name)
        fail_key = "fail4:" + norm(name)
        cur = await self.db.execute("SELECT key, value, created_at FROM llm_cache WHERE key IN (?, ?)",
                                    (key, fail_key))
        rows = {r[0]: r for r in await cur.fetchall()}
        if key in rows:
            return Dish.model_validate_json(rows[key][1])
        # Модель уже отвечала на этот продукт негодным — не спрашиваем снова сутки, иначе
        # «досчитать позже» дёргало бы её каждые 5 минут без толку
        if fail_key in rows and utcnow() - from_iso(rows[fail_key][2]) < FAIL_RETRY_AFTER:
            return None
        if self.llm is None:
            raise LLMUnavailable("модель не настроена")
        dish = await self._ask_json(self.llm, dish_prompt(), name, LLMDish)
        est = count_dish(dish) if dish is not None else None
        if est is None:  # состав не получился — модель называет КБЖУ сама, в карточке «неточно»
            rough = await self._ask_json(self.llm, ESTIMATE_PROMPT, name, LLMEstimate)
            est = Dish(**rough.model_dump()) if rough is not None else None
        async with self.lock:
            await self.db.execute(
                "INSERT OR REPLACE INTO llm_cache(key, value, created_at) VALUES (?, ?, ?)",
                (key, est.model_dump_json(), to_iso(utcnow())) if est is not None
                else (fail_key, "null", to_iso(utcnow())))
            await self.db.commit()
        return est
