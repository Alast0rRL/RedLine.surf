"""Тесты модуля забиралки `picker/daily_block.py`.

Главное требование: раздел бота — «# Показатели» и таблица под ним;
всё вне него не меняется ни на байт (кодировка, BOM, CRLF/LF), а запись в заметку
атомарна. Маркеров нет (SPEC 0.8). Модуль импортируется как `daily_block`: папка
picker/ добавлена в sys.path в conftest.py.
"""
from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

import daily_block
from daily_block import (BUILTIN_TEMPLATE, LEGACY_END, LEGACY_START, DailyNoteError, apply_block,
                         update_daily_note)

# Раздел, как его рендерит сервер: заголовок, пустая строка, таблица (LF, без хвоста)
BLOCK = "# Показатели\n\n| Вода: 0 мл | Ккал: 0 |\n| --- | --- |"
BLOCK2 = "# Показатели\n\n| Вода: 250 мл | Ккал: 171 |\n| --- | --- |\n| Яйцо 2 шт | 171 |"

# Шаблон владельца из хранилища (01.11.2026): в разделе — образец таблицы, сразу за ним чеклист
OWNER_TEMPLATE = (
    "# Показатели\n"
    "\n"
    "| мл  | Ккал  |\n"
    "| --- | ----- |\n"
    "| Еда | число |\n"
    "| Еда | число |\n"
    "# Чеклист ежедневный\n"
    "- [ ] Выспался\n"
    "\n"
    "# Выжимка\n"
    "\n"
    "# Сырой рассказ\n"
)
OWNER_REST = OWNER_TEMPLATE[OWNER_TEMPLATE.index("# Чеклист"):]


def _tmp_leftovers(folder: Path) -> list[Path]:
    """Временные файлы атомарной записи, которые должны быть удалены после любой операции."""
    return list(folder.glob(".mari-*.tmp"))


# ---------------------------------------------------------------- новая заметка


def test_new_note_from_owner_template() -> None:
    """Заметки нет: берётся шаблон владельца, образец таблицы заменяется данными, остальное — как в шаблоне."""
    result = apply_block(None, BLOCK2, OWNER_TEMPLATE).decode("utf-8")
    assert result == BLOCK2 + "\n" + OWNER_REST
    assert "число" not in result  # образец из шаблона не остался


def test_new_note_builtin_template_when_none() -> None:
    """template_text=None (и пустая строка) → встроенный шаблон."""
    for template in (None, ""):
        result = apply_block(None, BLOCK, template).decode("utf-8")
        assert result.startswith(BLOCK + "\n\n# Чеклист ежедневный\n- [ ] Выспался\n")
        assert result.endswith("\n\n# Выжимка\n\n# Сырой рассказ\n")


def test_builtin_template_exact_text() -> None:
    """Встроенный шаблон — образец владельца, без маркеров."""
    assert BUILTIN_TEMPLATE == (
        "# Показатели\n"
        "\n"
        "# Чеклист ежедневный\n"
        "- [ ] Выспался\n"
        "- [ ] Подвигался (потренировался)\n"
        "- [ ] Сделал что-то по учебе\n"
        "\n"
        "# Выжимка\n"
        "\n"
        "# Сырой рассказ\n"
    )
    assert "mari:" not in BUILTIN_TEMPLATE


def test_template_without_section_gets_it_on_top() -> None:
    """Шаблон без «# Показатели» — не ошибка (так случилось 01.11.2026): раздел ставится сверху."""
    result = apply_block(None, BLOCK, "# Выжимка\n").decode("utf-8")
    assert result == BLOCK + "\n\n# Выжимка\n"


def test_crlf_template_keeps_crlf() -> None:
    """Переводы строк новой заметки — как в шаблоне."""
    template = "# Показатели\r\n\r\n# Выжимка\r\n"
    result = apply_block(None, BLOCK, template)
    assert result == (BLOCK.replace("\n", "\r\n") + "\r\n\r\n# Выжимка\r\n").encode()


# ---------------------------------------------------------------- существующая заметка


