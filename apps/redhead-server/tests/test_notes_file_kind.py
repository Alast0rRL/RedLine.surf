"""Вид вложения определяется началом MIME-типа."""
import pytest

from redhead.redline.notes import file_kind


@pytest.mark.parametrize("content_type, expected", [
    ("image/png", "photo"),
    ("image/svg+xml", "photo"),
    ("video/mp4", "video"),
    ("video/quicktime", "video"),
    ("audio/ogg", "audio"),
    ("audio/mpeg", "audio"),
    ("application/pdf", "document"),
    ("text/plain", "document"),
    ("", "document"),
])
def test_file_kind(content_type, expected):
    assert file_kind(content_type) == expected
