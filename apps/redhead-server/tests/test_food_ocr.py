"""Фото в учёте еды: разбор текста скриншотов заказа (Ozon) и этикеток.

Тексты tests/data/ozon_ocr_*.txt — настоящий вывод Tesseract (rus+eng, --psm 4) по двум
скриншотам владельца от 03.11.2026; первая строка (строка состояния телефона) заменена временем.
"""
from pathlib import Path

import pytest

from redhead.food.ocr import (LabelValues, extract_receipt_items, extract_store_items, looks_like_label,
                           looks_like_receipt, parse_label)
from redhead.food.parse import ParsedItem

DATA = Path(__file__).parent / "data"


def ocr(name: str) -> str:
    return (DATA / name).read_text(encoding="utf-8")


# ------------------------------------------------------------------ скриншоты заказа

def test_ozon_screenshot_1():
    assert extract_store_items(ocr("ozon_ocr_1.txt")) == [
        ParsedItem("Горячие чебуреки с мясом 2 шт", 160, "g"),
        ParsedItem("Гречотто со сливками, грибами и сыром", 200, "g"),
        ParsedItem("Йогурт питьевой с клубникой и земляникой 1,5%", 870, "g"),
        ParsedItem("Карпаччо из курицы сырокопченое", 100, "g"),
    ]


def test_ozon_screenshot_2_fixes_ocr_noise():
    # «в Напиток» и «‘ г Беляши» — мусор от картинок товаров; «150r» — так OCR прочитал «150г»
    assert extract_store_items(ocr("ozon_ocr_2.txt")) == [
        ParsedItem("Напиток Молочный мир Coffee Вгеак, капучино, 1,3 %", 280, "g"),
        ParsedItem("Беляши жареные 2 шт", 150, "g"),
        ParsedItem("Курица су-вид с соусом песто", 182, "g"),
        ParsedItem("Горячие чебуреки с мясом 2 шт", 160, "g"),
    ]


def test_two_screenshots_merged_without_duplicates():
    # Чебуреки есть на обоих скриншотах — в списке один раз
    items = extract_store_items(ocr("ozon_ocr_1.txt") + "\n" + ocr("ozon_ocr_2.txt"))
    names = [i.name for i in items]
    assert len(names) == 7 and names.count("Горячие чебуреки с мясом 2 шт") == 1


def test_no_products_in_random_text():
    assert extract_store_items("Привет! Как дела?\nВсё хорошо") == []
    assert extract_store_items("") == []


def test_store_items_limited():
    text = "\n".join(f"Продукт номер {i} 100 г, Бренд\nПохожие" for i in range(100))
    assert len(extract_store_items(text)) == 30


# ------------------------------------------------------------------ кассовые чеки

def test_receipt_5ka():
    # tests/data/receipt_5ka_ocr.txt — вывод Tesseract на сервере (rus+eng, --psm 4) по чеку
    # Пятёрочки со скриншота владельца от 05.11.2026. Шапка «КАССОВЫЙ ЧЕК Приход», номера и «[М]»
    # в названия не попадают, «0,9бл» — так OCR прочитал «0,95л», итоги и НДС — не товары
    assert extract_store_items(ocr("receipt_5ka_ocr.txt")) == [
        ParsedItem("П. КАФЕ Салат СЕЛ. ПОД ШУБОЙ", 250, "g"),
        ParsedItem("СКМк. Нект. бэнановый мяк", 950, "ml"),
        ParsedItem("П. КАФЕ Сэмн. р. ЧИК. л. с/ч. ог", 200, "g"),
    ]


def test_receipt_quantity_and_weighted_goods():
    text = """КАССОВЫЙ ЧЕК
1. Йогурт питьевой клубника 270г
Цена * Кол 59.99 * 2 шт. = 119.98
Предмет расчета Товар
2. Бананы весовые
Цена * Кол 89.99 * 0.856 кг = 77.03
Предмет расчета Товар
3. Хлеб Бородинский
нарезка
Цена * Кол 49.99 * 1 шт. = 49.99
Итог 247.00"""
    assert extract_store_items(text) == [
        ParsedItem("Йогурт питьевой клубника", 540, "g"),   # две упаковки по 270 г
        ParsedItem("Бананы весовые", 856, "g"),
        ParsedItem("Хлеб Бородинский нарезка", 1, "pcs"),    # название на двух строках
    ]


