"""Тесты имён файлов заметок и вложений (redhead.inbox.naming)."""
from __future__ import annotations

from datetime import datetime

import pytest

from redhead.inbox.naming import (
    KIND_TITLES,
    SUBFOLDERS,
    attachment_file_name,
    note_file_name,
    note_title,
    sanitize_component,
    subfolder_for,
    with_counter,
)

DT = datetime(2026, 10, 31, 14, 5, 7, 123456)


# --- sanitize_component -------------------------------------------------------


def test_forbidden_chars_replaced():
    raw = 'a\\b/c:d*e?f"g<h>i|j[k]l#m^n'
    assert sanitize_component(raw, 100, "x") == "a_b_c_d_e_f_g_h_i_j_k_l_m_n"


def test_control_chars_replaced():
    assert sanitize_component("a\x00b\x1fc\x7fd", 100, "x") == "a_b_c_d"


@pytest.mark.parametrize("raw", [".", "..", "...", "", "   ", ". .", "\n\t"])
def test_dots_and_empty_give_fallback(raw):
    assert sanitize_component(raw, 100, "fb") == "fb"


def test_hidden_file_leading_dot():
    assert sanitize_component(".hidden", 100, "x") == "_hidden"


def test_trailing_dots_and_spaces_removed():
    assert sanitize_component("name. . ", 100, "x") == "name"


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("CON", "_CON"),
        ("con", "_con"),
        ("con.txt", "_con.txt"),
        ("COM1", "_COM1"),
        ("lpt9", "_lpt9"),
        ("Nul.tar.gz", "_Nul.tar.gz"),
        ("CONSOLE", "CONSOLE"),
        ("COM10", "COM10"),
    ],
)
def test_windows_reserved_names(raw, expected):
    assert sanitize_component(raw, 100, "x") == expected


def test_length_limit_and_trailing_after_cut():
    assert sanitize_component("abcdefghij", 5, "x") == "abcde"
    # После обрезки остался хвостовой пробел/точка — убираются
    assert sanitize_component("abcd. efgh", 5, "x") == "abcd"


def test_newlines_and_spaces_collapsed():
    assert sanitize_component("  a\nb\r\n\tc   d  ", 100, "x") == "a b c d"


def test_cyrillic_and_emoji_kept():
    assert sanitize_component("Привет 😀 мир", 100, "x") == "Привет 😀 мир"


# --- note_title ---------------------------------------------------------------


def test_note_title_first_30_chars():
    text = "Купить молоко\nи хлеб, и ещё очень много всего"
    title = note_title(text, "text")
    assert title == "Купить молоко и хлеб, и ещё оч"
    assert len(title) <= 30


def test_note_title_trailing_space_after_cut():
    # 30-й символ — пробел: после обрезки он убирается
    text = "a" * 29 + " bbb"
    assert note_title(text, "text") == "a" * 29


@pytest.mark.parametrize(
    "text,kind,expected",
    [
        (None, "photo", "Фото"),
        ("", "voice", "Голосовое"),
        ("   \n ", "video", "Видео"),
        ("..", "document", "Документ"),
        (None, "unknown_kind", "Сообщение"),
        (None, "album", "Альбом"),
    ],
)
def test_note_title_fallback_by_kind(text, kind, expected):
    assert note_title(text, kind) == expected


def test_kind_titles_complete():
    for kind in (
        "text", "photo", "video", "voice", "audio", "document", "sticker",
        "animation", "video_note", "location", "venue", "contact", "album", "other",
    ):
        assert kind in KIND_TITLES


# --- note_file_name / with_counter -------------------------------------------


def test_note_file_name_format():
    assert note_file_name("Купить молоко", DT) == "Купить молоко - 31.10.26.md"


def test_with_counter():
    name = "X - 31.10.26.md"
    assert with_counter(name, 1) == name
    assert with_counter(name, 2) == "X - 31.10.26 (2).md"
    assert with_counter("noext", 3) == "noext (3)"


# --- attachment_file_name -----------------------------------------------------


def test_attachment_file_name_format():
    assert attachment_file_name("photo", "JPG", DT) == "photo - 20261031140507123.jpg"


def test_attachment_unsafe_ext_and_base():
    name = attachment_file_name("../../etc/passwd", "../../x", DT)
    assert name == "_._.._etc_passwd - 20261031140507123.x"
    assert "/" not in name and "\\" not in name


@pytest.mark.parametrize(
    "ext,expected",
    [("", "bin"), ("...", "bin"), ("verylongextension", "verylongex"), ("Mp4", "mp4")],
)
def test_attachment_ext_cleanup(ext, expected):
    assert attachment_file_name("a", ext, DT).endswith("." + expected)


def test_attachment_empty_base():
    assert attachment_file_name("", "png", DT).startswith("file - ")


# --- subfolder_for ------------------------------------------------------------


def test_subfolder_for():
    assert subfolder_for("photo") == "photos"
    assert subfolder_for("video_note") == "video_notes"
    assert subfolder_for("whatever") == "documents"
    assert set(SUBFOLDERS) >= {"photo", "video", "voice", "audio", "document",
                               "video_note", "sticker", "animation"}
