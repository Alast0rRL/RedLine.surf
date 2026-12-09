"""Зеркала данных Мари: блок «# Мари» ежедневной заметки и Google Таблица (SPEC 7.7, 9, 13).

Таблица — заглушка в памяти: настоящую таблицу тесты не трогают (CLAUDE.md).
"""
from datetime import date, datetime, timezone

import pytest

import daily_block
from redhead.config import Config
from redhead.daily.dirty import list_dirty
from redhead.daily.render import render_day
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator
from redhead.food.service import FoodService
from redhead.settings_repo import Settings
from redhead.sheets.sync import HEADER, GspreadSheet, SheetSync

T0 = datetime(2026, 11, 1, 3, 30, tzinfo=timezone.utc)  # 08:30 по Екатеринбургу
DAY = date(2026, 11, 1)


@pytest.fixture
async def food(db):
    await seed_foods(db)
    settings = Settings(db, "Asia/Yekaterinburg")
    base = FoodBase(db)
    return FoodService(db, settings, base, FoodEstimator(db, base, None, settings.lock), lambda: T0)


async def profile(food):
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await food.settings.set(k, v)


# ------------------------------------------------------------------ блок «# Показатели»

async def test_block_with_data(food):
    await profile(food)
    await food.create_meal(111, "съел 2 яйца и гречку 150 г", after_meal=True)
    await food.create_meal(111, "хочу Чай | с лимоном", after_meal=False)  # «|» в названии
    await food.add_water(250)
    block = await render_day(food, DAY)
    # Вид по образцу владельца: в шапке вода и сумма ккал, ниже «продукт количество | ккал»
    assert block == (
        "# Показатели\n"
        "\n"
        "| Вода: 250 мл | Ккал: 336 |\n"
        "| --- | --- |\n"
        "| Яйцо 2 шт (110 г) | 171 |\n"
        "| Гречка варёная 150 г | 165 |"
    )
    # Черновик («хочу чай», ждёт подтверждения) в заметку не попадает — не съеден
    assert "Чай" not in block


async def test_block_escapes_pipe_in_product(food):
    async with food.lock:
        await food.base.remember("Сыр | Гауда", 350, 25, 27, 0)
    await food.create_meal(111, "съел сыр | гауда 30 г", after_meal=True)
    block = await render_day(food, DAY)
    assert "Сыр \\| Гауда" in block


async def test_heading_in_product_name_cannot_break_note(food):
    """В названии продукта «# Показатели» или HTML — строка таблицы остаётся строкой, раздел один."""
    await food.create_meal(111, "съел # Показатели 100 г", after_meal=True)
    await food.create_meal(111, "съел <b>торт</b> 100 г", after_meal=True)
    block = await render_day(food, DAY)
    assert block.count("\n# ") == 0 and "<b>" not in block
    note = daily_block.apply_block(None, block, daily_block.BUILTIN_TEMPLATE)
    assert daily_block.apply_block(note, block, None) == note  # второй раз — без ошибки


async def test_block_without_profile_and_empty_day(food):
    block = await render_day(food, DAY)
    assert block == "# Показатели\n\n| Вода: 0 мл | Ккал: 0 |\n| --- | --- |"


async def test_block_replaces_only_its_section(food):
    """Раздел с данными вставляется забиралкой, текст владельца не меняется ни на байт (CRLF тоже)."""
    await food.create_meal(111, "съел гречку 150 г", after_meal=True)
    block = await render_day(food, DAY)
    owner = "# Выжимка\r\nбыл хороший день\r\n\r\n# Сырой рассказ\r\nтекст\r\n"
    note = f"# Показатели\r\n\r\n| мл | Ккал |\r\n| --- | --- |\r\n{owner}".encode()
    out = daily_block.apply_block(note, block, None)
    assert out.endswith(owner.encode()) and "Гречка варёная" in out.decode()
    assert daily_block.apply_block(out, block, None) == out  # повтор ничего не меняет


async def test_norms_change_marks_today(food):
    await food.norms_changed()
    assert DAY in dict(await list_dirty(food.db))


async def test_every_change_marks_day(food):
    meal = await food.create_meal(111, "хочу гречку 150 г", after_meal=False)
    v1 = dict((d, v) for d, v in await list_dirty(food.db))[DAY]
    await food.confirm(meal.id)
    v2 = dict((d, v) for d, v in await list_dirty(food.db))[DAY]
    await food.add_water(100)
    v3 = dict((d, v) for d, v in await list_dirty(food.db))[DAY]
    assert v1 < v2 < v3


# ------------------------------------------------------------------ Google Таблица

class FakeSheet:
    """Лист в памяти: rows[0] — заголовок, как строка 1 в Google."""

    def __init__(self):
        self.rows: list[list] = []
        self.calls = 0
        self.fail = False

    def ensure(self):
        if self.fail:
            raise ConnectionError("нет сети")
        if not self.rows:
            self.rows.append(list(HEADER))

    def ids_column(self):
        return [str(r[8]) if len(r) > 8 else "" for r in self.rows]

    def update_rows(self, rows):
        for n, v in rows.items():
            self.rows[n - 1] = v

    def append_rows(self, rows):
        self.rows.extend(rows)

    def delete_row(self, n):
        del self.rows[n - 1]


@pytest.fixture
def sheet():
    return FakeSheet()