def test_replace_section_keeps_rest_bytewise() -> None:
    """Замена раздела: всё до «# Показатели» и от следующего заголовка — байт в байт."""
    prefix = "Утро.\n".encode()
    suffix = "# Чеклист ежедневный\n- [x] Выспался\n\n# Сырой рассказ\nхвост без перевода строки".encode()
    original = prefix + "# Показатели\n\n| старое |\n| ещё строка |\n\n".encode() + suffix
    result = apply_block(original, BLOCK2, None)
    # Пустая строка перед следующим заголовком — отступ владельца — сохранена
    assert result == prefix + (BLOCK2 + "\n\n").encode() + suffix


def test_owner_text_under_section_is_kept() -> None:
    """Текст владельца прямо под разделом (не таблица) — не раздел бота: остаётся как был."""
    original = "# Показатели\n| старое |\nмоя мысль без заголовка\n# Выжимка\nмоё\n".encode()
    assert apply_block(original, BLOCK, None) == (BLOCK + "\nмоя мысль без заголовка\n# Выжимка\nмоё\n").encode()
    # Повтор: раздел вставлен над текстом без заголовков — и при следующем обновлении текст цел
    once = apply_block("просто текст\nвторая строка\n".encode(), BLOCK, None)
    assert apply_block(once, BLOCK2, None) == (BLOCK2 + "\n\nпросто текст\nвторая строка\n").encode()


def test_section_till_end_of_file() -> None:
    """Раздел последний в файле: заменяется до конца, отсутствие финального перевода строки сохраняется."""
    assert apply_block("моё\n# Показатели\n| старое |".encode(), BLOCK, None) == ("моё\n" + BLOCK).encode()
    assert apply_block("# Показатели\n| старое |\n".encode(), BLOCK, None) == (BLOCK + "\n").encode()


def test_block_is_normalized() -> None:
    """Ведущие/хвостовые пустые строки блока и CRLF внутри блока нормализуются."""
    original = "# Показатели\n".encode()
    result = apply_block(original, "\n\n# Показатели\r\nстрока\n\n", None)
    assert result == "# Показатели\nстрока\n".encode()


def test_no_section_inserts_on_top() -> None:
    """Раздела нет: он вставляется сверху, текст владельца сохраняется байт в байт."""
    owner = "Мой текст\n\nвторой абзац без перевода строки".encode()
    result = apply_block(owner, BLOCK, None)
    assert result == (BLOCK + "\n\n").encode() + owner


def test_empty_file_gets_block() -> None:
    """Пустой файл (0 байт) — частный случай «раздела нет»."""
    assert apply_block(b"", BLOCK, None) == (BLOCK + "\n").encode()


def test_legacy_markers_converted() -> None:
    """Заметка времён маркеров: старый блок вместе с маркерами заменяется разделом, остальное не трогается."""
    tail = "\n# Выжимка\nмоё\n"
    original = f"{LEGACY_START}\n# Мари\n_служебная строка_\n| старое |\n{LEGACY_END}\n{tail}".encode()
    result = apply_block(original, BLOCK, None)
    assert result == (BLOCK + "\n" + tail).encode()
    assert apply_block(result, BLOCK, None) == result  # дальше обновляется как обычный раздел


def test_crlf_note_stays_crlf() -> None:
    """CRLF-заметка остаётся CRLF целиком: одиночных \\n не появляется."""
    for original in (
        "Текст\r\nещё\r\n".encode(),  # без раздела
        "# Показатели\r\n| старое |\r\n\r\n# Выжимка\r\n".encode(),  # с разделом
    ):
        result = apply_block(original, BLOCK2, None)
        assert b"\n" not in result.replace(b"\r\n", b"")
        assert BLOCK2.replace("\n", "\r\n").encode() in result


def test_bom_preserved() -> None:
    """BOM в начале файла сохраняется (и с разделом, и без)."""
    bom = b"\xef\xbb\xbf"
    with_section = bom + "# Показатели\n| старое |\n# Выжимка\n".encode()
    assert apply_block(with_section, BLOCK, None) == bom + (BLOCK + "\n# Выжимка\n").encode()

    without = bom + "текст\n".encode()
    result = apply_block(without, BLOCK, None)
    assert result.startswith(bom + "# Показатели".encode())
    assert result.endswith("текст\n".encode())
    assert result.count(bom) == 1


