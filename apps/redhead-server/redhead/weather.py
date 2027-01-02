"""Погода на сегодня через Open-Meteo: бесплатно, без ключа и регистрации (SPEC «Утреннее приветствие»).

Факты по API проверены на официальных страницах 18.11.2026:
* геокодинг — https://open-meteo.com/en/docs/geocoding-api : GET https://geocoding-api.open-meteo.com/v1/search
  с параметрами name, count, language (lower-cased, «ru» → русские названия), format; в ответе results[]
  с полями name, latitude, longitude, admin1 (регион), country;
* прогноз — https://open-meteo.com/en/docs : GET https://api.open-meteo.com/v1/forecast ,
  суточные переменные temperature_2m_min/max, precipitation_probability_max, precipitation_sum,
  weather_code, wind_speed_10m_max; параметр timezone задаёт границы суток и смещение во времени,
  forecast_days=1 — только сегодня; единицы: °C, км/ч (ветер для владельца пересчитывается в м/с, wind_text), мм;
* коды погоды — та же страница, раздел «WMO Weather interpretation codes (WW)»: API возвращает только
  число, человеческий текст mapping делает клиент.

Запросы — best effort: любая ошибка (таймаут 8 с, недоступность, мусор в JSON) даёт None. Утреннее
сообщение из-за погоды падать не должно: в нём просто будет другая строка.
"""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, replace
from typing import Any

import aiohttp

from redhead.settings_repo import Settings

log = logging.getLogger(__name__)

GEO_URL = "https://geocoding-api.open-meteo.com/v1/search"
FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
TIMEOUT_SEC = 8
# Утро: сколько раз просим прогноз и сколько всего ждём (см. for_settings). Запас нужен, чтобы
# ответить «прогноз не получен» самим, раньше внешнего таймаута утра (WEATHER_TIMEOUT_SEC в plans/service.py).
FORECAST_TRIES = 2
FORECAST_BUDGET_SEC = 15
DAILY = ("temperature_2m_min", "temperature_2m_max", "precipitation_probability_max",
         "precipitation_sum", "weather_code", "wind_speed_10m_max")

# Краткий русский текст с эмодзи для кодов WMO (таблица код→описание — https://open-meteo.com/en/docs).
WMO_RU: dict[int, str] = {
    0: "☀️ Ясно", 1: "🌤 Малооблачно", 2: "⛅ Переменная облачность", 3: "☁️ Пасмурно",
    45: "🌫 Туман", 48: "🌫 Изморозь",
    51: "🌦 Морось", 53: "🌦 Морось", 55: "🌦 Сильная морось",
    56: "🌧 Ледяная морось", 57: "🌧 Ледяная морось",
    61: "🌧 Небольшой дождь", 63: "🌧 Дождь", 65: "🌧 Сильный дождь",
    66: "🌧 Ледяной дождь", 67: "🌧 Ледяной дождь",
    71: "❄️ Небольшой снег", 73: "❄️ Снег", 75: "❄️ Сильный снег", 77: "❄️ Снежные зёрна",
    80: "🌦 Небольшой ливень", 81: "🌦 Ливень", 82: "⛈ Сильный ливень",
    85: "❄️ Снегопад", 86: "❄️ Сильный снегопад",
    95: "⛈ Гроза", 96: "⛈ Гроза с градом", 97: "⛈ Сильная гроза", 99: "⛈ Гроза с градом",
}


@dataclass(frozen=True)
class City:
    """Найденный город: координаты для прогноза и названия для ответа на /city и строки погоды."""
    name: str
    latitude: float
    longitude: float
    region: str = ""
    country: str = ""

    def title(self) -> str:
        """«Москва, Московская область, Россия» — пустые части не добавляем."""
        return ", ".join(p for p in (self.name, self.region, self.country) if p)

    def settings(self) -> dict[str, str]:
        """Что записать в таблицу settings (ключи weather_* — только здесь и в команде /city)."""
        return {
            "weather_city": self.name,
            "weather_region": self.region,
            "weather_country": self.country,
            "weather_lat": f"{self.latitude:.4f}",
            "weather_lon": f"{self.longitude:.4f}",
        }


