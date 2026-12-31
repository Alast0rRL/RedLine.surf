"""Сервис еды и воды: черновик → подтверждение, автоподтверждение, правка, удаление,
«досчитать позже», итоги, пометка дат для ежедневной заметки (SPEC 7.2, 7.3, 7.7, 13)."""
import json
from datetime import date, datetime, timedelta, timezone

import pytest

from redhead.bot import food_texts
from redhead.daily.dirty import list_dirty
from redhead.food.base import FoodBase, seed_foods
from redhead.food.estimate import FoodEstimator, LLMEstimate, LLMParse, LLMItem
from redhead.food.reference import DISHES_FILE, Dish, DishPart, LLMDish, count_dish, known_dish, recipe, reference, with_addons
from redhead.food.textnorm import norm
from redhead.food.service import FoodService, meal_name_for
from redhead.llm.client import LLMUnavailable
from redhead.settings_repo import Settings

# 01.11.2026 08:30 по Екатеринбургу (UTC+5)
T0 = datetime(2026, 11, 1, 3, 30, tzinfo=timezone.utc)
DAY = date(2026, 11, 1)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


class FakeLLM:
    """Заглушка модели: отвечает заранее заданным или «недоступна»."""
    configured = True

    def __init__(self, answers=None, down=False):
        self.answers = answers or {}
        self.down = down
        self.calls = []

    async def ask_json(self, system, user, model_cls):
        self.calls.append((model_cls.__name__, user))
        if self.down:
            raise LLMUnavailable("нет связи")
        return self.answers.get((model_cls.__name__, user))


@pytest.fixture
async def env(db):
    await seed_foods(db)
    settings = Settings(db, "Asia/Yekaterinburg")
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await settings.set(k, v)
    llm = FakeLLM()
    base = FoodBase(db)
    clock = Clock(T0)
    svc = FoodService(db, settings, base, FoodEstimator(db, base, llm, settings.lock), clock)
    return svc, llm, clock, settings


async def test_acceptance_phrase_from_base_without_llm(env):
    svc, llm, _, _ = env
    meal = await svc.create_meal(111, "хочу 2 яйца и гречку 150 г", after_meal=False)
    assert meal.status == "draft" and meal.meal_name == "Завтрак" and meal.local_time == "08:30"
    eggs, buckwheat = meal.entries
    assert (eggs.pos.product, eggs.pos.qty_text, eggs.pos.grams) == ("Яйцо", "2 шт (110 г)", 110)
    assert eggs.pos.nutrients.kcal == 171 and eggs.pos.source == "base"  # 155 × 1.1 = 170.5 → 171
    assert buckwheat.pos.nutrients.kcal == 165
    assert meal.total.kcal == 336
    assert llm.calls == []  # всё нашлось в базе — модель не спрашивали
    # Черновик в итоги не входит, но виден отдельно
    s = await svc.summary(DAY)
    assert s.eaten.kcal == 0 and s.drafts.kcal == 336 and s.norms.kcal == 1583
    assert [d for d, _ in await svc.db.execute_fetchall("SELECT date, version FROM daily_notes_dirty")] == ["2026-11-01"]


async def test_phrase_without_separators_keeps_every_item(env):
    """Сообщение владельца 01.11.2026: раньше из трёх продуктов на карточке оставались одни сосиски."""
    svc, llm, _, _ = env
    llm.down = True  # без модели — запасной разбор
    meal = await svc.create_meal(111, "2 жареных яйца 4 сосиски 2 кусочка омлета с сыром в лаваше",
                                 after_meal=False)
    eggs, sausages, omelet = meal.entries
    # Похожее из базы («Яйцо») — прикидка: слова владельца остаются, чтобы модель потом уточнила «жареные»
    assert (eggs.pos.product, eggs.pos.source, eggs.pos.qty_text) == ("Жареных яйца", "guess", "2 шт (110 г)")
    assert (sausages.pos.product, sausages.pos.qty_text) == ("Сосиски", "4 шт (200 г)")
    # У омлета в исходной базе веса куска нет — берётся типичный (75 г), граммы видны на карточке
    assert (omelet.pos.product, omelet.pos.qty_text) == ("Омлета с сыром в лаваше", "2 шт (150 г)")
    assert omelet.pos.nutrients.kcal == 263  # 175 ккал/100 г × 1,5 = 262,5 → 263


