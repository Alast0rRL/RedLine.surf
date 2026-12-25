"""Офлайн-карта: города/станции и коды аэропортов IATA → часовой пояс IANA."""
from __future__ import annotations

import re

DEFAULT_TZ = "Europe/Moscow"

_BY_ZONE = {
    "Europe/Kaliningrad": "калининград",
    "Europe/Moscow": "москва,санкт-петербург,петербург,нижний новгород,великий новгород,казань,пенза,сочи,адлер,"
                     "краснодар,ростов,воронеж,ярославль,тула,рязань,тверь,владимир,смоленск,брянск,курск,белгород,"
                     "орел,калуга,липецк,тамбов,иваново,кострома,вологда,архангельск,мурманск,петрозаводск,псков,"
                     "сыктывкар,киров,чебоксары,йошкар-ола,саранск,минеральные воды,пятигорск,кисловодск,"
                     "ставрополь,махачкала,грозный,владикавказ,нальчик,анапа,новороссийск,симферополь,кузнецк,"
                     "рузаевка,сызрань,арзамас,муром",
    "Europe/Volgograd": "волгоград",
    "Europe/Saratov": "саратов",
    "Europe/Ulyanovsk": "ульяновск",
    "Europe/Astrakhan": "астрахань",
    "Europe/Samara": "самара,тольятти,ижевск",
    "Asia/Yekaterinburg": "екатеринбург,тюмень,челябинск,пермь,уфа,оренбург,курган,сургут,нижневартовск,"
                          "ханты-мансийск,новый уренгой,ноябрьск,салехард,магнитогорск,нижний тагил,тобольск,когалым",
    "Asia/Omsk": "омск",
    "Asia/Novosibirsk": "новосибирск",
    "Asia/Barnaul": "барнаул",
    "Asia/Tomsk": "томск",
    "Asia/Novokuznetsk": "кемерово,новокузнецк",
    "Asia/Krasnoyarsk": "красноярск,абакан,норильск",
    "Asia/Irkutsk": "иркутск,улан-удэ,братск",
    "Asia/Yakutsk": "чита,якутск,благовещенск",
    "Asia/Vladivostok": "владивосток,хабаровск",
    "Asia/Sakhalin": "южно-сахалинск",
    "Asia/Kamchatka": "петропавловск-камчатский",
}
CITIES: dict[str, str] = {city: zone for zone, names in _BY_ZONE.items() for city in names.split(",")}

_AIRPORTS = (
    "SVO:москва,DME:москва,VKO:москва,ZIA:москва,LED:санкт-петербург,KGD:калининград,KZN:казань,PEZ:пенза,"
    "AER:сочи,KRR:краснодар,ROV:ростов,VOZ:воронеж,GOJ:нижний новгород,MRV:минеральные воды,STW:ставрополь,"
    "MCX:махачкала,GRV:грозный,OGZ:владикавказ,NAL:нальчик,AAQ:анапа,SIP:симферополь,ARH:архангельск,"
    "MMK:мурманск,PES:петрозаводск,SCW:сыктывкар,KVX:киров,CSY:чебоксары,VOG:волгоград,GSV:саратов,"
    "ULV:ульяновск,ASF:астрахань,KUF:самара,IJK:ижевск,SVX:екатеринбург,TJM:тюмень,CEK:челябинск,PEE:пермь,"
    "UFA:уфа,REN:оренбург,SGC:сургут,NJC:нижневартовск,HMA:ханты-мансийск,NUX:новый уренгой,NOJ:ноябрьск,"
    "SLY:салехард,MQF:магнитогорск,TOX:тобольск,KGP:когалым,OMS:омск,OVB:новосибирск,BAX:барнаул,TOF:томск,"
    "KEJ:кемерово,NOZ:новокузнецк,KJA:красноярск,ABA:абакан,NSK:норильск,IKT:иркутск,UUD:улан-удэ,BTK:братск,"
    "HTA:чита,YKS:якутск,BQS:благовещенск,VVO:владивосток,KHV:хабаровск,UUS:южно-сахалинск,"
    "PKC:петропавловск-камчатский"
)
IATA: dict[str, str] = dict(pair.split(":") for pair in _AIRPORTS.split(","))

# Длинные названия первыми: «нижний новгород» раньше «новгород»
_CITY_RE = re.compile(
    r"(?<![а-яa-z])(" + "|".join(sorted(map(re.escape, CITIES), key=len, reverse=True)) + r")(?![а-яa-z])")


def norm(text: str) -> str:
    return text.lower().replace("ё", "е")


def find_cities(text: str) -> list[tuple[int, str]]:
    """Известные города в тексте: [(позиция, название)] по порядку."""
    return [(m.start(), m.group(1)) for m in _CITY_RE.finditer(norm(text))]


def zone_for(place: str) -> str:
    """Пояс по названию станции, города или коду аэропорта. Неизвестное — Москва."""
    code = place.strip().upper()
    if code in IATA:
        return CITIES[IATA[code]]
    found = find_cities(place)
    return CITIES[found[0][1]] if found else DEFAULT_TZ
