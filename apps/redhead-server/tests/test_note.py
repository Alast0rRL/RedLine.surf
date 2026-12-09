"""Сборка заметки для Obsidian: без свойств (frontmatter), вложения, предупреждения."""
from redhead.inbox.note import AttachmentView, build_note

REL = "0. Inbox/Telegram"


def note(texts, atts=()):
    return build_note(list(texts), list(atts), inbox_rel=REL)


def test_text_note_has_no_frontmatter():
    """Решение владельца 01.11.2026: в заметке только тело, никаких свойств."""
    assert note(["Привет мир"]) == "Привет мир\n"


def test_album_embeds_before_text_like_plugin():
    atts = [
        AttachmentView("photo", "photos", f"photo_{i} - 20261031140512000.jpg", "ok", 1000)
        for i in (10, 11, 12)
    ]
    text = note(["Подпись"], atts)
    assert text == (
        f"![[{REL}/photos/photo_10 - 20261031140512000.jpg]]\n"
        f"![[{REL}/photos/photo_11 - 20261031140512000.jpg]]\n"
        f"![[{REL}/photos/photo_12 - 20261031140512000.jpg]]\n\nПодпись\n"
    )


def test_too_large_mark():
    atts = [
        AttachmentView(
            "document", "documents", "big - 1.pdf", "too_large", 35 * 1024 * 1024, "big.pdf"
        )
    ]
    text = note(["", ], atts)
    assert "> ⚠️ Файл «big.pdf» (35,0 МБ) больше лимита (20 МБ)" in text
    assert "![[" not in text


def test_download_failed_mark():
    atts = [AttachmentView("voice", "voice", "voice - 1.ogg", "download_failed", None)]
    text = note([], atts)
    assert "> ⚠️ Файл «voice - 1.ogg» не удалось скачать — оригинал в Telegram." in text


def test_multiple_texts_joined_with_blank_line():
    assert note(["первый", "второй"]) == "первый\n\nвторой\n"


def test_empty_note():
    assert note([], []) == "\n"


def test_filename_markdown_escaped_in_warning():
    atts = [AttachmentView("document", "documents", "x", "too_large", 21 * 1024 * 1024, "a[b]")]
    text = note([], atts)
    assert "«a\\[b\\]»" in text