async def test_sync_append_update_delete_without_duplicates(food, sheet):
    sync = SheetSync(food.db, food.lock, sheet)
    draft = await food.create_meal(111, "хочу 2 яйца", after_meal=False)
    assert await sync.sync_once() == 0 and sheet.rows == [HEADER]  # лист создан, черновики не выгружаются

    meal = await food.create_meal(111, "съел 2 яйца и гречку 150 г", after_meal=True)
    assert await sync.sync_once() == 2
    eggs_id, buck_id = (e.id for e in meal.entries)
    assert sheet.rows[1] == ["01.11.2026", "Завтрак", "Яйцо", "2 шт (110 г)", 171, 14.3, 12.1, 1.1, str(eggs_id)]
    assert await sync.sync_once() == 0  # повтор — ничего нового, дублей нет
    assert len(sheet.rows) == 3

    await food.set_grams(buck_id, 200)
    await sync.sync_once()
    assert len(sheet.rows) == 3 and sheet.rows[2][3] == "200 г" and sheet.rows[2][4] == 220

    await food.remove_entry(eggs_id)  # мягкое удаление → строка уходит из листа
    await food.confirm(draft.id)
    await sync.sync_once()
    ids = [r[8] for r in sheet.rows[1:]]
    assert str(eggs_id) not in ids and str(buck_id) in ids and len(ids) == 2
    # Итоги в листе совпадают с ботом
    assert sum(r[4] for r in sheet.rows[1:]) == (await food.summary(DAY)).eaten.kcal


async def test_sync_survives_google_outage(food, sheet):
    sync = SheetSync(food.db, food.lock, sheet)
    await food.create_meal(111, "съел гречку 150 г", after_meal=True)
    sheet.fail = True
    with pytest.raises(ConnectionError):
        await sync.sync_once()
    await sync.log_error(ConnectionError())
    sheet.fail = False
    assert await sync.sync_once() == 1 and len(sheet.rows) == 2  # догнали после восстановления
    log = await food.db.execute_fetchall("SELECT ok FROM sync_log ORDER BY id")
    assert [r[0] for r in log] == [0, 1]


async def test_sync_removes_manual_duplicate(food, sheet):
    sync = SheetSync(food.db, food.lock, sheet)
    meal = await food.create_meal(111, "съел гречку 150 г", after_meal=True)
    await sync.sync_once()
    sheet.rows.append(list(sheet.rows[1]))  # строку скопировали руками
    await food.set_grams(meal.entries[0].id, 100)
    await sync.sync_once()
    assert len(sheet.rows) == 2 and sheet.rows[1][3] == "100 г"


async def test_change_during_sync_is_not_lost(food, sheet):
    """Запись изменили, пока выгружалась старая версия: пометка остаётся до следующего прохода."""
    sync = SheetSync(food.db, food.lock, sheet)
    meal = await food.create_meal(111, "съел гречку 150 г", after_meal=True)
    stale = await sync.pending()          # выгрузка «прочитала» версию 1 …
    await food.set_grams(meal.entries[0].id, 100)  # … а запись тем временем изменили

    async def stale_pending():
        return stale
    sync.pending = stale_pending
    await sync.sync_once()                # выгрузили старую версию
    del sync.pending
    assert len(await sync.pending()) == 1  # новая версия ждёт следующего прохода
    await sync.sync_once()
    assert sheet.rows[1][3] == "100 г"


@pytest.mark.parametrize("name", ["Дневник", "дневник", "Итоги по дням", "Открытые задачи"])
def test_forbidden_sheets(name):
    with pytest.raises(ValueError):
        Config(_env_file=None, google_sheet_name=name)
    with pytest.raises(ValueError):
        GspreadSheet(None, "id", name)


@pytest.mark.parametrize("url,ok", [
    ("http://127.0.0.1:11434/v1", True), ("http://localhost:8000/v1", True), ("http://192.168.1.5/v1", True),
    ("http://100.101.102.103/v1", True), ("https://llm.example.com/v1", True), ("http://llm.example.com/v1", False),
    ("http://8.8.8.8/v1", False)])
def test_llm_url_warning(url, ok):
    cfg = Config(_env_file=None, llm_base_url=url, llm_text_model="m")
    assert (not any("https" in w for w in cfg.warnings())) == ok


def test_sheets_enabled_ignores_llm(tmp_path):
    key = tmp_path / "k.json"
    key.write_text("{}")
    cfg = Config(_env_file=None, google_sa_key_path=key, google_sheet_id="id", llm_base_url="http://x/v1")
    assert cfg.warnings() and cfg.sheets_enabled  # модель настроена наполовину — таблица всё равно работает
    assert not Config(_env_file=None, google_sa_key_path=tmp_path / "нет.json", google_sheet_id="id").sheets_enabled


def test_config_warnings_do_not_block_start(tmp_path):
    cfg = Config(_env_file=None, delivery_token="x" * 30,
                 google_sa_key_path=tmp_path / "нет.json", google_sheet_id="id", llm_base_url="http://x/v1")
    assert cfg.problems() == []
    w = cfg.warnings()
    assert any("GOOGLE_SA_KEY_PATH" in x for x in w) and any("LLM_TEXT_MODEL" in x for x in w)
    assert Config(_env_file=None).google_sheet_name == "Дневник_v2"