def test_week_water_average_over_recorded_days():
    """Проверка 01.11.2026: при одном дне учёта /week показывал «150 мл в день» вместо 1050."""
    from redhead.bot.food_texts import week_text
    from redhead.food.calc import Nutrients
    from redhead.food.service import DaySummary
    empty = Nutrients(0, 0, 0, 0)
    days = [DaySummary(DAY - timedelta(days=6 - i), empty, empty, 0, 2000, None) for i in range(6)]
    days.append(DaySummary(DAY, Nutrients(981, 55.6, 40, 100), empty, 1050, 2000, None))
    assert "Вода в среднем: 1050 мл в день (цель 2000)" in week_text(days)


async def test_confirm_once(env):
    svc, *_ = env
    meal = await svc.create_meal(111, "хочу гречку 150 г", after_meal=False)
    assert (await svc.confirm(meal.id)).status == "confirmed"
    assert await svc.confirm(meal.id) is None  # повторное нажатие ничего не делает
    assert (await svc.summary(DAY)).eaten.kcal == 165


async def test_after_meal_is_confirmed_at_once(env):
    svc, *_ = env
    meal = await svc.create_meal(111, "съел гречку 150 г", after_meal=True)
    assert meal.status == "confirmed" and meal.auto_confirm_at is None
    assert (await svc.summary(DAY)).eaten.kcal == 165


async def test_estimate_llm_timeout_falls_back(db, monkeypatch):
    # Подвисшая модель не должна вешать запись еды: по таймауту получаем прикидку.
    import asyncio as _asyncio
    from redhead.food.estimate import LLM_TIMEOUT_SEC

    class SlowLLM:
        configured = True

        async def ask_json(self, system, user, model_cls, **kwargs):
            await _asyncio.sleep(10)

    await seed_foods(db)
    settings = Settings(db, "Asia/Yekaterinburg")
    for k, v in {"sex": "m", "age": "30", "height_cm": "175", "weight_kg": "70"}.items():
        await settings.set(k, v)
    base = FoodBase(db)
    monkeypatch.setattr("redhead.food.estimate.LLM_TIMEOUT_SEC", 0.05)
    svc = FoodService(db, settings, base, FoodEstimator(db, base, SlowLLM(), settings.lock), Clock(T0))

    meal = await svc.create_meal(111, "хочу квазиметеорит 100 г", after_meal=False)

    assert len(meal.entries) == 1
    assert meal.entries[0].pos.source == "guess"  # не зависли, а прикинули
    assert meal.entries[0].pos.product == "Квазиметеорит"


async def test_auto_confirm_after_timeout_survives_restart(env, db):
    svc, _, clock, settings = env
    meal = await svc.create_meal(111, "хочу гречку 150 г", after_meal=False)
    assert meal.auto_confirm_at == T0 + timedelta(minutes=60)
    clock.t = T0 + timedelta(minutes=59)
    assert await svc.auto_confirm_due() == []
    # «Перезапуск»: новый сервис на той же БД видит тот же таймер
    base = FoodBase(db)
    svc2 = FoodService(db, settings, base, FoodEstimator(db, base, None, settings.lock), Clock(T0 + timedelta(minutes=61)))
    done = await svc2.auto_confirm_due()
    assert [m.id for m in done] == [meal.id] and done[0].status == "auto_confirmed"
    assert await svc2.auto_confirm_due() == []  # второй раз не подтверждает
    assert (await svc2.summary(DAY)).eaten.kcal == 165


async def test_cancel_draft(env):
    svc, *_ = env
    meal = await svc.create_meal(111, "хочу гречку 150 г", after_meal=False)
    assert (await svc.cancel(meal.id)).status == "cancelled"
    assert await svc.day_entries(DAY) == []
    assert await svc.auto_confirm_due() == []