def test_frontmatter_stays_first() -> None:
    """YAML frontmatter остаётся первым, раздел — сразу после него."""
    fm = "---\ntags: [день]\ndate: 2026-10-31\n---\n"
    original = (fm + "Текст владельца\n").encode()
    result = apply_block(original, BLOCK, None).decode("utf-8")
    assert result == fm + BLOCK + "\n\n" + "Текст владельца\n"


def test_unclosed_frontmatter_is_not_frontmatter() -> None:
    """Если закрывающего `---` нет, это не frontmatter: раздел вставляется в самое начало."""
    original = "---\nпросто черта\n".encode()
    result = apply_block(original, BLOCK, None)
    assert result.startswith("# Показатели".encode())
    assert result.endswith(original)


def test_idempotent() -> None:
    """apply_block(apply_block(x)) == apply_block(x) для разных исходных заметок."""
    samples = [
        b"",
        "текст".encode(),
        "\xef\xbb\xbf".encode("latin-1") + "текст\r\nещё\r\n".encode(),
        "---\na: 1\n---\nтело\n".encode(),
        "# Показатели\n| старое |\n\n\n# Выжимка\nхвост".encode(),
        OWNER_TEMPLATE.encode(),
        f"{LEGACY_START}\nстарое\n{LEGACY_END}\nхвост".encode(),
    ]
    for original in samples:
        once = apply_block(original, BLOCK2, None)
        assert apply_block(once, BLOCK2, None) == once


# ---------------------------------------------------------------- неоднозначная разметка


def test_two_sections_raise() -> None:
    """Два раздела «# Показатели» → DailyNoteError с понятной причиной, ничего не стираем."""
    with pytest.raises(DailyNoteError) as exc:
        apply_block("# Показатели\nа\n# Выжимка\n# Показатели\nб\n".encode(), BLOCK, None)
    assert "несколько" in exc.value.reason


def test_not_utf8_raises() -> None:
    """Файл не в UTF-8 → ошибка с причиной «заметка не в UTF-8»."""
    with pytest.raises(DailyNoteError) as exc:
        apply_block("Привет".encode("cp1251"), BLOCK, None)
    assert "UTF-8" in exc.value.reason


# ---------------------------------------------------------------- update_daily_note


def test_update_creates_new_note_and_folder(tmp_path: Path) -> None:
    """Новая заметка создаётся вместе с родительской папкой."""
    path = tmp_path / "2.Everyday" / "31.10.2026.md"
    assert update_daily_note(path, BLOCK, None) is True
    text = path.read_bytes().decode("utf-8")
    assert text.startswith(BLOCK + "\n\n# Чеклист ежедневный\n")
    assert _tmp_leftovers(path.parent) == []


def test_update_twice_does_not_touch_file(tmp_path: Path) -> None:
    """Повторное применение того же блока: вернул False, байты и mtime не изменились."""
    path = tmp_path / "note.md"
    path.write_bytes("Текст владельца\n".encode())
    assert update_daily_note(path, BLOCK, None) is True
    before = path.read_bytes()
    mtime = path.stat().st_mtime_ns
    assert update_daily_note(path, BLOCK, None) is False
    assert path.read_bytes() == before
    assert path.stat().st_mtime_ns == mtime


def test_update_broken_markers_leaves_file(tmp_path: Path) -> None:
    """Два раздела «# Показатели»: ошибка, файл не изменён, временных файлов нет."""
    path = tmp_path / "note.md"
    original = "# Показатели\n# Выжимка\n# Показатели\n".encode()
    path.write_bytes(original)
    with pytest.raises(DailyNoteError):
        update_daily_note(path, BLOCK, None)
    assert path.read_bytes() == original
    assert _tmp_leftovers(tmp_path) == []


