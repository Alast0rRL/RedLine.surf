"""Ядро учёта еды: округление, нормы, разбор текста, поиск в базе (SPEC 7.3, 13)."""
import pytest

from redhead.food.base import FoodBase, seed_foods
from redhead.food.calc import Profile, bmr_mifflin, daily_norms, fmt_num, for_grams, round_half_up
from redhead.food.estimate import resolve_grams
from redhead.food.parse import ParsedItem, parse_items, parse_water, strip_trigger


# ------------------------------------------------------------------ округление и расчёт

@pytest.mark.parametrize("value,digits,expected", [
    (2.5, 0, 3), (3.5, 0, 4), (0.15, 1, 0.2), (0.25, 1, 0.3), (-0.5, 0, -1), (12.34, 1, 12.3)])
def test_round_half_up(value, digits, expected):
    # Встроенный round(2.5) == 2 («банковское»), нам нужно 3, как в add_food.py
    assert round_half_up(value, digits) == expected


def test_for_grams_rounds_each_value():
    # Гречка варёная: 110 ккал, 4.2/1.1/21 на 100 г; 150 г → 165 ккал, 6.3/1.65→1.7/31.5
    n = for_grams(110, 4.2, 1.1, 21, 150)
    assert (n.kcal, n.p, n.f, n.c) == (165, 6.3, 1.7, 31.5)


def test_sum_has_no_float_noise():
    a = for_grams(100, 0.1, 0.1, 0.1, 100)
    b = for_grams(100, 0.2, 0.2, 0.2, 100)
    assert (a + b).p == 0.3


def test_norms_mifflin_like_v1():
    # Пример из докстринга v1 (app/engine.py): мужчина 70 кг, 175 см, 30 лет, PAL 1,2, дефицит 20 %.
    # В докстринге v1 итог «1357» — арифметическая ошибка; по той же формуле выходит 1583.
    assert bmr_mifflin("m", 70, 175, 30) == pytest.approx(1648.75)
    n = daily_norms(Profile("m", 30, 175, 70, 1.2, 20, 1.6, 0.9))
    assert n.kcal == 1583  # 1648.75 × 1.2 × 0.8 = 1582.8
    assert n.p == 112.0 and n.f == 63.0
    # Углеводы — остаток: (1583 − 4·112 − 9·63) / 4 = 142
    assert n.c == 142.0


def test_norms_female_and_no_negative_carbs():
    assert bmr_mifflin("f", 60, 165, 40) == pytest.approx(1270.25)
    n = daily_norms(Profile("f", 40, 165, 60, 1.0, 40, 3.0, 2.0))
    assert n.c == 0.0


def test_fmt_num():
    assert fmt_num(12.0) == "12" and fmt_num(12.5) == "12,5" and fmt_num(165) == "165"


# ------------------------------------------------------------------ разбор текста

def test_parse_acceptance_phrase():
    # Фраза из критерия приёмки этапа 2 (SPEC 6)
    assert parse_items("хочу 2 яйца и гречку 150 г") == [
        ParsedItem("яйца", 2.0, None), ParsedItem("гречку", 150.0, "g")]


@pytest.mark.parametrize("text,expected", [
    ("гречка 0,2 кг", [ParsedItem("гречка", 200.0, "g")]),
    ("рис 150, курица 100", [ParsedItem("рис", 150.0, None), ParsedItem("курица", 100.0, None)]),
    ("Съел 200г курицы + хлеб", [ParsedItem("курицы", 200.0, "g"), ParsedItem("хлеб", None, None)]),
    ("две сосиски и пол литра молока", [ParsedItem("сосиски", 2.0, None), ParsedItem("молока", 500.0, "ml")]),
    ("пиццу 3 шт", [ParsedItem("пиццу", 3.0, "pcs")]),
    ("", []),
])
def test_parse_items(text, expected):
    assert parse_items(text) == expected


def test_parse_period_separator():
    # Точка после продукта тоже разделяет позиции.
    assert [i.name for i in parse_items("Гречка. Отбивная. Семечки")] == ["Гречка", "Отбивная", "Семечки"]
    # Точка внутри числа — не разделитель.
    assert parse_items("кефир 0.5 л") == [ParsedItem("кефир", 500.0, "ml")]
    # Сокращение/единица в конце строки — не отрезает название.
    assert parse_items("рис 200 г.") == [ParsedItem("рис", 200.0, "g")]


