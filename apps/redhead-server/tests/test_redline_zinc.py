"""«Принял цинк» текстом в Redline (владелец, 09.12.2026): в Redline нет inline-кнопки «✅ Принял»."""
from __future__ import annotations

from redhead.redline.dialog import RedlineDialog
from redhead.timeutil import to_iso
from redhead.vahta.service import WATER_ML, VahtaService
from tests.test_redline import food_env  # noqa: F401 — фикстура FoodService на временной БД


async def _open_zinc(db, vahta: VahtaService, clock) -> None:
    """Включить вахту и завести открытую проверку цинка дневной смены (как после «Обед внесён»)."""
    await vahta.enable()
    now = clock()
    await db.execute(
        "INSERT INTO vahta_checks(local_date, meal, status, next_at, created_at) VALUES (?, 'zinc', 'open', ?, ?)",
        (now.date().isoformat(), to_iso(now), to_iso(now)))
    await db.commit()


async def test_zinc_text_closes_check_and_adds_water(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    vahta = VahtaService(db, settings, clock)
    await _open_zinc(db, vahta, clock)
    closed = {"n": 0}

    async def on_water():
        closed["n"] += 1

    dialog = RedlineDialog(food, chat_id=111, on_water=on_water, vahta=vahta)
    answer = await dialog.reply("Принял цинк")
    assert "Цинк принят" in answer
    assert await vahta.open_zinc() is None
    summary = await food.summary(await food.today())
    assert summary.water_ml == WATER_ML
    assert closed["n"] == 1
    # второй раз — цинк уже не ждёт, вода не задваивается
    assert "не ждёт" in await dialog.reply("цинк")
    assert (await food.summary(await food.today())).water_ml == WATER_ML


async def test_zinc_text_without_open_check(db, food_env):  # noqa: F811
    food, settings, clock = food_env
    dialog = RedlineDialog(food, chat_id=111, vahta=VahtaService(db, settings, clock))
    assert "не ждёт" in await dialog.reply("цинк")


async def test_bare_ml_is_water_in_dialog(db, food_env):  # noqa: F811
    food, _settings, _clock = food_env
    dialog = RedlineDialog(food, chat_id=111)
    answer = await dialog.reply("250мл")
    assert "Не нашла" not in answer
    assert (await food.summary(await food.today())).water_ml == 250
