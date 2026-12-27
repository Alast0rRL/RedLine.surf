"""Сценарии Telegram-бота Ginger: правка граммов, выбор товаров."""
from redhead.food.parse import ParsedItem
from redhead.redline.tgflows import TelegramFlows


def _actions(step):
    return [b["action"] for row in step["items"][0]["rows"] for b in row]


async def test_pick_edit_and_grams(db, tmp_path):
    from redhead.food.base import FoodBase, seed_foods
    from redhead.food.estimate import FoodEstimator
    from redhead.food.service import FoodService
    from redhead.redline.dialog import RedlineDialog
    from redhead.settings_repo import Settings
    from redhead.llm.client import LLMClient

    await seed_foods(db)
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    llm = LLMClient("", "", "", 5, "")
    food = FoodService(db, settings, base, FoodEstimator(db, base, llm, settings.lock))
    tg = TelegramFlows(RedlineDialog(food, 1))

    step = tg._open_pick([ParsedItem("банан", 100.0, "g"), ParsedItem("яйцо", 2.0, "pcs")], True, False)
    token = tg.pick["token"]
    assert (await tg.action(f"ph:ok:{token}"))["alert"]
    assert (await tg.action(f"ph:t:{token}:0"))["edit"]
    card = await tg.action(f"ph:ok:{token}")
    edit = next(a for a in _actions(card) if a.startswith("me:edit:"))
    edited = await tg.action(edit)
    grams = next(a for a in _actions(edited) if a.startswith("e:g:"))
    assert (await tg.action(grams))["wait"] == "grams"
    done = await tg.text("150", "grams")
    assert "150 г" in done["items"][0]["text"]
    assert await tg.text("купить молоко", None) is None
    assert step["items"][0]["rows"]
