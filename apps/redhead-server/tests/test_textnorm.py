"""Поведение нормализации текста для поиска продуктов."""
from redhead.food.textnorm import norm, stem, stems


def test_norm_lowercases_and_keeps_only_words_and_digits():
    assert norm("Салат «Цезарь» (столовая)!") == "салат цезарь столовая"
    assert norm("привет-мир, 15%!") == "привет мир 15"


def test_norm_replaces_yo():
    assert norm("ЁЖИК ёлка") == "ежик елка"
    assert norm("ё") == "е"


def test_stem_cuts_longest_endings():
    assert stem("гречку") == "гречк"
    assert stem("гречка") == "гречк"
    assert stem("гречки") == "гречк"
    assert stem("гречкой") == "гречк"
    assert stem("яйца") == "яйц"
    assert stem("яйцо") == "яйц"
    assert stem("молоко") == "молок"
    assert stem("молока") == "молок"


def test_stem_keeps_short_bases_and_unknown_words():
    assert stem("йогурт") == "йогурт"
    assert stem("йогурты") == "йогурт"
    assert stem("abc") == "abc"


def test_stems_drops_stopwords_and_keeps_order():
    assert stems("Суп с курицей и гречкой") == ["суп", "куриц", "гречк"]
    assert stems("2 яйца и гречка 150 г") == ["2", "яйц", "гречк", "150", "г"]