@dataclass(frozen=True)
class Weather:
    """Погода на сегодня; text — текст WMO-кода с эмодзи, line — строка приветствия."""
    temp_min: float
    temp_max: float
    precip_prob: float
    precip_sum: float
    code: int
    wind_max: float
    city: str = ""
    now: float | None = None  # температура в момент запроса

    @property
    def text(self) -> str:
        return WMO_RU.get(self.code, "🌤 Погода")

    def line(self) -> str:
        """Строка блока: «🌡 Москва: -3…2 °C · ❄️ снег, осадки 80% · 💨 ветер 7 м/с (средний)».

        Порядок — решение владельца 21.11.2026 (SPEC 0.24): «первым делом погоду» (температура),
        потом небо — пасмурно/дождь/снег/град из кода WMO — и вероятность осадков (владелец: «хз что
        точнее», поэтому пишем и то и другое), потом ветер в м/с и словом в скобках.
        """
        emoji, _, text = self.text.partition(" ")
        place = f"{self.city}: " if self.city else ""
        return (f"🌡 {place}{_n(self.temp_min)}…{_n(self.temp_max)} °C · {emoji} {text.lower()}, "
                f"осадки {_n(self.precip_prob)}% · {wind_text(self.wind_max)}")


@dataclass(frozen=True)
class NoForecast:
    """Город задан, но Open-Meteo не ответил (сеть, таймаут, мусор). Утро пишет об этом прямо,
    а не «город не задан» — иначе владелец думает, что /city не сохранился (баг 25.11.2026)."""
    city: str

    def line(self) -> str:
        return f"🌤 Погода: {self.city} — прогноз сейчас не получен (Open-Meteo не ответил)"


def wind_text(kmh: float) -> str:
    """Ветер в м/с, словом и эмодзи по шкале Бофорта [решение исполнителя: границы — баллы шкалы;
    м/с — решение владельца 25.11.2026, привычнее по российским прогнозам].
    Open-Meteo отдаёт км/ч (запрос в forecast), здесь пересчёт: 1 м/с = 3,6 км/ч.
    Формат: «💨 ветер 7 м/с (средний)». Границы баллов в узлах — https://weather.metoffice.gov.uk/guides/coast-and-sea/beaufort-scale
    (проверено 21.11.2026; 1 узел = 1,852 км/ч ≈ 0,514 м/с): 4 балла — от 11 уз (≈5,7 м/с), 6 — от 22 уз
    (≈11,3), 8 — от 34 уз (≈17,5). Скорость показываем целым числом, поэтому границы — целые:
    до 5 м/с (0–3) — слабый, 6–10 (4–5) — средний (слово владельца), 11–17 (6–7) — сильный,
    от 18 (8+, шторм) — штормовой. Неточность на краях — доли м/с."""
    ms = round(kmh / 3.6)  # слово и число в строке должны совпадать: 5,6 → «6 м/с (средний)»
    if ms < 6:
        emoji, word = "🍃", "слабый"
    elif ms < 11:
        emoji, word = "💨", "средний"
    elif ms < 18:
        emoji, word = "🌬", "сильный"
    else:
        emoji, word = "🌪", "штормовой"
    return f"{emoji} ветер {ms} м/с ({word})"


def _n(value: float) -> str:
    """Одинаковое округление в строке и в факте для модели: 12 → «12», 12.36 → «12,4»."""
    return f"{value:.0f}" if float(value).is_integer() else f"{value:.1f}".replace(".", ",")


def parse_geocoding(payload: Any) -> City | None:
    """Разбор ответа геокодинга; первый результат с координатами, мусор → None."""
    try:
        results = payload["results"]
        if not isinstance(results, list):
            return None
        for item in results:
            lat, lon = float(item["latitude"]), float(item["longitude"])
            name = str(item.get("name") or "").strip()
            if name and -90 <= lat <= 90 and -180 <= lon <= 180:
                return City(name, lat, lon, str(item.get("admin1") or ""), str(item.get("country") or ""))
    except (TypeError, ValueError, KeyError, IndexError):
        return None
    return None


