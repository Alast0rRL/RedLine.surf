"""Пошаговые сценарии прежней Мари для Telegram-бота Ginger: правка порции и граммов, фото этикетки,
выбор товаров со скриншота заказа или чека.

Перенос из Mari-v.2 (mari/bot/photo_handlers.py, mari_handlers.py). Кнопки здесь идут строками и их
бывает больше, чем помещается в ленту RedHead, поэтому эти сообщения в ленту не пишутся.
Состояние диалога в памяти: владелец один, после перезапуска достаточно нажать кнопку ещё раз.

Ответ — словарь: items (сообщения {text, rows, image}), wait (ждём следующим сообщением:
grams | label | label_name), edit (заменить сообщение с кнопкой), keep (кнопки не убирать),
alert (всплывающая подсказка). None — это не наш сценарий.
"""
from __future__ import annotations

import logging
import secrets

from redhead.bot import food_texts as T
from redhead.food import ocr
from redhead.food.calc import fmt_num
from redhead.food.parse import ParsedItem, is_after_meal, strip_trigger
from redhead.food.textnorm import norm
from redhead.llm.client import LLMUnavailable

log = logging.getLogger(__name__)

FACTORS = ("0.5", "0.75", "1.5", "2")
MAX_PICK = 30
CANCEL_WORDS = {"отмена", "отменить", "стоп", "cancel"}
VISIBLE_STATUSES = ("draft", "confirmed", "auto_confirmed")

PICK_TEXT = ("Нашла товары. Отметьте, что съели (или собираетесь), и нажмите «Записать». "
             "Вес — целая упаковка; если съели часть, поправьте граммы через «✏️ Изменить порцию».")
EDIT_HINT = ("\n\n⚖️ — указать граммы позиции, 🗑 — убрать позицию, 💾 — запомнить цифры в базе "
             "продуктов, 🏷 — точные цифры с фото этикетки.")


def _button(label: str, action: str) -> dict[str, str]:
    return {"label": label, "action": action}


def _result(*items: dict, **extra) -> dict:
    return {"items": list(items), **extra}


def _say(text: str, rows: list | None = None, **extra) -> dict:
    return _result({"text": text, "rows": rows or [], "image": None}, **extra)


def _label_values(v) -> str:
    text = f"{fmt_num(v.kcal)} ккал · Б {fmt_num(v.p)} · Ж {fmt_num(v.f)} · У {fmt_num(v.c)} на 100 г"
    if v.suspicious:
        text += "\n⚠️ Калории не сходятся с белками, жирами и углеводами — возможно, цифра распознана неверно."
    return text


