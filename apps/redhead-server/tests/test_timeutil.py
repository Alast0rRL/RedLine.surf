import pytest

from redhead.timeutil import parse_date_ru, parse_tz


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("Europe/Moscow", "Europe/Moscow"),
        ("+3", "Etc/GMT-3"),
        ("UTC+5", "Etc/GMT-5"),
        ("-4", "Etc/GMT+4"),
        ("+05:00", "Etc/GMT-5"),
        ("+0", "UTC"),
    ],
)
def test_parse_tz_ok(raw, expected):
    assert parse_tz(raw) == expected


@pytest.mark.parametrize("raw", ["", "Марс/Олимп", "+15", "abc", "../../etc/passwd"])
def test_parse_tz_bad(raw):
    with pytest.raises(ValueError):
        parse_tz(raw)


def test_parse_date_ru():
    assert parse_date_ru("31.10.2026").isoformat() == "2026-10-31"
    with pytest.raises(ValueError):
        parse_date_ru("2026-10-31")