@pytest.mark.parametrize("text,expected", [
    # Без запятых и «и»: каждое новое число начинает новую позицию (жалоба владельца 01.11.2026)
    ("2 жареных яйца 4 сосиски 2 кусочка омлета с сыром в лаваше", [
        ParsedItem("жареных яйца", 2.0, None), ParsedItem("сосиски", 4.0, None),
        ParsedItem("омлета с сыром в лаваше", 2.0, "pcs")]),
    ("гречка 150 г 2 яйца", [ParsedItem("гречка", 150.0, "g"), ParsedItem("яйца", 2.0, None)]),
    ("курица 200 г рис 150 г", [ParsedItem("курица", 200.0, "g"), ParsedItem("рис", 150.0, "g")]),
    ("хлеб 1 кусок", [ParsedItem("хлеб", 1.0, "pcs")]),
])
def test_parse_without_separators(text, expected):
    assert parse_items(text) == expected


def test_parse_limits():
    items = parse_items("хочу " + ", ".join(f"продукт{i} 100 г" for i in range(100)))
    assert len(items) == 30
    assert len(parse_items("я" * 5000)[0].name) == 100
    assert parse_items("гречка 999999 г") == [ParsedItem("гречка", None, None)]  # опечатка — без количества


def test_unit_letter_does_not_eat_word():
    # «г» — единица только целым словом: «гречка» не превращается в «речка»
    assert parse_items("2 гречки")[0].name == "гречки"


def test_triggers():
    assert strip_trigger("Хочу пиццу") == ("пиццу", "хочу")
    assert strip_trigger("съела: банан") == ("банан", "съела")
    assert strip_trigger("хочушка")[1] is None  # слово целиком
    assert strip_trigger("просто текст")[1] is None


@pytest.mark.parametrize("text,ml", [
    ("выпил 300", 300), ("Выпила 250 мл", 250), ("выпил 0,5 л", 500), ("выпил 300 мл воды", 300),
    ("выпил кефир", None), ("выпил 99999", None), ("хочу 300", None),
    # просто объём с единицей — тоже вода (Redline, 09.12.2026); без единицы или в граммах — нет
    ("250мл", 250), ("250 мл", 250), ("0,5 л", 500), ("300 мл воды", 300), ("250", None), ("250 г", None)])
def test_parse_water(text, ml):
    assert parse_water(text) == ml


@pytest.mark.parametrize("args,expected", [
    ((150, "g", None, None), (150, "150 г")),
    ((300, "ml", None, None), (300, "300 мл")),
    ((2, None, 55, None), (110, "2 шт (110 г)")),        # «2 яйца»: число без единицы у штучного
    ((2, "pcs", None, None), (None, "2 шт")),            # ни веса штуки, ни порции — граммов нет
    ((2, "pcs", None, 200), (400, "2 шт (400 г)")),      # «2 капучино»: штука = обычная порция
    ((2, "pcs", 100, 150), (200, "2 шт (200 г)")),       # вес штуки важнее порции
    ((150, None, None, None), (150, "150 г")),           # «рис 150» — граммы
    ((3, None, None, None), (None, "3 шт")),             # маленькое число без единицы — штуки
    ((None, None, None, 200), (200, "1 порция (200 г)")),  # «кофе» — обычная порция
    ((None, None, 80, None), (80, "1 шт (80 г)")),
    ((None, None, None, None), (None, "?")),
])
def test_resolve_grams(args, expected):
    assert resolve_grams(*args) == expected


# ------------------------------------------------------------------ база продуктов

@pytest.fixture
async def base(db):
    assert await seed_foods(db) > 150
    return FoodBase(db)


async def test_seed_only_once(db, base):
    assert await seed_foods(db) == 0


@pytest.mark.parametrize("query,name", [
    ("гречку", "Гречка варёная"),        # частичное по основе слова, самый частый вариант
    ("яйца", "Яйцо"),                     # из v1, со штучным весом
    ("сосиску", "Сосиски"),
    ("масло", "Масло сливочное"),         # главное слово важнее: не «Кускус с маслом»
    ("масло растительное", "Масло растительное"),
    ("картошку", "Картошка жареная"),     # не «Вареники с картошкой»
    ("шоколадку", "Шоколад"),             # синоним «шоколад»
    ("тушёнку", "Мясо тушеное"),          # синоним «тушен»
    ("Гречка Варёная", "Гречка варёная"),  # точное, без регистра и с ё
    # Овсянка по умолчанию — на молоке (решение владельца 05.11.2026), на воде — только если написано
    ("овсянку", "Овсянка на молоке"),
    ("овсянки на молоке", "Овсянка на молоке"),
    ("овсяная каша", "Овсянка на молоке"),
    ("овсянка на воде", "Овсянка на воде"),
    ("овсянку на воде", "Овсянка на воде"),
    # Рисовая каша на молоке — не «Рис варёный» (проверка владельцем 07.11.2026)
    ("рисовая каша на молоке", "Рисовая каша на молоке"),
    ("рис на молоке", "Рисовая каша на молоке"),
    ("рисовая молочная каша", "Рисовая каша на молоке"),
    ("рисовая каша", "Рисовая каша на молоке"),  # «каша» без уточнения — молочная, как овсянка
    ("рис", "Рис варёный"),                      # просто «рис» — варёный
])
async def test_lookup(base, query, name):
    m = await base.lookup(query)
    assert m is not None and m.food.name == name