async def test_scale_and_grams(env):
    svc, *_ = env
    meal = await svc.create_meal(111, "хочу 4 яйца и гречку 150 г", after_meal=False)
    meal = await svc.scale(meal.id, 0.5)
    eggs, buckwheat = meal.entries
    assert eggs.pos.qty_text == "2 шт (110 г)" and buckwheat.pos.grams == 75
    meal = await svc.set_grams(buckwheat.id, 200)
    assert meal.entries[1].pos.qty_text == "200 г" and meal.entries[1].pos.nutrients.kcal == 220
    with pytest.raises(ValueError):
        await svc.set_grams(buckwheat.id, 0)


async def test_remove_entries_draft_and_confirmed(env):
    svc, *_ = env
    draft = await svc.create_meal(111, "хочу 2 яйца и гречку 150 г", after_meal=False)
    draft = await svc.remove_entry(draft.entries[0].id)
    assert [e.pos.product for e in draft.entries] == ["Гречка варёная"]
    draft = await svc.remove_entry(draft.entries[0].id)
    assert draft.status == "cancelled"  # убрали всё — порция отменена

    eaten = await svc.create_meal(111, "съел гречку 150 г", after_meal=True)
    entry_id = eaten.entries[0].id
    await svc.remove_entry(entry_id)
    # Мягкое удаление: строка осталась со статусом deleted (для таблицы), в итогах её нет
    row = await (await svc.db.execute("SELECT status FROM food_entries WHERE id = ?", (entry_id,))).fetchone()
    assert row[0] == "deleted" and (await svc.summary(DAY)).eaten.kcal == 0
    assert (await svc.get_meal(eaten.id)).status == "deleted"


async def test_unknown_product_estimated_by_llm(env):
    svc, llm, _, _ = env
    llm.answers[("LLMParse", "хочу боул с тофу")] = LLMParse(items=[LLMItem(name="боул с тофу")])
    llm.answers[("LLMEstimate", "боул с тофу")] = LLMEstimate(kcal=150, p=8, f=6, c=15, serving_g=300)
    meal = await svc.create_meal(111, "хочу боул с тофу", after_meal=False)
    e = meal.entries[0]
    assert e.pos.source == "llm" and e.pos.qty_text == "1 порция (300 г)" and e.pos.nutrients.kcal == 450
    # Повтор — из кэша, модель второй раз не спрашиваем
    llm.calls.clear()
    await svc.create_meal(111, "хочу боул с тофу", after_meal=False)
    assert ("LLMEstimate", "боул с тофу") not in llm.calls
    # «Запомнить продукт» — только после подтверждения (SPEC 7.3), потом он в базе
    assert await svc.remember(e.id) is None
    await svc.confirm(meal.id)
    assert (await svc.remember(e.id)).name == "Боул с тофу"
    assert (await svc.base.lookup("боул с тофу")).food.kcal == 150


async def test_llm_down_guesses_then_recalc(env):
    svc, llm, _, _ = env
    llm.down = True
    meal = await svc.create_meal(111, "хочу 200 г киноа и гречку 100 г", after_meal=False)
    quinoa, buckwheat = meal.entries
    assert quinoa.pos.source == "guess" and quinoa.pos.nutrients.kcal > 0 and quinoa.pos.grams == 200
    assert buckwheat.pos.source == "base"  # известное считается по базе (SPEC 5.3)
    assert await svc.recalc_pending() == []  # всё ещё нет модели — ждём
    llm.down = False
    llm.answers[("LLMEstimate", "Киноа")] = LLMEstimate(kcal=120, p=4.4, f=1.9, c=21.3)
    done = await svc.recalc_pending()
    assert [e.pos.nutrients.kcal for e in done] == [240] and done[0].pos.source == "llm"


async def test_nothing_parsed(env):
    svc, *_ = env
    assert await svc.create_meal(111, "хочу", after_meal=False) is None


async def test_water_and_summary(env):
    svc, *_ = env
    await svc.add_water(250)
    w = await svc.add_water(500)
    s = await svc.summary(DAY)
    assert s.water_ml == 750 and s.water_goal_ml == 2000
    await svc.delete_water(w.id)
    assert (await svc.summary(DAY)).water_ml == 250
    assert await svc.delete_water(w.id) is None
    with pytest.raises(ValueError):
        await svc.add_water(0)


