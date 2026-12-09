"""Погода: разбор ответов Open-Meteo, коды WMO, геокодинг, отказ без сети (заглушки)."""
import aiohttp
import pytest

from redhead.settings_repo import Settings
from redhead.weather import (WMO_RU, wind_text, City, NoForecast, Weather, forecast, for_settings, geocode,
                          parse_forecast, parse_geocoding, save_city)

TZ = "Etc/GMT-3"


def geo_payload():
    return {"results": [{
        "id": 1, "name": "Москва", "latitude": 55.75, "longitude": 37.62,
        "admin1": "Москва", "country": "Россия", "timezone": "Europe/Moscow",
    }]}


def forecast_payload():
    return {"daily": {
        "time": ["2026-11-18"],
        "temperature_2m_min": [-2.4], "temperature_2m_max": [5.0],
        "precipitation_probability_max": [70], "precipitation_sum": [3.5],
        "weather_code": [61], "wind_speed_10m_max": [18.2],
    }}


def test_parse_geocoding():
    city = parse_geocoding(geo_payload())
    assert city == City("Москва", 55.75, 37.62, "Москва", "Россия")
    assert city.title() == "Москва, Москва, Россия"
    assert parse_geocoding({"results": []}) is None
    assert parse_geocoding({"error": True, "reason": "bad"}) is None
    assert parse_geocoding({"results": [{"name": "", "latitude": 1, "longitude": 2}]}) is None


def test_wmo_codes_and_lines():
    assert WMO_RU[0] == "☀️ Ясно" and WMO_RU[61] == "🌧 Небольшой дождь"
    assert WMO_RU[95] == "⛈ Гроза" and WMO_RU[99] == "⛈ Гроза с градом"
    weather = parse_forecast(forecast_payload())
    assert weather is not None
    assert weather.text == "🌧 Небольшой дождь"
    # Сначала температура, потом небо и вероятность осадков, потом ветер с силой в скобках
    assert weather.line() == "🌡 -2,4…5 °C · 🌧 небольшой дождь, осадки 70% · 🍃 ветер 5 м/с (слабый)"
    assert Weather(-3, 2, 20, 0, 73, 25, "Москва").line() == \
        "🌡 Москва: -3…2 °C · ❄️ снег, осадки 20% · 💨 ветер 7 м/с (средний)"
    assert Weather(1, 4, 90, 9, 99, 50, "Сочи").line() == \
        "🌡 Сочи: 1…4 °C · ⛈ гроза с градом, осадки 90% · 🌬 ветер 14 м/с (сильный)"
    assert Weather(0, 3, 60, 1, 3, 10, "Москва").line() == \
        "🌡 Москва: 0…3 °C · ☁️ пасмурно, осадки 60% · 🍃 ветер 3 м/с (слабый)"
    assert parse_forecast({}) is None
    unknown = parse_forecast({**forecast_payload(), "daily": {**forecast_payload()["daily"],
                                                             "weather_code": [999]}})
    assert unknown is not None and unknown.text == "🌤 Погода"


async def test_geocode_and_forecast_params(monkeypatch):
    calls = []
    payloads = [geo_payload(), forecast_payload()]

    async def fake_get(url, params):
        calls.append((url, params))
        return payloads.pop(0)

    monkeypatch.setattr("redhead.weather._get_json", fake_get)
    city = await geocode("Москва")
    assert city is not None and city.name == "Москва"
    assert calls[0][0].endswith("/v1/search")
    assert calls[0][1] == {"name": "Москва", "count": 1, "language": "ru", "format": "json"}
    weather = await forecast(city, TZ)
    assert weather is not None and weather.city == "Москва"
    assert calls[1][0].endswith("/v1/forecast")
    assert calls[1][1]["timezone"] == TZ and calls[1][1]["forecast_days"] == 1
    assert calls[1][1]["daily"] == "temperature_2m_min,temperature_2m_max,precipitation_probability_max," \
                                   "precipitation_sum,weather_code,wind_speed_10m_max"