class TelegramFlows:
    def __init__(self, dialog) -> None:
        self.dialog = dialog
        self.food = dialog.food
        self.wait: str | None = None
        self.entry_id: int | None = None
        self.values: tuple | None = None  # этикетка без позиции: ккал, Б, Ж, У
        self.pick: dict | None = None     # token, items, sel, after

    # ------------------------------------------------------------ карточки
    async def _card(self, meal, edit_mode: bool = False) -> dict:
        summary = await self.food.summary(await self.food.today())
        text = T.meal_card(meal, summary, await self.food.settings.tz())
        rows: list = []
        if meal.status in VISIBLE_STATUSES and edit_mode:
            text += EDIT_HINT
            rows.append([_button(f"×{f.replace('.', ',')}", f"me:x:{meal.id}:{f}") for f in FACTORS])
            rows += [self._entry_row(i, e, meal.status) for i, e in enumerate(meal.entries, 1)]
            rows.append([_button("« Готово", f"me:back:{meal.id}")])
        elif meal.status in VISIBLE_STATUSES:
            rows = [[_button("✏️ Изменить порцию", f"me:edit:{meal.id}"), _button("🗑 Удалить", f"m:del:{meal.id}")],
                    [_button("💧 +250 мл", "w:add:250")]]
        return {"text": text, "rows": rows, "image": None}

    def _entry_row(self, i: int, e, status: str) -> list:
        row = [_button(f"⚖️ {i}. {e.pos.product[:18]}", f"e:g:{e.id}"), _button(f"🗑 {i}", f"e:rm:{e.id}")]
        if e.pos.source in ("web", "ref", "llm") and status in ("confirmed", "auto_confirmed"):
            row.append(_button(f"💾 {i}", f"e:mem:{e.id}"))
        if e.pos.source in ("web", "ref", "llm", "guess", "pending"):
            row.append(_button(f"🏷 {i}", f"e:lbl:{e.id}"))
        return row

    async def day_rows(self) -> list:
        """Кнопки правки каждой позиции за сегодня — под «итоги подробно»."""
        entries = await self.food.day_entries(await self.food.today())
        return [self._entry_row(i, e, e.status) for i, e in enumerate(entries, 1)][:40]

    async def _new_meal(self, items: list[ParsedItem], after: bool) -> dict:
        meal = await self.food.create_meal_from_items(self.dialog.chat_id, items, after_meal=after)
        if meal is None:
            return _say("Не нашла на фото еды. Напишите текстом, что это и сколько грамм.")
        return _result(await self._card(meal))

    # ------------------------------------------------------------ выбор товаров
    def _pick_rows(self) -> list:
        p = self.pick
        rows = []
        for i, (name, amount, unit) in enumerate(p["items"]):
            qty = f" {fmt_num(amount)} {'мл' if unit == 'ml' else 'г'}" if amount else ""
            mark = "✅" if p["sel"][i] else "⬜"
            rows.append([_button(f"{mark} {name[:40]}{qty}", f"ph:t:{p['token']}:{i}")])
        rows.append([_button(f"🍽 Записать ({sum(p['sel'])})", f"ph:ok:{p['token']}"),
                     _button("❌ Отмена", f"ph:no:{p['token']}")])
        return rows

    def _open_pick(self, new: list[ParsedItem], after: bool, append: bool) -> dict:
        old = self.pick if append and self.pick else None
        items = list(old["items"]) if old else []
        sel = list(old["sel"]) if old else []
        known = {it[0].casefold() for it in items}
        for it in new:
            if it.name.casefold() not in known and len(items) < MAX_PICK:
                items.append((it.name, it.amount, it.unit))
                sel.append(False)
                known.add(it.name.casefold())
        if len(items) == 1:
            sel = [True]
        self.pick = {"token": secrets.token_hex(3), "items": items, "sel": sel,
                     "after": old["after"] if old else after}
        return _say(PICK_TEXT, self._pick_rows())

    # ------------------------------------------------------------ текст
    async def text(self, text: str, answer: str | None) -> dict | None:
        """answer — чего ждёт бот; без него ожидание забыто (нажали другую кнопку)."""
        if answer is None or answer != self.wait:
            self.wait = None
            _, word = strip_trigger(text)
            if not ocr.looks_like_receipt(text):
                return None
            items = ocr.extract_receipt_items(text)
            if not items:
                return _say("Похоже на кассовый чек, но товаров в нём не нашла. Напишите, что съели.")
            return self._open_pick(items, is_after_meal(word), append=False)
        if text.strip().casefold() in CANCEL_WORDS:
            self.wait = None
            return _say("Хорошо, отменила.")
        if answer == "grams":
            return await self._grams(text)
        if answer == "label_name":
            return await self._label_name(text)
        self.wait = None  # ждали фото этикетки, а пришёл обычный текст
        return None

    async def _grams(self, text: str) -> dict:
        token = text.strip().casefold().replace(",", ".").removesuffix("мл").removesuffix("г").strip()
        try:
            value = float(token)
        except ValueError:
            return _say("Напишите граммы числом, например 120. Или «отмена».", wait="grams")
        try:
            meal = await self.food.set_grams(self.entry_id, value)
        except ValueError as exc:
            return _say(f"Не получилось: {exc}. Напишите число. Или «отмена».", wait="grams")
        self.wait = None
        if meal is None:
            return _say("Эта запись уже удалена или отменена.")
        return _result(await self._card(meal))

    async def _label_name(self, text: str) -> dict:
        name = " ".join(text.split())
        if not 2 <= len(name) <= 100 or not norm(name):
            return _say("Название — от 2 до 100 символов, с буквами. Или «отмена».", wait="label_name")
        self.wait = None
        saved = await self.food.remember_label(name, *self.values)
        return _say(f"Запомнила «{saved.name}». Теперь можно писать: «хочу {saved.name} 150 г».")

    # ------------------------------------------------------------ фото
    async def photo(self, data: bytes, answer: str | None, after: bool, append: bool) -> dict:
        """append — ещё одно фото того же альбома: товары дописываются в открытый список."""
        try:
            ocr.check_image(data)
        except ocr.OCRUnavailable:
            return _say("Не могу разобрать эту картинку: нужен JPEG или PNG обычного размера.")
        try:
            text = await ocr.ocr_image(data)
        except ocr.OCRUnavailable as exc:
            log.warning("Распознавание текста недоступно: %s", exc)
            text = ""
        if answer == "label" and self.wait == "label":
            return await self._label_for_entry(text)
        self.wait = None
        if ocr.looks_like_label(text):
            values = ocr.parse_label(text)
            if values is not None:
                self.values, self.wait = (values.kcal, values.p, values.f, values.c), "label_name"
                return _say(f"🏷 Это этикетка: {_label_values(values)}.\n\nКак назвать продукт? "
                            "Напишите название — запомню. Или «отмена».", wait="label_name")
        items = ocr.extract_store_items(text) or (
            ocr.extract_receipt_items(text) if ocr.looks_like_receipt(text) else [])
        if items:
            return self._open_pick(items, after, append)
        if append and self.pick:
            return _result()  # фото альбома без товаров — список уже открыт
        try:
            plate = await self.food.estimator.items_from_photo(data)
        except LLMUnavailable:
            return _say("На фото не нашла ни списка товаров, ни этикетки, а модель для фото тарелки "
                        "сейчас недоступна. Напишите текстом: «съел гречка 150 г».")
        return await self._new_meal(plate, after)

    async def _label_for_entry(self, text: str) -> dict:
        values = ocr.parse_label(text)
        if values is None:
            return _say("Не смогла прочитать белки, жиры и углеводы. Сфотографируйте таблицу «пищевая "
                        "ценность» крупнее и ровнее — или «отмена».", wait="label")
        self.wait = None
        try:
            result = await self.food.apply_label(self.entry_id, values.kcal, values.p, values.f, values.c)
        except ValueError:
            return _say("У этой позиции странное название — не могу запомнить. Запишите продукт текстом.")
        if result is None:
            return _say("Эта запись уже удалена.")
        saved, meal = result
        items = [{"text": f"🏷 Записала по этикетке и запомнила «{saved.name}»: {_label_values(values)}.",
                  "rows": [], "image": None}]
        if meal is not None:
            items.append(await self._card(meal))
        return _result(*items)

    # ------------------------------------------------------------ кнопки
    async def action(self, action: str) -> dict | None:
        parts = action.split(":")
        try:
            if parts[0] == "me":
                return await self._meal_action(parts[1], int(parts[2]), parts[3:])
            if parts[0] == "e":
                return await self._entry_action(parts[1], int(parts[2]))
            if parts[0] == "ph":
                return await self._pick_action(parts[1], parts[2], parts[3:])
        except (IndexError, ValueError, TypeError):
            return _result(alert="Кнопка уже не актуальна", keep=True)
        return None

    async def _meal_action(self, name: str, meal_id: int, rest: list) -> dict:
        alert = None
        if name == "x" and rest and rest[0] in FACTORS:
            try:
                await self.food.scale(meal_id, float(rest[0]))
            except ValueError as exc:
                alert = f"Не получилось: {exc}"
        meal = await self.food.get_meal(meal_id)
        if meal is None:
            return _result(alert="Порция не найдена", keep=True)
        return _result(await self._card(meal, edit_mode=name in ("x", "edit")), edit=True, alert=alert)

    async def _entry_action(self, name: str, entry_id: int) -> dict:
        entry = await self.food.get_entry(entry_id)
        if entry is None or entry.status not in VISIBLE_STATUSES:
            return _result(alert="Запись уже удалена", keep=True)
        if name in ("g", "lbl"):
            self.entry_id, self.wait = entry.id, "grams" if name == "g" else "label"
            text = (f"Сколько грамм «{entry.pos.product}»? Сейчас: {entry.pos.qty_text}. Напишите число "
                    "или «отмена»." if name == "g" else
                    f"Пришлите фото этикетки «{entry.pos.product}» — таблицу «пищевая ценность на 100 г». "
                    "Или «отмена».")
            return _say(text, wait=self.wait, keep=True)
        if name == "rm":
            meal = await self.food.remove_entry(entry.id)
            if meal is None:
                return _result(alert="Запись уже удалена", keep=True)
            return _result(await self._card(meal, edit_mode=True), edit=True)
        if name == "mem":
            saved = await self.food.remember(entry.id)
            return _result(alert=f"Запомнила: {saved.name}" if saved else "Нечего запоминать", keep=True)
        return _result(keep=True)

    async def _pick_action(self, name: str, token: str, rest: list) -> dict:
        p = self.pick
        if p is None or token != p["token"]:
            return _result(alert="Список устарел — пришлите скриншот ещё раз", keep=True)
        if name == "t" and rest:
            i = int(rest[0])
            if not 0 <= i < len(p["sel"]):
                return _result(keep=True)
            p["sel"][i] = not p["sel"][i]
            return _say(PICK_TEXT, self._pick_rows(), edit=True)
        if name == "no":
            self.pick = None
            return _say("Хорошо, ничего не записала.", edit=True)
        chosen = [ParsedItem(n, a, u) for (n, a, u), s in zip(p["items"], p["sel"]) if s]
        if not chosen:
            return _result(alert="Отметьте хотя бы один товар", keep=True)
        self.pick = None
        return await self._new_meal(chosen, p["after"])