async def test_local_day_by_timezone(env):
    svc, _, clock, settings = env
    # 20:30 UTC 31.10 — в Екатеринбурге уже 01:30 01.11
    clock.t = datetime(2026, 10, 31, 20, 30, tzinfo=timezone.utc)
    w = await svc.add_water(250)
    assert (w.local_date, w.local_time) == ("2026-11-01", "01:30")
    await settings.set("tz", "Europe/Moscow")
    w = await svc.add_water(250)
    assert (w.local_date, w.local_time) == ("2026-10-31", "23:30")
    dirty = [d.isoformat() for d, _ in await list_dirty(svc.db)]
    assert dirty == ["2026-10-31", "2026-11-01"]


async def test_week(env):
    svc, *_ = env
    await svc.create_meal(111, "съел гречку 150 г", after_meal=True)
    week = await svc.week(DAY)
    assert len(week) == 7 and week[-1].day == DAY and week[-1].eaten.kcal == 165 and week[0].eaten.kcal == 0


def test_meal_names():
    assert [meal_name_for(t) for t in ("08:00", "12:30", "18:00", "23:10", "03:00")] == [
        "Завтрак", "Обед", "Ужин", "Перекус", "Завтрак"]


async def test_sync_version_bumps_on_change(env):
    svc, *_ = env
    meal = await svc.create_meal(111, "съел гречку 150 г", after_meal=True)
    eid = meal.entries[0].id
    v1 = (await (await svc.db.execute("SELECT sync_version FROM food_entries WHERE id=?", (eid,))).fetchone())[0]
    await svc.set_grams(eid, 100)
    v2 = (await (await svc.db.execute("SELECT sync_version FROM food_entries WHERE id=?", (eid,))).fetchone())[0]
    assert v2 > v1


async def test_garbage_estimate_not_retried_for_a_day(env):
    svc, llm, clock, _ = env
    meal = await svc.create_meal(111, "хочу 100 г квазинета", after_meal=False)
    assert meal.entries[0].pos.source == "guess"
    n = len(llm.calls)
    assert await svc.recalc_pending() == [] and len(llm.calls) == n  # сутки не спрашиваем
    # Прошли сутки (метка неудачи в кэше состарилась)
    await svc.db.execute("UPDATE llm_cache SET created_at = '2000-01-01T00:00:00+00:00' WHERE key LIKE 'fail4:%'")
    await svc.db.commit()
    await svc.recalc_pending()
    assert len(llm.calls) == n + 2  # состав, затем оценка на память


async def test_order_list_not_reparsed_by_model(env):
    """Список заказа модель не переразбирает: «обед: плов, салат, хлеб, 495 г» — одна позиция,
    а не три по 495 г (проверка владельцем 01.11.2026). Неизвестное оценивает модель."""
    svc, llm, _, _ = env
    llm.answers[("LLMEstimate", "Комплексный обед: плов куриный, салат витаминный, хлеб")] = LLMEstimate(
        kcal=170, p=7, f=6, c=22)
    meal = await svc.create_meal(111, "Комплексный обед: плов куриный, салат витаминный, хлеб, 495 г, "
                                      "Домашний очаг\n159 ₽\nСалат Сельдь под шубой 250 г, Creative Kitchen",
                                 after_meal=True)
    assert [c[0] for c in llm.calls] == ["LLMDish", "LLMEstimate"]          # без LLMParse
    lunch, salad = meal.entries
    assert (lunch.pos.grams, lunch.pos.nutrients.kcal, lunch.pos.source) == (495, 842, "llm")
    assert salad.pos.product == "Салат «Сельдь под шубой» (Creative Kitchen)" and salad.pos.grams == 250