def parse_forecast(payload: Any) -> Weather | None:
    """Разбор суточного прогноза: берём первый день (с today по границам timezone)."""
    try:
        daily = payload["daily"]
        first = {key: daily[key][0] for key in DAILY}
        now = (payload.get("current") or {}).get("temperature_2m")
        return Weather(float(first["temperature_2m_min"]), float(first["temperature_2m_max"]),
                       float(first["precipitation_probability_max"]), float(first["precipitation_sum"]),
                       int(first["weather_code"]), float(first["wind_speed_10m_max"]),
                       now=float(now) if now is not None else None)
    except (TypeError, ValueError, KeyError, IndexError):
        return None


async def _get_json(url: str, params: dict[str, str | int]) -> Any | None:
    """GET с таймаутом 8 с. Сеть и мусор в JSON → None (лог — только тип ошибки, без токенов)."""
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=TIMEOUT_SEC)) as session:
            async with session.get(url, params=params) as resp:
                if resp.status != 200:
                    log.warning("Open-Meteo: HTTP %s", resp.status)
                    return None
                return await resp.json(content_type=None)
    except (aiohttp.ClientError, TimeoutError, OSError, ValueError) as exc:
        log.warning("Open-Meteo: %s", type(exc).__name__)
        return None


async def geocode(name: str) -> City | None:
    """Найти город по названию; language=ru — русские названия стран и регионов (см.docs выше)."""
    if not name.strip():
        return None
    payload = await _get_json(GEO_URL, {"name": name.strip(), "count": 1, "language": "ru", "format": "json"})
    return parse_geocoding(payload) if payload is not None else None


async def forecast(city: City, tz: str) -> Weather | None:
    """Погода на сегодня в поясе tz. Ошибки → None — утренняя сводка не зависит от сети."""
    payload = await _get_json(FORECAST_URL, {
        "latitude": f"{city.latitude:.4f}", "longitude": f"{city.longitude:.4f}",
        "daily": ",".join(DAILY), "current": "temperature_2m", "timezone": tz, "forecast_days": 1,
        "temperature_unit": "celsius", "wind_speed_unit": "kmh", "precipitation_unit": "mm",
    })
    weather = parse_forecast(payload) if payload is not None else None
    return replace(weather, city=city.name) if weather is not None else None


async def stored_city(settings: Settings) -> City | None:
    """Город из БД; если координаты ещё не сохранены (старая запись), повторяем геокодинг."""
    name = (await settings.get("weather_city") or "").strip()
    if not name:
        return None
    lat_raw, lon_raw = await settings.get("weather_lat"), await settings.get("weather_lon")
    try:
        if lat_raw and lon_raw:
            return City(name, float(lat_raw), float(lon_raw),
                        await settings.get("weather_region") or "", await settings.get("weather_country") or "")
    except ValueError:
        log.warning("weather_lat/weather_lon: не число — повторяем геокодинг")
    return await geocode(name)


async def save_city(settings: Settings, city: City) -> None:
    """Записать найденный город и координаты в settings (одна транзакция на ключ — как остальные)."""
    for key, value in city.settings().items():
        await settings.set(key, value)


async def for_settings(settings: Settings) -> Weather | NoForecast | None:
    """Погода для владельца: город из БД + его текущий часовой пояс.
    None — только если города нет (не задан /city). Город есть, а прогноза нет (сеть, геокодинг старой
    записи не прошёл) → NoForecast: строка утра говорит «не получен», а не «город не задан».
    Прогноз просим до FORECAST_TRIES раз, всего не дольше FORECAST_BUDGET_SEC."""
    name = (await settings.get("weather_city") or "").strip()
    if not name:
        return None
    city = await stored_city(settings)
    if city is None:
        return NoForecast(name)
    tz = await settings.tz()

    async def tries() -> Weather | None:
        for attempt in range(FORECAST_TRIES):
            if attempt:
                await asyncio.sleep(1)  # короткая пауза перед повтором: сбой сети часто разовый
            weather = await forecast(city, tz)
            if weather is not None:
                return weather
        return None

    try:
        weather = await asyncio.wait_for(tries(), timeout=FORECAST_BUDGET_SEC)
    except TimeoutError:
        log.warning("Open-Meteo: нет ответа за %s с", FORECAST_BUDGET_SEC)
        weather = None
    return weather if weather is not None else NoForecast(city.name)