# Чек Пятёрочки, скопированный из письма X5 текстом (06.11.2026): реквизиты слиплись в одну строку,
# ИНН поставщика слипся с номером следующего товара. Восстановлен по записям, которые из него
# получились на сервере (обычный разбор сделал из письма 30 «блюд» на 13 000 ккал)
_MAIL = "".join([
    "📎 У вас (1) подарок\n",
    "ООО \"ИКС ДИДЖИТАЛ\"\n",
    "Москва, Вн.тер.г. муниципальный округ Савеловский, Ул. 8 Марта, Д. 10, Стр 14",
    "Дата | Время05.11.2026 | 18:57Место расчетовhttp://delivery.x5-digital.ruИНН9722010808",
    "Смена №854Чек №568КАССОВЫЙ ЧЕКПриход",
    "1.Био Злаки 3% БЗМЖ 130гЦена * Кол48.71 * 1 шт.= 48.71НДС 10%4.43Способ расчетаПолный расчет",
    "Предмет расчетаТоварПризнак агента по предмету расчетаАгентТелефон поставщика+74956628888",
    "Наименование поставщикаООО <Агроторг>ИНН поставщика7825706086",
    "2.Йогурт АктиБио отруби Злаки 2.9% 130гЦена * Кол48.71 * 2 шт.= 97.42НДС 10%8.86",
    "Способ расчетаПолный расчетПредмет расчетаТоварИНН поставщика7825706086",
    "3.Курица терияки с рисом и овощами 300гЦена * Кол208.78 * 1 шт.= 208.78НДС 10%18.98",
    "ИНН поставщика7825706086",
    "4.Бананы весовыеЦена * Кол89.99 * 0.856 кг= 77.03НДС 10%7.00ИНН поставщика7825706086",
    "5.Хлеб БородинскийЦена * Кол49.99 * 1 шт.= 49.99ИНН поставщика7825706086",
    "ИТОГ= 481.21Безналичными481.21",
])


def test_receipt_from_mail_text():
    assert looks_like_receipt(_MAIL)
    assert extract_receipt_items(_MAIL) == [
        ParsedItem("Био Злаки 3% БЗМЖ", 130, "g"),
        ParsedItem("Йогурт АктиБио отруби Злаки 2.9%", 260, "g"),   # две упаковки по 130 г
        ParsedItem("Курица терияки с рисом и овощами", 300, "g"),
        ParsedItem("Бананы весовые", 856, "g"),
        ParsedItem("Хлеб Бородинский", 1, "pcs"),
    ]


def test_receipt_supplier_inn_glued_to_two_digit_number():
    # Товар № 10 после ИНН из 10 цифр и № 2 после ИНН ИП из 12 цифр
    text = ("КАССОВЫЙ ЧЕКПриход9.Сыр 200гЦена * Кол1 * 1 шт.ИНН поставщика782570608610.Молоко 1лЦена * Кол1 * 1 шт."
            "ИНН поставщика77123456789011.Кефир 1лЦена * Кол1 * 1 шт.ИТОГ=3")
    assert [it.name for it in extract_receipt_items(text)] == ["Сыр", "Молоко", "Кефир"]


def _tg_position(num: int, name: str, price: str, subject: str = "Товар") -> str:
    """Позиция чека в виде, как его копируют из приложения магазина в Telegram: номер на своей строке."""
    return "\n".join([
        f"{num}.", name, "Цена * Кол", f"{price} * 1 шт. = {price}", "НДС 10%", "14.94",
        "Способ расчета", "Полный расчет", "Предмет расчета", subject,
        "Признак агента по предмету расчета", "Агент", "Тлф. поставщика", "+74956628888",
        "Наименование поставщика", "ООО <Агроторг>", "ИНН поставщика", "7825706086"])