async def test_pieces_without_piece_weight_use_serving(env):
    """Завтрак владельца 02.11.2026: «Овощи свежие — 2 шт» и «Раф — 2 шт» были без граммов.
    Теперь у овощей вес штуки 100 г, а раф без веса штуки считается обычными порциями."""
    svc, llm, _, _ = env
    text = "3 яйца, сосиска, 2 овощи, 2 раф"
    llm.answers[("LLMParse", text)] = LLMParse(items=[
        LLMItem(name="яйцо", amount=3, unit="pcs"), LLMItem(name="сосиска", amount=1, unit="pcs"),
        LLMItem(name="овощи свежие", amount=2, unit="pcs"), LLMItem(name="раф", amount=2, unit="pcs")])
    llm.answers[("LLMEstimate", "раф")] = LLMEstimate(kcal=45, p=2.5, f=2.3, c=3.5, piece_g=None, serving_g=200)
    meal = await svc.create_meal(111, text, after_meal=False)
    veg, cap = meal.entries[2], meal.entries[3]
    assert (veg.pos.product, veg.pos.qty_text, veg.pos.nutrients.kcal) == ("Овощи свежие", "2 шт (200 г)", 60)
    assert (cap.pos.product, cap.pos.qty_text, cap.pos.nutrients.kcal) == ("Раф", "2 шт (400 г)", 180)


# ------------------------------------------------------------------ фото (решение владельца 03.11.2026)

class FakeVision(FakeLLM):
    """Модель с «зрением»: запоминает, пришла ли картинка."""

    async def ask_json(self, system, user, model_cls, image=None, image_mime="image/jpeg"):
        self.calls.append((model_cls.__name__, image))
        if self.down:
            raise LLMUnavailable("нет связи")
        return self.answers.get(model_cls.__name__)


async def test_meal_from_store_items_uses_base_and_keeps_weight(env):
    svc, _, _, _ = env
    from redhead.food.parse import ParsedItem
    meal = await svc.create_meal_from_items(111, [ParsedItem("гречка", 200, "g")], after_meal=True)
    (e,) = meal.entries
    assert meal.status == "confirmed" and e.pos.source == "base" and e.pos.grams == 200
    assert await svc.create_meal_from_items(111, [], after_meal=True) is None


async def test_photo_items_from_vision_model(db):
    from redhead.food.estimate import LLMItem, LLMParse
    await seed_foods(db)
    settings = Settings(db, "UTC")
    base = FoodBase(db)
    vision = FakeVision({"LLMParse": LLMParse(items=[LLMItem(name="гречка варёная", amount=180, unit="g")])})
    est = FoodEstimator(db, base, None, settings.lock, vision=vision)
    items = await est.items_from_photo(b"jpeg")
    assert [(i.name, i.amount) for i in items] == [("гречка варёная", 180)]
    assert vision.calls == [("LLMParse", b"jpeg")]


async def test_photo_without_vision_model_is_unavailable(db):
    settings = Settings(db, "UTC")
    est = FoodEstimator(db, FoodBase(db), None, settings.lock)
    with pytest.raises(LLMUnavailable):
        await est.items_from_photo(b"jpeg")


async def test_label_recalculates_entry_and_remembers_product(env):
    svc, llm, _, _ = env
    llm.down = True  # продукта нет в базе, модель недоступна → прикидка
    meal = await svc.create_meal(111, "хочу Гречотто со сливками 200 г", after_meal=False)
    (e,) = meal.entries
    assert e.pos.source == "guess"
    food, meal2 = await svc.apply_label(e.id, 150, 5, 6, 19)
    (e2,) = meal2.entries
    assert e2.pos.source == "base" and e2.pos.grams == 200 and e2.pos.nutrients.kcal == 300
    assert food.source == "user"
    # Следующий раз — сразу из базы, без модели
    meal3 = await svc.create_meal(111, "хочу Гречотто со сливками 100 г", after_meal=False)
    assert meal3.entries[0].pos.source == "base" and meal3.entries[0].pos.nutrients.kcal == 150


async def test_label_keeps_grams_set_by_owner(env):
    svc, llm, _, _ = env
    llm.down = True
    meal = await svc.create_meal(111, "хочу Лазанья мясная 310 г", after_meal=False)
    (e,) = meal.entries
    await svc.set_grams(e.id, 155)
    _, meal2 = await svc.apply_label(e.id, 200, 10, 10, 15)
    assert meal2.entries[0].pos.grams == 155 and meal2.entries[0].pos.nutrients.kcal == 310