def test_update_retries_when_file_changes(tmp_path: Path) -> None:
    """Файл изменился между записью временного файла и заменой: повтор, текст владельца сохранён."""
    path = tmp_path / "note.md"
    path.write_bytes("# Показатели\n| старое |\n# Выжимка\nначало\n".encode())
    calls = {"n": 0}

    def owner_edits() -> None:
        # Владелец дописывает строку только при первой попытке записи
        calls["n"] += 1
        if calls["n"] == 1:
            with path.open("ab") as fh:
                fh.write("дописал владелец\n".encode())

    assert update_daily_note(path, BLOCK, None, _before_replace=owner_edits) is True
    assert calls["n"] == 2
    assert path.read_bytes() == (BLOCK + "\n# Выжимка\nначало\nдописал владелец\n").encode()
    assert _tmp_leftovers(tmp_path) == []


def test_update_retries_when_file_appears(tmp_path: Path) -> None:
    """Заметки не было, но она появилась во время записи: повтор, содержимое владельца не потеряно."""
    path = tmp_path / "note.md"
    calls = {"n": 0}

    def owner_creates() -> None:
        calls["n"] += 1
        if calls["n"] == 1:
            path.write_bytes("создал владелец\n".encode())

    assert update_daily_note(path, BLOCK, None, _before_replace=owner_creates) is True
    assert path.read_bytes().endswith("создал владелец\n".encode())
    assert path.read_bytes().startswith("# Показатели".encode())


def test_update_gives_up_when_file_keeps_changing(tmp_path: Path) -> None:
    """Файл меняется при каждой попытке: DailyNoteError, временных файлов не осталось."""
    path = tmp_path / "note.md"
    path.write_bytes("текст\n".encode())

    def always_edits() -> None:
        with path.open("ab") as fh:
            fh.write(b"+")

    with pytest.raises(DailyNoteError) as exc:
        update_daily_note(path, BLOCK, None, max_retries=3, _before_replace=always_edits)
    assert "менялся" in exc.value.reason
    assert _tmp_leftovers(tmp_path) == []
    # Блок так и не записан: в файле только текст владельца и его дописки
    assert "# Показатели".encode() not in path.read_bytes()


def test_update_retries_permission_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """os.replace дважды падает с PermissionError (файл занят на Windows) — третья попытка успешна."""
    path = tmp_path / "note.md"
    path.write_bytes("текст\n".encode())
    real_replace = daily_block.os.replace
    calls = {"n": 0}

    def flaky_replace(src: str, dst: object) -> None:
        calls["n"] += 1
        if calls["n"] <= 2:
            raise PermissionError("занято")
        real_replace(src, dst)

    monkeypatch.setattr(daily_block.os, "replace", flaky_replace)
    monkeypatch.setattr(daily_block.time, "sleep", lambda _s: None)
    assert update_daily_note(path, BLOCK, None) is True
    assert calls["n"] == 3
    assert path.read_bytes().startswith("# Показатели".encode())
    assert _tmp_leftovers(tmp_path) == []


def test_update_permission_error_forever(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Файл заблокирован постоянно: DailyNoteError, файл и папка чистые."""
    path = tmp_path / "note.md"
    original = "текст\n".encode()
    path.write_bytes(original)

    def locked(src: str, dst: object) -> None:
        raise PermissionError("занято")

    monkeypatch.setattr(daily_block.os, "replace", locked)
    monkeypatch.setattr(daily_block.time, "sleep", lambda _s: None)
    with pytest.raises(DailyNoteError):
        update_daily_note(path, BLOCK, None)
    assert path.read_bytes() == original
    assert _tmp_leftovers(tmp_path) == []


def test_update_not_utf8(tmp_path: Path) -> None:
    """Не-UTF-8 заметка: ошибка, файл не тронут."""
    path = tmp_path / "note.md"
    original = "Привет".encode("cp1251")
    path.write_bytes(original)
    with pytest.raises(DailyNoteError):
        update_daily_note(path, BLOCK, None)
    assert hashlib.sha256(path.read_bytes()).digest() == hashlib.sha256(original).digest()