def test_receipt_number_on_own_line():
    # Чек Пятёрочки 08.11.2026: «1.» отдельной строкой, название ниже; доставка — услуга, не еда
    text = "\n".join([
        _tg_position(1, "Котлета из трески с рисом и овощами Рестория Шеф 250г", "164.37"),
        _tg_position(2, "Квас Вкус & Польза Витаминный нефильтрованный неосветленный 500мл", "99.60"),
        _tg_position(3, "Паста с курицей и соусом песто Пятёрочка Кафе, 220г", "224.13"),
        _tg_position(4, "Доставка, сборка и упаковка", "49.00", subject="Услуга"),
        "Итог", "1592.95", "Наличные", "0.00", "Безналичные", "1592.95",
    ])
    assert looks_like_receipt(text)
    assert extract_receipt_items(text) == [
        ParsedItem("Котлета из трески с рисом и овощами Рестория Шеф", 250, "g"),
        ParsedItem("Квас Вкус & Польза Витаминный нефильтрованный неосветленный", 500, "ml"),
        ParsedItem("Паста с курицей и соусом песто Пятёрочка Кафе", 220, "g"),
    ]
    # Чек прислан вместе с прошлым ответом бота: «кассовый чек» под итогами — не шапка
    reply = "\n[08.11.2026 16:22] Ginger: Похоже на кассовый чек, но товаров в нём не нашла."
    assert len(extract_receipt_items(text + reply)) == 3
    # …и с подписью Telegram перед первым номером
    assert len(extract_receipt_items("[08.11.2026 16:22] Имя: " + text + reply)) == 3


def test_ozon_not_taken_for_receipt():
    assert not looks_like_receipt(ocr("ozon_ocr_1.txt"))
    assert looks_like_receipt(ocr("receipt_5ka_ocr.txt"))


# ------------------------------------------------------------------ этикетки

LABEL_1 = """Состав: молоко нормализованное, закваска.
Пищевая ценность в 100 г продукта: белки — 3,0 г, жиры — 2,5 г, углеводы — 4,0 г.
Энергетическая ценность (калорийность) — 53 ккал / 222 кДж."""

LABEL_2 = """ПИЩЕВАЯ ЦЕННОСТЬ НА 100 г
Белки, г 12,5
Жиры, г 8
Углеводы, г 30,2
Энергетическая ценность 1050 кДж / 251 ккал"""

LABEL_NO_KCAL = "Пищевая ценность на 100 г: белки 10 г, жиры 5 г, углеводы 20 г"


@pytest.mark.parametrize("text,expected", [
    (LABEL_1, LabelValues(53, 3.0, 2.5, 4.0)),
    (LABEL_2, LabelValues(251, 12.5, 8, 30.2)),
    # Ккал нет — считаем по формуле 4·Б + 9·Ж + 4·У
    (LABEL_NO_KCAL, LabelValues(165, 10, 5, 20)),
])
def test_parse_label(text, expected):
    assert looks_like_label(text)
    assert parse_label(text) == expected


def test_label_kj_not_taken_as_kcal():
    # 1050 — килоджоули, не калории
    assert parse_label(LABEL_2).kcal == 251


def test_not_a_label():
    assert not looks_like_label(ocr("ozon_ocr_1.txt"))
    assert parse_label("Белки — много, жиры — мало") is None


def test_label_values_out_of_range_rejected():
    # Белков больше 100 г на 100 г не бывает — это ошибка распознавания
    assert parse_label("Белки 150 г, жиры 5 г, углеводы 20 г, 300 ккал") is None


def test_label_inconsistent_kcal_flagged():
    v = parse_label("Белки 10 г, жиры 5 г, углеводы 20 г. Энергетическая ценность 900 ккал")
    assert v is not None and v.suspicious  # 4·10 + 9·5 + 4·20 = 165, а не 900
    assert not parse_label(LABEL_1).suspicious


# ------------------------------------------------------------------ проверка картинки перед OCR
import struct  # noqa: E402

from redhead.food.ocr import OCRUnavailable, check_image, image_size  # noqa: E402


def _png(w, h):
    return b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + struct.pack(">II", w, h) + b"\x08\x02\x00\x00\x00"


def _jpeg(w, h):
    # SOI, APP0 (длина 16), SOF0: длина, точность, высота, ширина
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00" + b"\x00" * 9
    return b"\xff\xd8" + app0 + b"\xff\xc0" + struct.pack(">HBHH", 17, 8, h, w) + b"\x00" * 12


def test_image_size_png_and_jpeg():
    assert image_size(_png(1080, 2400)) == (1080, 2400)
    assert image_size(_jpeg(1280, 960)) == (1280, 960)
    assert image_size(b"GIF89a....") is None


@pytest.mark.parametrize("data", [_png(30000, 30000), _png(0, 10), b"GIF89a", b""])
def test_bad_images_rejected(data):
    with pytest.raises(OCRUnavailable):
        check_image(data)