async def test_remember_label_without_entry(env):
    svc, _, _, _ = env
    food = await svc.remember_label("Йогурт АктиБио клубника", 75, 2.7, 1.5, 12.5)
    assert food.name == "Йогурт АктиБио клубника" and food.kcal == 75


def test_meal_name_night_shift():
    """Ночная вахта: 0:14 — обед, утро — ужин после смены, а не два «Завтрака» (баг из бота, 10.12.2026)."""
    from redhead.food.service import meal_name_for
    assert meal_name_for("00:14") == "Завтрак"  # дома — как раньше
    assert meal_name_for("19:05", night=True) == "Завтрак"
    assert meal_name_for("00:14", night=True) == "Обед"
    assert meal_name_for("06:58", night=True) == "Ужин"
    assert meal_name_for("14:00", night=True) == "Перекус"


async def test_qualified_dish_is_not_generic(env):
    """«салат крабовый острый» — не просто «Салат» (90 ккал): считает модель. Модели нет — прикидка по похожему из базы."""
    svc, llm, _, _ = env
    llm.answers = {("LLMEstimate", "салат крабовый острый"): LLMEstimate(kcal=145, p=8.5, f=8.2, c=4.5)}
    onigiri, salad = await svc.estimator.estimate("съел 2 онегири, салат крабовый острый")
    assert (onigiri.product, onigiri.source, onigiri.grams, onigiri.nutrients.kcal) == ("Онигири", "base", 220, 396)
    assert (salad.product, salad.source, salad.grams) == ("Салат крабовый острый", "llm", 150)  # порция — как у салата базы
    llm.down = True
    fallback = (await svc.estimator.estimate("салат с тунцом острый"))[0]
    assert (fallback.product, fallback.source, fallback.per100.kcal) == ("Салат с тунцом острый", "guess", 90)


async def test_named_addons_count_without_model(env):
    """«2 салата с майонезом» без модели считались как голый «Салат», 270 ккал (31.12.2026)."""
    svc, llm, _, _ = env
    llm.down = True

    async def one(text):
        return (await svc.estimator.estimate(text))[0]
    plain = (await one("салат")).per100.kcal
    mayo = await one("2 салата с майонезом")
    assert (mayo.product, mayo.source, mayo.grams) == ("Салата с майонезом", "guess", 340)  # 2 × (150 + 20)
    assert 500 < mayo.nutrients.kcal < 580  # по 270 на порцию, как у «Крабового салата»
    assert (await one("салат с майонезом 300 г")).nutrients.kcal > 400  # вес назван — добавка всё равно учтена
    assert plain < (await one("салат со сметаной")).per100.kcal < mayo.per100.kcal
    assert (await one("салат с сыром")).per100.kcal > plain
    assert (await one("салат без майонеза")).per100.kcal == plain
    assert (await one("кебаб с майонезом")).per100.kcal > (await one("кебаб")).per100.kcal


def test_addon_is_not_counted_twice():
    plain, mayo = recipe("оливье"), recipe("оливье с майонезом")
    assert (mayo.kcal, mayo.serving_g) == (plain.kcal, plain.serving_g)
    dressed = Dish(kcal=135, p=4, f=11, c=5, serving_g=150)
    assert with_addons("салат белоснежка с майонезом", dressed, "Салат «Белоснежка»") is None
    assert with_addons("салат с сыром", dressed, "Салат с сыром") is None


async def test_typo_needs_one_letter_and_one_candidate(env):
    base = env[0].base
    assert (await base.lookup("онегири")).food.name == "Онигири"
    assert (await base.lookup("пильмени")).food.name == "Пельмени"
    assert await base.lookup("шаверма с говядиной и сыром") is None or not (
        await base.lookup("шаверма с говядиной и сыром")).how == "typo"
    assert await base.lookup("онегиры большие") is None


async def test_stated_kcal(env):
    svc, llm, _, _ = env
    pos = (await svc.estimator.estimate("шаурма 700 ккал"))[0]
    assert (pos.product, round(pos.nutrients.kcal), round(pos.grams)) == ("Шаурма", 700, 355)
    assert await svc.estimator.estimate("4000 ккал") == []  # не еда, а число
    assert not llm.calls


