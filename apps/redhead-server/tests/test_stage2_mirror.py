"""Блок «# Мари» ежедневной заметки и предупреждения конфигурации (SPEC 7.7, 13)."""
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


@pytest.mark.parametrize("url,ok", [
    ("http://127.0.0.1:11434/v1", True), ("http://localhost:8000/v1", True), ("http://192.168.1.5/v1", True),
    ("http://100.101.102.103/v1", True), ("https://llm.example.com/v1", True), ("http://llm.example.com/v1", False),
    ("http://8.8.8.8/v1", False)])
def test_llm_url_warning(url, ok):
    cfg = Config(_env_file=None, llm_base_url=url, llm_text_model="m")
    assert (not any("https" in w for w in cfg.warnings())) == ok


def test_config_warnings_do_not_block_start(tmp_path):
    cfg = Config(_env_file=None, delivery_token="x" * 30,
                 google_tasks_token_path=tmp_path / "нет.json", llm_base_url="http://x/v1")
    assert cfg.problems() == []
    w = cfg.warnings()
    assert any("GOOGLE_TASKS_TOKEN_PATH" in x for x in w) and any("LLM_TEXT_MODEL" in x for x in w)