async def test_network_errors_are_none(monkeypatch):
    # Ломаем сам aiohttp, чтобы проверить catch внутри _get_json, а не обход параметра
    class BrokenSession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        def get(self, *args, **kwargs):
            raise aiohttp.ClientError("нет сети")

    monkeypatch.setattr(aiohttp, "ClientSession", lambda *args, **kwargs: BrokenSession())
    assert await geocode("Москва") is None
    assert await forecast(City("Москва", 55.75, 37.62), TZ) is None
    assert await geocode("  ") is None


async def test_for_settings_without_city_and_with_saved_city(db, monkeypatch):
    settings = Settings(db, TZ)
    assert await for_settings(settings) is None  # /city ещё не вызывали

    async def fake_get(url, params):
        return forecast_payload()

    monkeypatch.setattr("redhead.weather._get_json", fake_get)
    await save_city(settings, City("Москва", 55.75, 37.62, "Москва", "Россия"))
    assert await settings.get("weather_lat") == "55.7500"
    assert await settings.get("weather_city") == "Москва"
    weather = await for_settings(settings)
    assert weather is not None and weather.city == "Москва" and weather.code == 61


def test_wind_text_beaufort():
    """Границы — баллы Бофорта (Met Office) в целых м/с: средний от 6, сильный от 11, штормовой от 18.
    На вход — км/ч (как отдаёт Open-Meteo): 1 м/с = 3,6 км/ч."""
    assert wind_text(0) == "🍃 ветер 0 м/с (слабый)" and wind_text(19.7).endswith("5 м/с (слабый)")   # 5,47
    assert wind_text(19.9).endswith("6 м/с (средний)") and wind_text(37.7).endswith("10 м/с (средний)")  # 5,53 и 10,47
    assert wind_text(39.6) == "🌬 ветер 11 м/с (сильный)"
    assert wind_text(62.9).endswith("17 м/с (сильный)")                                                  # 17,47
    assert wind_text(63.0) == "🌪 ветер 18 м/с (штормовой)"                                              # 17,5


async def test_for_settings_city_set_but_no_forecast(db, monkeypatch):
    """Баг 25.11.2026: город задан, Open-Meteo не ответил — утро писало «город не задан».
    Теперь — NoForecast с именем города, и перед этим один повтор запроса."""
    settings = Settings(db, TZ)
    await save_city(settings, City("Москва", 55.75, 37.62, "Москва", "Россия"))
    calls = []

    async def fail_get(url, params):
        calls.append(url)
        return None

    monkeypatch.setattr("redhead.weather._get_json", fail_get)
    monkeypatch.setattr("redhead.weather.asyncio.sleep", _no_sleep)
    result = await for_settings(settings)
    assert result == NoForecast("Москва") and len(calls) == 2
    assert "не задан" not in result.line() and "Москва" in result.line()

    # Первая попытка сорвалась, вторая удалась — обычная строка погоды
    payloads = [None, forecast_payload()]

    async def flaky_get(url, params):
        return payloads.pop(0)

    monkeypatch.setattr("redhead.weather._get_json", flaky_get)
    weather = await for_settings(settings)
    assert isinstance(weather, Weather) and weather.city == "Москва"


async def test_for_settings_slow_api_gives_no_forecast(db, monkeypatch):
    """Зависший запрос не съедает внешний таймаут утра: по бюджету — NoForecast, не None."""
    import asyncio
    settings = Settings(db, TZ)
    await save_city(settings, City("Москва", 55.75, 37.62))

    async def hang(url, params):
        await asyncio.Event().wait()

    monkeypatch.setattr("redhead.weather._get_json", hang)
    monkeypatch.setattr("redhead.weather.FORECAST_BUDGET_SEC", 0.05)
    assert await for_settings(settings) == NoForecast("Москва")


async def _no_sleep(_seconds):
    return None