# ------------------------------------------------------------------ подсчёт по составу (31.12.2026)
def _crab():
    return LLMDish(parts=[
        DishPart(name="крабовые палочки", ref="Крабовые палочки", grams=60),
        DishPart(name="рис", ref="Рис белый варёный", grams=50),
        DishPart(name="майонез «Слобода»", ref="Майонез", same=False, grams=20),
        DishPart(name="огурец", ref="Огурец свежий", grams=20)], low_g=100, high_g=250)


def test_reference_is_sane():
    """В справочнике нет битых строк: калории сходятся с БЖУ (кроме спиртного, клетчатки и какао)."""
    rows = reference()
    assert len(rows) > 200
    for name, kcal, p, f, c in rows.values():
        assert 0 <= kcal <= 900 and p + f + c <= 101, name
        if name not in ("Пиво", "Вино сухое", "Водка", "Какао-порошок"):
            assert abs(4 * p + 9 * f + 4 * c - kcal) <= max(25, 0.2 * kcal), name


async def test_dish_counted_by_reference_with_range_and_sizes(env):
    """Калории складывает программа; вес не назван — вилка и размеры; «обычная» запоминается."""
    svc, llm, _, _ = env
    llm.answers = {("LLMDish", "салат крабовый острый"): _crab()}
    meal = await svc.create_meal(111, "съел салат крабовый острый", after_meal=True)
    pos = meal.entries[0].pos
    rows = reference()
    want = sum(rows[norm(n)][1] * g / 100 for n, g in
               (("Крабовые палочки", 60), ("Рис белый варёный", 50), ("Майонез", 20), ("Огурец свежий", 20)))
    assert pos.source == "ref" and pos.grams == 150 and abs(pos.nutrients.kcal - want) <= 1
    assert "посчитано как «Майонез»" in pos.note and pos.rough
    text = food_texts.meal_card(meal, await svc.summary(await svc.today()), "Asia/Yekaterinburg")
    assert "Вес не назван" in text and "неточно" not in text
    big = (await svc.set_size(meal.id, "l")).entries[0].pos
    assert big.grams == 250 and big.note and not big.rough
    small = (await svc.set_size(meal.id, "s")).entries[0].pos
    assert small.grams == 100
    assert (await svc.set_size(meal.id, "n")).entries[0].pos.grams == 150
    again = (await svc.create_meal(111, "съел салат крабовый острый", after_meal=True)).entries[0].pos
    assert again.grams == 150 and not again.rough and "твоя порция" in again.qty_text


async def test_named_weight_becomes_usual_portion(env):
    svc, _, _, _ = env
    await svc.create_meal(111, "съел гречку 300 г", after_meal=True)
    pos = (await svc.create_meal(111, "съел гречку", after_meal=True)).entries[0].pos
    assert pos.grams == 300 and pos.low_g is None


async def test_named_kcal_become_usual_portion(env):
    svc, _, _, _ = env
    await svc.create_meal(111, "шаурма 700 ккал", after_meal=True)
    assert (await svc.create_meal(111, "шаурма", after_meal=True)).total.kcal == 700


def test_guessed_part_marks_dish_inexact():
    guess = DishPart(name="соус", ref=None, grams=50, kcal=500, p=1, f=50, c=5)
    rice = DishPart(name="рис", ref="Рис белый варёный", grams=100)
    assert count_dish(LLMDish(parts=[rice, guess])).source == "llm"
    assert count_dish(LLMDish(parts=[rice])).source == "ref"
    # Название не из справочника и цифр нет — считать нечем
    assert count_dish(LLMDish(parts=[DishPart(name="x", ref="Нет такого", grams=10)])) is None


async def test_package_kcal_recounts_last_entry(env):
    svc, llm, _, _ = env
    llm.answers = {("LLMDish", "лазанья острая"): LLMDish(parts=[DishPart(name="макароны", ref="Макароны варёные", grams=300)])}
    await svc.create_meal(111, "съел лазанья острая", after_meal=True)
    food, meal = await svc.package_kcal("Лазанья острая", 245)
    assert food.kcal == 245 and meal.total.kcal == 735
    with pytest.raises(ValueError):
        await svc.package_kcal("Лазанья острая", 5000)


