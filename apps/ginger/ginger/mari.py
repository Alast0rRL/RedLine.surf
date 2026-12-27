"""Функции прежней Мари в Telegram. Считает и отвечает сервер RedHead (та же база, что в приложении),
здесь только разбор «это Мари или заметка», клавиатура, кнопки и напоминания."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import tempfile
from pathlib import Path

import aiohttp
from aiogram import Bot, F, Router
from aiogram.types import (BotCommand, BufferedInputFile, CallbackQuery, InlineKeyboardButton,
                           InlineKeyboardMarkup, KeyboardButton, Message, ReplyKeyboardMarkup)

from ginger.inbox.service import InboxService
from ginger.settings_repo import Settings

log = logging.getLogger(__name__)

BTN_FOOD, BTN_WATER, BTN_TODAY = "🍽 Еда", "💧 Вода", "📋 Итоги"
BTN_REMINDERS, BTN_SETTINGS = "⏰ Напоминания", "⚙️ Настройки"
KEYBOARD = ReplyKeyboardMarkup(
    keyboard=[[KeyboardButton(text=BTN_FOOD), KeyboardButton(text=BTN_WATER), KeyboardButton(text=BTN_TODAY)],
              [KeyboardButton(text=BTN_REMINDERS), KeyboardButton(text=BTN_SETTINGS)]],
    resize_keyboard=True, is_persistent=True,
)
COMMANDS = [BotCommand(command=c, description=d) for c, d in (
    ("today", "Итоги дня"), ("week", "Неделя"), ("food", "Внести еду"), ("water", "Вода"),
    ("reminders", "Напоминания"), ("settings", "Настройки"), ("plan", "План на день"),
    ("vahta", "Режим «Вахта»"), ("home", "Сколько до дома"), ("help", "Что умею"),
)]

HELP_TEXT = (
    "🍽 Еда — кнопка «Еда», фраза «съел банан» или «хочу гречку 150 г», фото с такой подписью.\n"
    "💧 Вода — кнопка «Вода» или «выпил 300».\n"
    "📋 /today, /today вчера, /week; «отмена» убирает последнюю порцию.\n"
    "⏰ /reminders, «напомни 9:00 вода 250 каждый день», «мут», «размут».\n"
    "⚙️ /settings, «норма 2200», «вес 70», «план 08:00», «пояс +3», «город Москва».\n"
    "⛑ /vahta, /home, /hex, /sleep, /workout, /med, /addfood, «диагностика».\n"
    "📝 Всё остальное, пересланное и /note — в Obsidian."
)
FOOD_HINT = ("Что ели? Напиши одним сообщением или пришли фото, например: 2 яйца и гречка 150 г. "
             "«отмена» — передумал.")

BUTTONS = {BTN_TODAY: "итоги", BTN_REMINDERS: "напоминания", BTN_SETTINGS: "настройки"}
# Команды, которые понимает сервер RedHead
PASS_COMMANDS = {"/today", "/week", "/reminders", "/remind", "/settings", "/plan", "/vahta", "/home",
                 "/tz", "/city", "/hex", "/sleep", "/workout", "/med", "/addfood", "/mute"}
CANCEL_WORDS = {"отмена", "отменить", "стоп", "cancel"}

# Фразы, которые целиком (или с аргументом) означают команду, а не заметку
PHRASE_RE = re.compile(
    r"(итоги( подробно)?|сегодня|подробно|неделя|напоминания|настройки|вахта|режим вахта|домой|диагностика|"
    r"шестиугольник|помощь|отмена|отменить|мут( день| на день| навсегда)?|размут|тише( сегодня)?|не напоминай|"
    r"(принял[а]? |выпил[а]? )?цинк( принял| выпил)?|"
    r"напомни .+|(норма|калории|ккал|вес|рост|возраст|активность|дефицит|белки|жиры|вода цель|цель по воде)"
    r" [\d.,]+|пол (м|ж|муж\w*|жен\w*)|план( на день| \d{1,2}[:.]\d{2})?|"
    r"(часовой )?пояс [+-]?\d{1,2}(:\d\d)?|город:? ?[а-яёa-z -]{2,40})[.!]?",
    re.IGNORECASE)
# Вода: то же, что в redhead/food/parse.py
WATER_RE = re.compile(
    r"\s*(?:(?:выпила?|вода|воды)\s+(?:воды\s+)?\d+(?:[.,]\d+)?\s*(?:мл|л|литр[а-я]*)?"
    r"|\d+(?:[.,]\d+)?\s*(?:мл|л|литр[а-я]*))\.?(?:\s+воды)?\s*", re.IGNORECASE)
# Слово-сигнал еды: «съел банан», «хочу 2 яйца»
TRIGGER_RE = re.compile(r"\s*(хочу|буду|съем|съел|съела|поел|поела|скушал|скушала|выпил|выпила)(?![а-яё])",
                        re.IGNORECASE)
# Похоже на еду без слова-сигнала («гречка 150 г») — спрашиваем кнопками
MAYBE_FOOD_RE = re.compile(r"\d+\s*(г|гр|грамм\w*|мл|шт\w*|ккал)(?![а-яё])", re.IGNORECASE)

REMINDER_KINDS = ("reminder", "vahta", "plan", "food")
MAX_PENDING = 50


class RedHead:
    """HTTP API сервера RedHead на 127.0.0.1."""

    def __init__(self, base: str, token: str) -> None:
        self.base = base.rstrip("/") + "/api/v1/ginger/"
        self.headers = {"Authorization": f"Bearer {token}"}
        self._session: aiohttp.ClientSession | None = None

    def session(self) -> aiohttp.ClientSession:
        if self._session is None:
            # фото и разбор еды моделью идут долго
            self._session = aiohttp.ClientSession(headers=self.headers,
                                                  timeout=aiohttp.ClientTimeout(total=180))
        return self._session

    async def close(self) -> None:
        if self._session is not None:
            await self._session.close()

    async def message(self, text: str, if_food: bool = False, answer: str | None = None) -> dict:
        body = {"text": text, "if_food": if_food, "answer": answer}
        async with self.session().post(self.base + "message", json=body) as r:
            r.raise_for_status()
            return await r.json()

    async def action(self, action: str) -> dict | None:
        """None — кнопка устарела."""
        async with self.session().post(self.base + "action", json={"item_id": 0, "action": action}) as r:
            if r.status == 409:
                return None
            r.raise_for_status()
            return await r.json()

    async def photo(self, data: bytes, params: dict) -> dict:
        async with self.session().post(self.base + "photo", data=data, params=params) as r:
            r.raise_for_status()
            return await r.json()

    async def media(self, url: str) -> bytes:
        async with self.session().get(self.base + "media/" + url.rsplit("/", 1)[-1]) as r:
            r.raise_for_status()
            return await r.read()


class Mari:
    def __init__(self, api: RedHead, settings: Settings, downloader) -> None:
        self.api = api
        self.settings = settings
        self.db = settings.db
        self.downloader = downloader
        # "food" / "water" после кнопки; "grams" / "label" / "label_name" — ждёт сервер. Владелец один.
        self.waiting: str | None = None
        self.albums: dict[str, bool] = {}  # альбом, первое фото которого — еда: значение «уже съел»
        self.photo_lock = asyncio.Lock()   # скриншоты одного альбома — по очереди, в один список
        self.pending: dict[int, Message] = {}  # ждут ответа «еда или заметка»

    # ---------------------------------------------------------------- разбор
    def route(self, message: Message) -> str | None:
        """Что это для Мари. None — заметка в Obsidian."""
        if message.forward_origin:
            return None
        document = message.document
        if message.photo or (document and (document.mime_type or "").startswith("image/")
                             and (document.file_size or 0) <= 10 * 1024 * 1024):
            if (self.waiting in ("food", "label") or TRIGGER_RE.match(message.caption or "")
                    or message.media_group_id in self.albums):
                if message.media_group_id:  # отметка сразу: второе фото альбома идёт параллельно
                    trigger = TRIGGER_RE.match(message.caption or "")
                    self.albums.setdefault(message.media_group_id, bool(trigger) and trigger.group(1).casefold()
                                           not in ("хочу", "буду", "съем"))
                    while len(self.albums) > 50:
                        self.albums.pop(next(iter(self.albums)))
                return "photo"
            return None
        text = (message.text or "").strip()
        if not text:
            return None
        if text.startswith("/"):
            return None if text.split()[0].split("@")[0].lower() == "/note" else "command"
        if text in BUTTONS or text in (BTN_FOOD, BTN_WATER):
            return "button"
        if self.waiting:
            return "answer"
        if WATER_RE.fullmatch(text) or PHRASE_RE.fullmatch(text):
            return "text"
        if TRIGGER_RE.match(text) and len(text) <= 500:
            return "trigger"
        if "\n" not in text and len(text) <= 100 and MAYBE_FOOD_RE.search(text):
            return "ask"
        return None

    # ---------------------------------------------------------------- ответы
    @staticmethod
    def markup(item: dict, extra: list | None = None) -> InlineKeyboardMarkup | None:
        """Кнопки сообщения: rows — готовыми строками, actions — по две в строке."""
        flat = item.get("actions") or []
        source = item.get("rows") or [flat[i:i + 2] for i in range(0, len(flat), 2)]
        rows = []
        for line in source:
            row = []
            for button in line:
                action = button["action"]
                if action.startswith("m:x:"):
                    continue  # множители — внутри «Изменить порцию»
                if action.startswith("m:del:") and not item.get("rows"):
                    edit = "a:me:edit:" + action.rsplit(":", 1)[1]
                    row.append(InlineKeyboardButton(text="✏️ Изменить порцию", callback_data=edit))
                data = "a:" + action
                if len(data.encode()) <= 64:
                    row.append(InlineKeyboardButton(text=button["label"], callback_data=data))
            if row:
                rows.append(row)
        rows += extra or []
        return InlineKeyboardMarkup(inline_keyboard=rows) if rows else None

    async def send(self, bot: Bot, chat_id: int, item: dict, extra: list | None = None) -> None:
        text = item.get("text") or "…"
        if item.get("image"):
            try:
                await bot.send_photo(chat_id, BufferedInputFile(await self.api.media(item["image"]), "mari.png"))
            except Exception as exc:  # noqa: BLE001 — текст важнее картинки
                log.warning("Картинку не отправить: %s", type(exc).__name__)
        await bot.send_message(chat_id, text[:4096], reply_markup=self.markup(item, extra) or KEYBOARD)

    async def _extra(self, text: str) -> list:
        """Кнопки, которых нет у сервера: подробности дня и куда слать напоминания."""
        if text == "итоги":
            return [[InlineKeyboardButton(text="Подробнее", callback_data="g:say:итоги подробно")]]
        if text == "настройки":
            on = await self.settings.get("tg_reminders") == "on"
            label = "⏰ Напоминания: сюда, в Telegram" if on else "⏰ Напоминания: в RedHead"
            return [[InlineKeyboardButton(text=label, callback_data="g:tg:" + ("off" if on else "on"))]]
        return []

    async def say(self, bot: Bot, chat_id: int, text: str, if_food: bool = False,
                  answer: str | None = None) -> bool:
        """Отдать текст RedHead и показать ответ. False — еды нет, это заметка."""
        data = await self.api.message(text, if_food, answer)
        if data.get("no_food"):
            return False
        self.waiting = data.get("wait")
        await self.send(bot, chat_id, data["items"][-1], await self._extra(text))
        return True

    async def handle(self, message: Message, kind: str, bot: Bot, inbox: InboxService) -> None:
        chat_id = message.chat.id
        text = (message.text or "").strip()
        try:
            if kind == "photo":
                await self._photo(message, bot)
                return
            if kind == "button":
                self.waiting = None
                if text == BTN_FOOD:
                    await self._food_hint(bot, chat_id)
                elif text == BTN_WATER:
                    await self._water_hint(bot, chat_id)
                else:
                    await self.say(bot, chat_id, BUTTONS[text])
            elif kind == "command":
                await self._command(bot, chat_id, text)
            elif kind == "answer":
                waiting, self.waiting = self.waiting, None
                if waiting in ("grams", "label", "label_name"):
                    await self.say(bot, chat_id, text, answer=waiting)
                elif text.casefold() in CANCEL_WORDS:
                    await bot.send_message(chat_id, "Хорошо, отменил.", reply_markup=KEYBOARD)
                elif waiting == "water" and re.fullmatch(r"\d{1,4}", text):
                    await self.say(bot, chat_id, f"вода {text}")
                else:
                    await self.say(bot, chat_id, text)
            elif kind == "trigger":
                if not await self.say(bot, chat_id, text, if_food=True):
                    await inbox.accept(message)
            elif kind == "ask":
                await self._ask(message, bot)
            else:
                await self.say(bot, chat_id, text)
        except (aiohttp.ClientError, asyncio.TimeoutError, KeyError) as exc:
            log.error("RedHead не ответил: %s", type(exc).__name__)
            await bot.send_message(chat_id, "⚠️ RedHead не отвечает, не записал. Повтори чуть позже "
                                            "(заметку можно отправить через /note).")

    async def _food_hint(self, bot: Bot, chat_id: int) -> None:
        self.waiting = "food"
        await bot.send_message(chat_id, FOOD_HINT, reply_markup=KEYBOARD)

    async def _water_hint(self, bot: Bot, chat_id: int) -> None:
        self.waiting = "water"
        buttons = [InlineKeyboardButton(text=f"+{ml} мл", callback_data=f"a:w:add:{ml}") for ml in (200, 250, 500)]
        await bot.send_message(chat_id, "Сколько воды? Кнопка или число в мл.",
                               reply_markup=InlineKeyboardMarkup(inline_keyboard=[buttons]))

    async def _command(self, bot: Bot, chat_id: int, text: str) -> None:
        self.waiting = None
        name, _, arg = text.partition(" ")
        name, arg = name.split("@")[0].lower(), arg.strip()
        if name in ("/start", "/help"):
            await bot.send_message(chat_id, HELP_TEXT, reply_markup=KEYBOARD)
        elif name == "/food":
            await self._food_hint(bot, chat_id)
        elif name == "/water":
            if arg:
                await self.say(bot, chat_id, f"вода {arg}")
            else:
                await self._water_hint(bot, chat_id)
        elif name == "/today":
            await self.say(bot, chat_id, f"/today {arg}" if arg else "итоги")
        elif name == "/plan" and arg:
            await self.say(bot, chat_id, f"план {arg}")
        elif name == "/settings":
            await self.say(bot, chat_id, "настройки")
        elif name in PASS_COMMANDS:
            await self.say(bot, chat_id, f"{name} {arg}".strip())
        else:
            await bot.send_message(chat_id, f"Такой команды нет.\n\n{HELP_TEXT}", reply_markup=KEYBOARD)

    async def _ask(self, message: Message, bot: Bot) -> None:
        self.pending[message.message_id] = message
        while len(self.pending) > MAX_PENDING:
            self.pending.pop(next(iter(self.pending)))
        buttons = [InlineKeyboardButton(text="🍽 Еда", callback_data=f"g:food:{message.message_id}"),
                   InlineKeyboardButton(text="📝 В заметки", callback_data=f"g:note:{message.message_id}")]
        await bot.send_message(message.chat.id, "Это еда или заметка?",
                               reply_to_message_id=message.message_id,
                               reply_markup=InlineKeyboardMarkup(inline_keyboard=[buttons]))

    async def _photo(self, message: Message, bot: Bot) -> None:
        async with self.photo_lock:
            waiting, self.waiting = self.waiting, None
            trigger = TRIGGER_RE.match(message.caption or "")
            after = bool(trigger) and trigger.group(1).casefold() not in ("хочу", "буду", "съем")
            group = message.media_group_id
            params = {"after": "1" if after or self.albums.get(group) else "0"}
            if waiting == "label":
                params["answer"] = "label"
            if group:
                key = "seen:" + group
                if key in self.albums:
                    params["append"] = "1"
                self.albums[key] = True
            file_id = message.photo[-1].file_id if message.photo else message.document.file_id
            await bot.send_chat_action(message.chat.id, "typing")
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "food.jpg"
                await self.downloader.download(file_id, path)
                data = await self.api.photo(path.read_bytes(), params)
            self.waiting = data.get("wait")
            for item in data["items"]:
                await self.send(bot, message.chat.id, item)

    # ---------------------------------------------------------------- кнопки
    async def callback(self, query: CallbackQuery, bot: Bot, inbox: InboxService) -> None:
        data, chat_id = query.data or "", query.from_user.id
        try:
            if data.startswith("a:"):
                result = await self.api.action(data[2:])
                if result is None:
                    await query.answer("Кнопка уже не актуальна")
                else:
                    self.waiting = result.get("wait")
                    alert = result.get("alert")
                    await query.answer(alert[:200] if alert else None, show_alert=bool(alert))
                    if result.get("edit") and result["items"] and query.message is not None:
                        item = result["items"][0]
                        try:
                            await bot.edit_message_text(item["text"][:4096], chat_id=chat_id,
                                                        message_id=query.message.message_id,
                                                        reply_markup=self.markup(item))
                        except Exception as exc:  # noqa: BLE001 — текст не изменился или сообщение старое
                            log.info("Сообщение не изменить: %s", type(exc).__name__)
                        return
                    for item in result["items"]:
                        await self.send(bot, chat_id, item)
                    if result.get("keep"):
                        return
            elif data.startswith("g:say:"):
                await query.answer()
                await self.say(bot, chat_id, data[6:])
            elif data.startswith("g:tg:"):
                await self._set_tg(data[5:] == "on")
                await query.answer()
                await bot.send_message(chat_id, "Напоминания теперь приходят сюда, RedHead не присылает push."
                                       if data[5:] == "on" else "Напоминания снова в RedHead.",
                                       reply_markup=KEYBOARD)
            elif data.startswith(("g:food:", "g:note:")):
                message = self.pending.pop(int(data.rsplit(":", 1)[1]), None)
                await query.answer()
                if message is None:
                    await bot.send_message(chat_id, "Уже забыл это сообщение, пришли ещё раз.")
                elif data.startswith("g:note:"):
                    await inbox.accept(message)
                else:
                    await self.say(bot, chat_id, message.text.strip())
            if query.message is not None:
                try:
                    await bot.edit_message_reply_markup(chat_id=chat_id, message_id=query.message.message_id,
                                                        reply_markup=None)
                except Exception:  # noqa: BLE001 — кнопки уже убраны или сообщение старое
                    pass
        except (aiohttp.ClientError, asyncio.TimeoutError, KeyError) as exc:
            log.error("RedHead не ответил на кнопку: %s", type(exc).__name__)
            await query.answer("RedHead не отвечает, попробуй позже", show_alert=True)

    # ---------------------------------------------------------------- напоминания в Telegram
    async def _set(self, key: str, value: str) -> None:
        async with self.settings.lock:
            await self.db.execute(
                "INSERT INTO settings(key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now')) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (key, value))
            await self.db.commit()

    async def _last_feed_id(self) -> int:
        cur = await self.db.execute("SELECT COALESCE(MAX(id), 0) FROM redline_feed")
        return (await cur.fetchone())[0]

    async def _set_tg(self, on: bool) -> None:
        if on:  # старое из ленты не присылать
            await self._set("tg_feed_last", str(await self._last_feed_id()))
        await self._set("tg_reminders", "on" if on else "off")

    async def relay_once(self, bot: Bot, chat_id: int) -> None:
        if await self.settings.get("tg_reminders") != "on":
            return
        last = int(await self.settings.get("tg_feed_last") or await self._last_feed_id())
        cur = await self.db.execute(
            "SELECT id, text, actions, image FROM redline_feed WHERE id > ? AND direction = 'out' "
            f"AND kind IN ({','.join('?' for _ in REMINDER_KINDS)}) ORDER BY id", (last, *REMINDER_KINDS))
        for row in await cur.fetchall():
            await self.send(bot, chat_id, {"text": row["text"], "image": row["image"],
                                           "actions": json.loads(row["actions"] or "null")})
            await self._set("tg_feed_last", str(row["id"]))

    async def relay_loop(self, bot: Bot, chat_id: int) -> None:
        while True:
            try:
                await self.relay_once(bot, chat_id)
            except Exception as exc:  # noqa: BLE001 — цикл не должен умирать
                log.warning("Напоминания в Telegram: %s", type(exc).__name__)
            await asyncio.sleep(20)


def mari_router(mari: Mari) -> Router:
    router = Router(name="mari")

    def for_mari(message: Message) -> dict | bool:
        kind = mari.route(message)
        return {"kind": kind} if kind else False

    async def on_message(message: Message, kind: str, bot: Bot, inbox: InboxService) -> None:
        await mari.handle(message, kind, bot, inbox)

    async def on_callback(query: CallbackQuery, bot: Bot, inbox: InboxService) -> None:
        await mari.callback(query, bot, inbox)

    router.message.register(on_message, for_mari)
    router.callback_query.register(on_callback, F.data)
    return router