async def test_oatmeal_migration_on_filled_base(db, base):
    """Миграция 0008 на уже заполненной базе (как на сервере): добавляет «Овсянку на молоке»
    и переносит на неё синоним «овсян». Состояние до миграции воспроизводим руками."""
    from redhead.db.migrate import MIGRATIONS_DIR, _split_statements
    await db.execute("UPDATE food_synonyms SET food_id = (SELECT id FROM foods WHERE name = 'Овсянка на воде') "
                     "WHERE synonym = 'овсян'")
    await db.execute("DELETE FROM foods WHERE name = 'Овсянка на молоке'")
    await db.commit()
    sql = (MIGRATIONS_DIR / "0008_oatmeal_milk.sql").read_text(encoding="utf-8")
    for stmt in _split_statements(sql):
        await db.execute(stmt)
    await db.commit()
    from redhead.food.base import apply_typical_weights
    await apply_typical_weights(db)
    fresh = FoodBase(db)
    milk = (await fresh.lookup("овсянки")).food
    assert milk.name == "Овсянка на молоке" and milk.kcal == 102 and milk.serving_g == 250
    assert (await fresh.lookup("овсянка на воде")).food.name == "Овсянка на воде"


async def test_rice_porridge_migration_on_filled_base(db, base):
    """Миграция 0009 на уже заполненной базе (как на сервере): добавляет «Рисовую кашу на молоке»
    с синонимами. Состояние до миграции воспроизводим руками; повторный запуск ничего не ломает."""
    from redhead.db.migrate import MIGRATIONS_DIR, _split_statements
    await db.execute("DELETE FROM food_synonyms WHERE food_id = "
                     "(SELECT id FROM foods WHERE name = 'Рисовая каша на молоке')")
    await db.execute("DELETE FROM foods WHERE name = 'Рисовая каша на молоке'")
    await db.commit()
    assert (await FoodBase(db).lookup("рисовая каша на молоке")).food.name == "Рис варёный"  # как было
    sql = (MIGRATIONS_DIR / "0009_rice_porridge_milk.sql").read_text(encoding="utf-8")
    for _ in range(2):
        for stmt in _split_statements(sql):
            await db.execute(stmt)
        await db.commit()
    from redhead.food.base import apply_typical_weights
    await apply_typical_weights(db)
    fresh = FoodBase(db)
    milk = (await fresh.lookup("рисовую кашу на молоке")).food
    assert milk.name == "Рисовая каша на молоке" and milk.kcal == 94 and milk.serving_g == 250
    assert (await fresh.lookup("рис на молоке")).food.name == "Рисовая каша на молоке"
    assert (await fresh.lookup("рис")).food.name == "Рис варёный"


async def test_lookup_unknown(base):
    assert await base.lookup("квазиметеорит") is None
    assert await base.lookup("") is None


async def test_egg_has_piece_weight(base):
    assert (await base.lookup("яйцо")).food.piece_g == 55


async def test_typical_weights_fill_only_empty(db, base):
    """Типичный вес дописывается только в пустое: вес из v1 и продукты владельца не меняются."""
    from redhead.food.base import apply_typical_weights
    assert (await base.lookup("омлет")).food.piece_g == 75      # был пустой — взят типичный
    assert (await base.lookup("сосиски")).food.piece_g == 50    # был в v1 — не тронут
    assert await apply_typical_weights(db) == 0                 # повторный запуск ничего не меняет
    # Владелец сам задал вес — следующий запуск его не перетирает
    await db.execute("UPDATE foods SET piece_g = 90 WHERE name = 'Омлет'")
    await db.execute("UPDATE foods SET serving_g = NULL, source = 'user' WHERE name = 'Плов'")
    await db.commit()
    await apply_typical_weights(db)
    rows = dict(await db.execute_fetchall("SELECT name, coalesce(piece_g, serving_g) FROM foods "
                                          "WHERE name IN ('Омлет', 'Плов')"))
    assert rows == {"Омлет": 90, "Плов": None}