async def test_known_dish_without_model(env):
    """Частые блюда считаются сразу по готовому составу; непроверенные цифры старой базы им уступают."""
    svc, llm, _, _ = env
    pos = (await svc.create_meal(111, "съел сырники", after_meal=True)).entries[0].pos
    assert (pos.source, pos.product) == ("ref", "Сырники") and pos.nutrients.kcal > 300 and pos.rough
    pos = (await svc.create_meal(111, "съел 2 чебурека", after_meal=True)).entries[0].pos
    assert (pos.source, pos.grams, pos.rough) == ("ref", 260, False)
    meal = await svc.create_meal(111, "съел салат из помидоров и огурцов", after_meal=True)
    assert [e.pos.source for e in meal.entries] == ["ref"]
    assert not llm.calls
    # Продукт, который запомнил владелец, главнее готового состава
    await svc.remember_label("Сырники", 250, 15, 10, 20)
    assert (await svc.create_meal(111, "съел сырники", after_meal=True)).entries[0].pos.source == "base"


def test_known_dishes_are_sane():
    """У каждого готового состава вилка вокруг обычной порции, продукты есть в справочнике, «без» не путаем."""
    data = json.loads(DISHES_FILE.read_text(encoding="utf-8"))["dishes"]
    names = {r[0] for r in reference().values()}
    for d in data:
        assert all(n in names for n, _ in d["parts"]), d["name"]
        assert d["low_g"] < sum(g for _, g in d["parts"]) < d["high_g"], d["name"]
    assert known_dish("чай с сахаром") and known_dish("чай без сахара") is None
    assert known_dish("борщ постный") is None


# ------------------------------------------------------------------ без модели (31.12.2026)
async def test_dish_with_addon_needs_no_model(env):
    """Жалоба владельца 31.12.2026: «яицница с курицей, помидор» — «?» вместо калорий, да ещё 90 секунд ожидания."""
    svc, llm, _, _ = env
    llm.down = True
    eggs, tomato = (await svc.create_meal(111, "съел яицница с курицей и помидор", after_meal=True)).entries
    assert (eggs.pos.product, eggs.pos.source) == ("Яичница с курицей", "ref")
    assert 230 <= eggs.pos.nutrients.kcal <= 380 and tomato.pos.product == "Помидор"
    (one,) = await svc.estimator.estimate("гречка с курицей и грибами")
    assert one.source == "ref" and one.nutrients.kcal > 200
    assert not llm.calls


async def test_old_pending_is_counted_and_size_kept(env):
    svc, llm, _, _ = env
    llm.down = True
    (e,) = (await svc.create_meal(111, "съел квазинет", after_meal=True)).entries
    assert e.pos.source == "guess"
    await svc.set_size(e.id, "s")
    small = (await svc.get_entry(e.id)).pos
    await svc.db.execute("UPDATE food_entries SET product = 'Яицница с курицей', source = 'pending' WHERE id = ?", (e.id,))
    await svc.db.commit()
    (done,) = await svc.recalc_pending()
    assert (done.pos.product, done.pos.source) == ("Яичница с курицей", "ref")
    assert small.qty_text.startswith("маленькая") and done.pos.qty_text.startswith("маленькая")
    assert await svc.recalc_pending() == []


async def test_answer_budget_limits_all_model_calls(env, monkeypatch):
    """Разбор и оценка вместе укладываются в один срок: Home не дожидался ответа и писал «Не записалось»."""
    import asyncio as _asyncio
    import time as _time
    svc, llm, _, _ = env

    async def slow(*args, **kwargs):
        await _asyncio.sleep(5)

    monkeypatch.setattr(llm, "ask_json", slow)
    monkeypatch.setattr("redhead.food.estimate.ANSWER_BUDGET_SEC", 0.2)
    start = _time.monotonic()
    positions = await svc.estimator.estimate("квазинет, бумбарашка, абракадабра")
    assert _time.monotonic() - start < 1 and {p.source for p in positions} == {"guess"}
