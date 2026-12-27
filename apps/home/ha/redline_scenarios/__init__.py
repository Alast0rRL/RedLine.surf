"""Сценарии из Яндекса для Redline Home: список и запуск.

Интеграция Yandex.Station свои сценарии в Home Assistant не отдаёт, поэтому берём
её уже открытую сессию. Своего входа и своих ключей здесь нет.
Доступ — только с токеном Home Assistant (как у всех /api/*).

Установка: папку в config/custom_components/, строка `redline_scenarios:` в configuration.yaml.
"""
from http import HTTPStatus

from homeassistant.components.http import HomeAssistantView

DOMAIN = "redline_scenarios"
URL = "https://iot.quasar.yandex.ru/m/user/scenarios"


def _quasar(hass):
    return next(
        (q for q in hass.data.get("yandex_station", {}).values() if hasattr(q, "load_scenarios")),
        None,
    )


async def _scenarios(quasar):
    await quasar.load_scenarios()
    # «ХА …» — служебные сценарии самой интеграции (команды колонкам)
    return [s for s in quasar.scenarios if not s.get("name", "").startswith("ХА ")]


class ListView(HomeAssistantView):
    url = "/api/redline_scenarios"
    name = "api:redline_scenarios"

    async def get(self, request):
        quasar = _quasar(request.app["hass"])
        if quasar is None:
            return self.json_message("Яндекс не подключён", HTTPStatus.SERVICE_UNAVAILABLE)
        return self.json(
            [
                {"id": s["id"], "name": s.get("name", ""), "active": s.get("is_active", True)}
                for s in await _scenarios(quasar)
            ]
        )


class RunView(HomeAssistantView):
    url = "/api/redline_scenarios/{sid}/run"
    name = "api:redline_scenarios:run"

    async def post(self, request, sid):
        quasar = _quasar(request.app["hass"])
        if quasar is None:
            return self.json_message("Яндекс не подключён", HTTPStatus.SERVICE_UNAVAILABLE)
        if not any(s["id"] == sid for s in await _scenarios(quasar)):
            return self.json_message("Нет такого сценария", HTTPStatus.NOT_FOUND)
        response = await quasar.session.post(f"{URL}/{sid}/actions")
        result = await response.json()
        if result.get("status") != "ok":
            return self.json_message("Яндекс не запустил сценарий", HTTPStatus.BAD_GATEWAY)
        return self.json({"ok": True})


async def async_setup(hass, config):
    hass.http.register_view(ListView())
    hass.http.register_view(RunView())
    return True