async def test_remember_new_and_update(db, base):
    f = await base.remember("Боул с тофу", 150, 8, 6, 15, serving_g=300)
    assert f.source == "user" and (await base.lookup("боул с тофу")).food.id == f.id
    f2 = await base.remember("боул с ТОФУ", 160, 8, 6, 15)
    assert f2.id == f.id and f2.kcal == 160 and f2.serving_g == 300


# --- Списки из магазина (заказ Ozon fresh и т. п.), пример владельца 01.11.2026 ---
OZON_LIST = """хочу Салат Сельдь под шубой 250 г, Creative Kitchen
Оладушки домашние 260 г, Мираторг
Лазанья мясная 310 г, Ozon fresh
Карпаччо из курицы сырокопченое 100 г, Ozon fresh
Напиток Молочный мир Coffee Break, капучино, 1,3 %, 280 г
369 ₽
Комплексный обед: плов куриный, салат витаминный, хлеб, 495 г, Домашний очаг
1
159 ₽
Филе куриной грудки варено-копченое 100 г, Ozon fresh
299 ₽
Омлет с овощами и сыром Фета 220 г, Ozon Fresh
379 ₽
Комплексный обед: домашняя котлета с картофельным пюре, витаминный салат, хлеб 445 г, Домашний очаг"""


def test_store_list_one_line_one_product_brand_and_prices_dropped():
    assert parse_items(OZON_LIST) == [
        ParsedItem("Салат Сельдь под шубой", 250, "g"),
        ParsedItem("Оладушки домашние", 260, "g"),
        ParsedItem("Лазанья мясная", 310, "g"),
        ParsedItem("Карпаччо из курицы сырокопченое", 100, "g"),
        ParsedItem("Напиток Молочный мир Coffee Break, капучино, 1,3 %", 280, "g"),
        ParsedItem("Комплексный обед: плов куриный, салат витаминный, хлеб", 495, "g"),
        ParsedItem("Филе куриной грудки варено-копченое", 100, "g"),
        ParsedItem("Омлет с овощами и сыром Фета", 220, "g"),
        ParsedItem("Комплексный обед: домашняя котлета с картофельным пюре, витаминный салат, хлеб", 445, "g"),
    ]


def test_store_list_count_line_multiplies_previous_pack():
    text = "Йогурт греческий 140 г, Ozon fresh\n2\n89 ₽\nСок яблочный 1 л, Добрый\n119 ₽"
    assert parse_items(text) == [ParsedItem("Йогурт греческий", 280, "g"), ParsedItem("Сок яблочный", 1000, "ml")]


def test_store_list_without_prices_detected_by_brand_tails():
    text = "Сырники 300 г, Мираторг\nПельмени 0,8 кг, Сибирская коллекция"
    assert parse_items(text) == [ParsedItem("Сырники", 300, "g"), ParsedItem("Пельмени", 800, "g")]


def test_price_and_percent_never_become_products():
    names = [i.name for i in parse_items("хочу кефир 2,5 % 200 мл 89 ₽")]
    assert names == ["кефир 2,5 %"] or names == ["кефир"]
    assert all("₽" not in n and n != "%" for n in names)


def test_ordinary_multiline_text_still_split_as_before():
    # Обычный текст по строкам (без цен и брендов) делится как раньше
    assert parse_items("гречка 150 г\n2 яйца") == [ParsedItem("гречка", 150, "g"), ParsedItem("яйца", 2, None)]


@pytest.mark.parametrize("query", [
    "Лазанья мясная", "Оладушки домашние", "Карпаччо из курицы сырокопченое",
    "Напиток Молочный мир Coffee Break, капучино, 1,3 %",
    "Комплексный обед: домашняя котлета с картофельным пюре, витаминный салат, хлеб",
])
async def test_synonym_of_side_word_does_not_match(base, query):
    """Синоним по второстепенному слову («мясная» → «Мясо») давал чужие цифры с пометкой «из базы».
    Такие блюда должна оценить модель (или «досчитать позже»), а не подставить случайный продукт."""
    m = await base.lookup(query)
    assert m is None or m.how != "synonym", (query, m.food.name)


async def test_synonym_on_head_word_still_works(base):
    m = await base.lookup("курица жареная")
    assert m is not None and "Кури" in m.food.name


