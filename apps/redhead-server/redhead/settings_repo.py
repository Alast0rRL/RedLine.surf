"""Настройки в БД (таблица settings): то, что владелец меняет без правки кода."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass

import aiosqlite

from redhead.food.calc import Norms, Profile, daily_norms, manual_norms
from redhead.timeutil import to_iso, utcnow

# Значения по умолчанию. tz сюда не входит — он берётся из .env DEFAULT_TZ при первом запуске.
# Пол, возраст, рост и вес по умолчанию не заданы: владелец вводит их сам (SPEC 16 п. 4),
# пока их нет — норма калорий не считается и бот просит заполнить профиль.
DEFAULTS: dict[str, str] = {
    "album_wait_sec": "2.5",   # сколько ждать после последнего элемента альбома, сек
    "ack_mode": "reaction",    # как подтверждать приём: reaction | off
    "media_keep_days": "30",   # через сколько дней после доставки удалять медиа с сервера
    "backup_keep": "14",       # сколько ежедневных копий БД хранить
    # --- этап 2: нормы, вода, еда ---
    "activity": "1.2",         # коэффициент активности (PAL), 1.2 — сидячий (как в v1)
    "deficit_pct": "20",       # дефицит калорий для похудения, % (в v1 — 20)
    "protein_per_kg": "1.6",   # белки, г на кг веса
    "fat_per_kg": "0.9",       # жиры, г на кг веса
    "water_goal_ml": "2000",   # дневная цель по воде, мл
    "auto_confirm_min": "60",  # через сколько минут черновик еды подтверждается сам (SPEC 7.3 п. 5)
    "vahta_nag_min": "15",     # вахта: через сколько минут повторять, если еда не внесена / вода не выпита
    # --- план на день от кайдзена (SPEC 0.13) ---
    "plan_time": "07:30",      # когда утром приходит план (если в запросе нет send_time), ЧЧ:ММ
    # --- Redline (SPEC 0.36): куда слать уведомления Мари (напоминания/вахта/монитор) ---
    "notify_channel": "tg",    # tg | redline | both
    # Мониторинг redline: "on" — сообщать о падениях/подъёмах (TG/push), "off" — молча писать в раздел «Мониторинг»
    "monitor_notify": "on",    # on | off
}
# Режим «text» («✓ Принято» ответом) убран 29.11.2026 по просьбе владельца: ответ оставался в чате,
# когда исходное сообщение удалялось после доставки в Obsidian. Старое значение «text» → реакция.
ACK_MODES = ("reaction", "off")
# Допустимые каналы уведомлений (SPEC 0.36). Неизвестное значение из БД трактуем как "tg".
NOTIFY_CHANNELS = ("tg", "redline", "both")


@dataclass(frozen=True)
class NumberSetting:
    """Числовая настройка для /settings: подпись, единица, допустимые пределы."""
    label: str
    unit: str
    low: float
    high: float
    integer: bool = False
    # False — в /settings не показывается (решение владельца 21.11.2026, SPEC 0.27: «столько мусора»),
    # но значение и его пределы по-прежнему действуют в расчётах
    shown: bool = True


# Что владелец может менять в /settings числом. Пределы — защита от опечаток («1800» вместо «180» см).
# Порядок = порядок кнопок: нормы ккал и воды — первыми, их меняют чаще всего.
NUMBER_SETTINGS: dict[str, NumberSetting] = {
    # Ручная норма ккал; не задана (нет в DEFAULTS) — норма считается по формуле из профиля
    "kcal_goal": NumberSetting("Норма ккал", "ккал", 800, 6000, integer=True),
    "water_goal_ml": NumberSetting("Цель по воде", "мл", 500, 6000, integer=True),
    "age": NumberSetting("Возраст", "лет", 14, 100, integer=True),
    "height_cm": NumberSetting("Рост", "см", 120, 230),
    "weight_kg": NumberSetting("Вес", "кг", 35, 300),
    "activity": NumberSetting("Активность (PAL)", "", 1.0, 2.5, shown=False),
    "deficit_pct": NumberSetting("Дефицит", "%", 0, 40, shown=False),
    "protein_per_kg": NumberSetting("Белки", "г/кг", 0.5, 3.0, shown=False),
    "fat_per_kg": NumberSetting("Жиры", "г/кг", 0.3, 2.0, shown=False),
    "auto_confirm_min": NumberSetting("Автоподтверждение еды", "мин", 5, 720, integer=True),
    "vahta_nag_min": NumberSetting("Повтор на вахте", "мин", 5, 120, integer=True),
}
# То, что видно и меняется в /settings
SHOWN_SETTINGS: dict[str, NumberSetting] = {k: v for k, v in NUMBER_SETTINGS.items() if v.shown}


class Settings:
    def __init__(self, db: aiosqlite.Connection, default_tz: str) -> None:
        self.db = db
        self.default_tz = default_tz
        # Одна блокировка на все записи в БД: соединение aiosqlite одно, и commit одной задачи
        # не должен разрезать транзакцию другой. Её же используют InboxService и API.
        self.lock = asyncio.Lock()

    async def get(self, key: str) -> str | None:
        cur = await self.db.execute("SELECT value FROM settings WHERE key = ?", (key,))
        row = await cur.fetchone()
        if row is not None:
            return row["value"]
        if key == "tz":
            return self.default_tz
        return DEFAULTS.get(key)

    async def set(self, key: str, value: str) -> None:
        async with self.lock:
            await self._set(key, value)

    async def _set(self, key: str, value: str) -> None:
        await self.db.execute(
            "INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            (key, value, to_iso(utcnow())),
        )
        await self.db.commit()

    async def delete(self, key: str) -> None:
        """Убрать настройку: дальше действует значение по умолчанию (или расчёт, как у kcal_goal)."""
        async with self.lock:
            await self.db.execute("DELETE FROM settings WHERE key = ?", (key,))
            await self.db.commit()

    async def tz(self) -> str:
        return await self.get("tz") or self.default_tz

    async def album_wait_sec(self) -> float:
        try:
            return max(0.5, min(30.0, float(await self.get("album_wait_sec") or "2.5")))
        except ValueError:
            return 2.5

    async def int_setting(self, key: str, low: int, high: int) -> int:
        """Целая настройка в пределах [low, high]; мусор → значение по умолчанию."""
        try:
            return max(low, min(high, int(await self.get(key) or DEFAULTS[key])))
        except ValueError:
            return int(DEFAULTS[key])

    async def ack_mode(self) -> str:
        mode = await self.get("ack_mode") or "reaction"
        return mode if mode in ACK_MODES else "reaction"

    async def number(self, key: str) -> float | None:
        """Числовая настройка из NUMBER_SETTINGS или None (не задана / мусор / вне пределов)."""
        raw = await self.get(key)
        if raw is None:
            return None
        try:
            value = float(raw.replace(",", "."))
        except ValueError:
            return None
        spec = NUMBER_SETTINGS.get(key)
        if spec is not None and not spec.low <= value <= spec.high:
            return None
        return value

    async def water_goal_ml(self) -> int:
        return int(await self.number("water_goal_ml") or float(DEFAULTS["water_goal_ml"]))

    async def auto_confirm_min(self) -> int:
        return int(await self.number("auto_confirm_min") or float(DEFAULTS["auto_confirm_min"]))

    async def vahta_nag_min(self) -> int:
        """Интервал повтора проверок вахты (еда, вода), мин; владелец меняет в /settings."""
        return int(await self.number("vahta_nag_min") or float(DEFAULTS["vahta_nag_min"]))

    async def profile(self) -> Profile | None:
        """Профиль для расчёта норм; None — владелец ещё не ввёл пол, возраст, рост или вес."""
        sex = await self.get("sex")
        values = {k: await self.number(k) for k in
                  ("age", "height_cm", "weight_kg", "activity", "deficit_pct", "protein_per_kg", "fat_per_kg")}
        if sex not in ("m", "f") or any(v is None for v in values.values()):
            return None
        return Profile(sex=sex, age=int(values["age"]), height_cm=values["height_cm"],
                       weight_kg=values["weight_kg"], activity=values["activity"],
                       deficit_pct=values["deficit_pct"], protein_per_kg=values["protein_per_kg"],
                       fat_per_kg=values["fat_per_kg"])

    async def norms(self) -> Norms | None:
        """Дневные нормы: ручная норма ккал важнее формулы; None — нет ни ручной нормы, ни профиля."""
        pr = await self.profile()
        manual = await self.number("kcal_goal")
        if manual is not None:
            return manual_norms(int(manual), pr)
        return daily_norms(pr) if pr else None