@pytest.mark.parametrize("query", [
    "Комплексный обед: домашняя котлета с картофельным пюре, витаминный салат, хлеб",
    "Комплексный обед: плов куриный, салат витаминный, хлеб",
])
async def test_composite_meal_not_matched_by_one_component(base, query):
    """Обед из нескольких блюд нельзя считать одним компонентом (445 г «пюре» вместо котлеты с пюре)."""
    assert await base.lookup(query) is None


async def test_close_name_with_extra_words_still_found(base):
    # Большая часть слов совпадает — это тот же продукт
    m = await base.lookup("Филе куриной грудки варено-копченое")
    assert m is not None and m.food.name == "Куриная грудка вареная"


# ------------------------------------------------------------------ список заказа (проверка владельцем 01.11.2026)

OZON_ORDER = """Салат Сельдь под шубой 250 г, Creative Kitchen
Оладушки домашние 260 г, Мираторг
Напиток Молочный мир Coffee Break, капучино, 1,3 %, 280 г
369 ₽
Комплексный обед: плов куриный, салат витаминный, хлеб, 495 г, Домашний очаг
1
159 ₽
Омлет с овощами и сыром Фета 220 г, Ozon Fresh
гречка 150 г, 2 яйца"""


def test_parse_order_list_line_per_product():
    """Строка = продукт: цены и количество в корзине пропускаются, бренд после веса убирается,
    запятые внутри названия не делят позицию. Строка без веса — обычный разбор."""
    assert parse_items(OZON_ORDER) == [
        ParsedItem("Салат Сельдь под шубой", 250, "g"),
        ParsedItem("Оладушки домашние", 260, "g"),
        ParsedItem("Напиток Молочный мир Coffee Break, капучино, 1,3 %", 280, "g"),
        ParsedItem("Комплексный обед: плов куриный, салат витаминный, хлеб", 495, "g"),
        ParsedItem("Омлет с овощами и сыром Фета", 220, "g"),
        ParsedItem("гречка", 150, "g"),
        ParsedItem("яйца", 2, None),
    ]


def test_parse_single_line_unchanged():
    assert [i.name for i in parse_items("хочу гречку 150 г, салат и хлеб")] == ["гречку", "салат", "хлеб"]
    assert [i.name for i in parse_items("хочу\nбанан")] == ["банан"]   # одна строка после сигнала


@pytest.mark.parametrize("query,name", [
    ("Селедка под шубой", "Салат «Сельдь под шубой» (Creative Kitchen)"),
    ("шуба", "Салат «Сельдь под шубой» (Creative Kitchen)"),
    ("селедка", "Сельдь"),
    ("Салат Сельдь под шубой", "Салат «Сельдь под шубой» (Creative Kitchen)"),
])
async def test_lookup_herring(base, query, name):
    assert (await base.lookup(query)).food.name == name


@pytest.mark.parametrize("query", [
    "Лазанья мясная", "Оладушки домашние", "Карпаччо из курицы сырокопченое",
    "Комплексный обед: плов куриный, салат витаминный, хлеб",
    "Комплексный обед: домашняя котлета с картофельным пюре, витаминный салат, хлеб",
    "Напиток Молочный мир Coffee Break, капучино, 1,3 %",
])
async def test_no_false_match_for_ready_meals(base, query):
    """Готовое блюдо не подменяется продуктом по второстепенному слову — его оценит модель."""
    assert await base.lookup(query) is None


async def test_migration_adds_herring_synonyms_to_existing_base(tmp_path):
    """Уже заполненная база (как на сервере) получает синонимы миграцией 0005."""
    from redhead.db.connection import open_db
    from redhead.db.migrate import _split_statements, list_migrations
    db = await open_db(tmp_path / "m.db")
    try:
        await seed_foods(db)
        await db.execute("DELETE FROM food_synonyms WHERE synonym IN ('шуб', 'сельд шуб', 'селедк шуб', 'селедк')")
        await db.commit()
        # Как будто 0005 ещё не применялась: прогоняем только её (а не все миграции после 4 —
        # более новые создают таблицы, которые уже есть)
        path = dict(list_migrations())[5]
        for stmt in _split_statements(path.read_text(encoding="utf-8")):
            await db.execute(stmt)
        await db.commit()
        rows = await db.execute_fetchall("SELECT synonym FROM food_synonyms WHERE synonym LIKE 'селедк%'")
        assert sorted(r[0] for r in rows) == ["селедк", "селедк шуб"]
    finally:
        await db.close()
