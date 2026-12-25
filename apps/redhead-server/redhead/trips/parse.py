"""Разбор билетов РЖД и авиаквитанций (PDF) без сети.

Извлечённый текст содержит паспортные данные: он не логируется и не сохраняется.
"""
from __future__ import annotations

import io
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo

from redhead.trips import places

logging.getLogger("pypdf").setLevel(logging.CRITICAL)  # предупреждения могут цитировать содержимое

MAX_PAGES = 5
MAX_CHARS = 50_000


@dataclass
class TripData:
    kind: str  # train | flight
    depart_at: datetime
    arrive_at: datetime | None = None
    number: str = ""
    carriage: str = ""
    seat: str = ""
    from_name: str = ""
    to_name: str = ""


def extract_text(data: bytes) -> str:
    """Текст первых страниц PDF. Любая ошибка — пустая строка."""
    try:
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(data))
        return "\n".join(page.extract_text() or "" for page in reader.pages[:MAX_PAGES])[:MAX_CHARS]
    except Exception as exc:  # noqa: BLE001 — сообщение ошибки может содержать текст билета
        logging.getLogger(__name__).warning("Билет: PDF не прочитан: %s", type(exc).__name__)
        return ""


_MONTHS = {"янв": 1, "фев": 2, "мар": 3, "апр": 4, "мая": 5, "май": 5, "июн": 6, "июл": 7, "авг": 8,
           "сен": 9, "окт": 10, "ноя": 11, "дек": 12, "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5,
           "jun": 6, "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}
_DATE_RE = re.compile(
    r"(?<![\d.])(?:(\d{1,2})\.(\d{2})\.(\d{4}|\d{2})(?![\d.]*\d)"
    r"|(\d{1,2})[ \-]?((?:" + "|".join(_MONTHS) + r")[а-яa-z]{0,5})\.?(?:[ \-]?(\d{4}|\d{2})(?![\d:]))?)",
    re.IGNORECASE)
_TIME_RE = re.compile(r"(?<![\d:.])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])")
_DATE_VALUE = r"(?:\d{1,2}\.\d{2}\.\d{2,4}|\d{1,2}[ \-]?[а-яa-z]{3,8}[ \-]?\d{2,4})(?:[ ,]+\d{1,2}:\d{2}(?::\d{2})?)?"
# Даты рождения, оформления, покупки — не время поездки
_IGNORED_DATE_RE = re.compile(
    r"(?:рожд|birth|\bdob\b|д\.\s?р\.|оформлен|покупк|выдач|выдан|продаж|оплат|issued|date of issue|"
    r"booking date|payment)[^\d\n]{0,30}\n?[^\d\n]{0,10}" + _DATE_VALUE, re.IGNORECASE)
# Паспорта, номера билетов и прочие длинные числа
_NUMBERS_RE = re.compile(r"(?<![\d.:])(?:\d{2} ?\d{2} \d{6}|\d{3}[ \-]?\d{10}|\d{6,})(?![\d.:])")


def _blank(match: re.Match) -> str:
    return " " * len(match.group(0))


def _scrub(text: str) -> str:
    text = text.replace("\xa0", " ").replace("ё", "е").replace("Ё", "Е")
    text = re.sub(r"[ \t]+", " ", text)
    return _NUMBERS_RE.sub(_blank, _IGNORED_DATE_RE.sub(_blank, text))


@dataclass
class _Stamp:
    """Дата и время в тексте (без пояса)."""
    start: int
    end: int
    value: datetime


def _dates(text: str, now: datetime) -> list[tuple[int, int, datetime]]:
    out = []
    for m in _DATE_RE.finditer(text):
        if m.group(1):
            day, month, year = int(m.group(1)), int(m.group(2)), m.group(3)
        else:
            day, month, year = int(m.group(4)), _MONTHS[m.group(5)[:3].lower()], m.group(6)
        try:
            if year is None:
                value = datetime(now.year, month, day)
                if value.date() < (now - timedelta(days=2)).date():
                    value = value.replace(year=now.year + 1)
            else:
                value = datetime(int(year) + (2000 if len(year) == 2 else 0), month, day)
        except ValueError:
            continue
        if now.year - 1 <= value.year <= now.year + 2:
            out.append((m.start(), m.end(), value))
    return out


def _columns(text: str, dates: list, times: list) -> list[_Stamp]:
    """Колонки: N дат подряд, за ними N времён подряд — сопоставляем по порядку."""
    def adjacent(left: tuple, right: tuple, limit: int = 8) -> bool:
        gap = text[left[1]:right[0]]
        return left[1] <= right[0] and len(gap) <= limit and not re.search(r"\d", gap)

    i = 0
    while i < len(dates):
        j = i
        while j + 1 < len(dates) and adjacent(dates[j], dates[j + 1]):
            j += 1
        size = j - i + 1
        k = next((n for n, t in enumerate(times) if adjacent(dates[j], t, 40)), None)
        if size > 1 and k is not None:
            group = times[k:k + size]
            if len(group) == size and all(adjacent(x, y) for x, y in zip(group, group[1:])):
                return [_Stamp(d[0], t[1], d[2].replace(hour=t[2], minute=t[3]))
                        for d, t in zip(dates[i:j + 1], group)]
        i = j + 1
    return []


def _pairs(text: str, dates: list, times: list, time_first: bool) -> tuple[list[_Stamp], int]:
    """Пары «дата время» или «время дата» и суммарное расстояние внутри пар."""
    used: set[int] = set()
    out: list[_Stamp] = []
    total = 0
    for i, (start, end, value) in enumerate(dates):
        if time_first:
            found = next((t for t in reversed(times) if t[0] not in used and start - 8 <= t[1] <= start
                          and not re.search(r"\d", text[t[1]:start])), None)
        else:
            next_start = dates[i + 1][0] if i + 1 < len(dates) else len(text)
            found = next((t for t in times if t[0] not in used and end <= t[0] < min(end + 20, next_start)
                          and not re.search(r"\d", text[end:t[0]])), None)
        if found is not None:
            used.add(found[0])
            total += start - found[1] if time_first else found[0] - end
            out.append(_Stamp(min(start, found[0]), max(end, found[1]),
                              value.replace(hour=found[2], minute=found[3])))
    return out, total


def _stamps(text: str, now: datetime) -> list[_Stamp]:
    dates = _dates(text, now)
    times = [(m.start(), m.end(), int(m.group(1)), int(m.group(2))) for m in _TIME_RE.finditer(text)]
    columns = _columns(text, dates, times)
    if columns:
        return columns
    # Порядок один на весь билет: где пар больше, при равенстве — где они теснее
    out, _ = max((_pairs(text, dates, times, first) for first in (False, True)),
                 key=lambda x: (len(x[0]), -x[1]))
    if not out and dates and len(dates) == len(times):  # все даты, потом все времена вразбивку
        out = [_Stamp(d[0], t[1], d[2].replace(hour=t[2], minute=t[3])) for d, t in zip(dates, times)]
    return out


def _labelled(text: str, stamps: list[_Stamp], label: str, skip: _Stamp | None = None) -> _Stamp | None:
    for m in re.finditer(label, text, re.IGNORECASE):
        for s in stamps:
            if s is not skip and m.end() <= s.start < m.end() + 90 and (skip is None or s.value != skip.value):
                return s
    return None


def _zone(text: str, stamp_end: int, place: str, moscow: bool) -> tzinfo:
    mark = re.match(r"[ (\[]{0,3}(?:по )?(?:мск|msk|московск)[а-я]*(?: ?([+\-]) ?(\d{1,2}))?",
                    text[stamp_end:stamp_end + 30], re.IGNORECASE)
    if mark:
        if mark.group(1):
            return timezone(timedelta(hours=3 + int(mark.group(1) + mark.group(2))))
        return ZoneInfo(places.DEFAULT_TZ)
    return ZoneInfo(places.DEFAULT_TZ if moscow else places.zone_for(place))


def _title(name: str) -> str:
    name = " ".join(name.split()).strip(" -—–,.;:()")
    return (name.title() if name.isupper() or name.islower() else name)[:60]


_ARROW = r"\s*(?:→|—|–|->| - )\s*"


def _route(text: str) -> tuple[str, str]:
    """Откуда и куда: подписи полей, строка «А — Б», коды аэропортов, затем города по порядку."""
    ends = []
    for label, loose in ((r"(?:станци[яи] отправления|пункт отправления|откуда|\bfrom\b)",
                          r"станци|пункт"),
                         (r"(?:станци[яи] (?:назначения|прибытия)|пункт (?:назначения|прибытия)|\bкуда\b|\bto\b)",
                          r"станци|пункт")):
        value = ""
        for m in re.finditer(label + r"(?:[ ]?/[ ]?[A-Za-z]+)?[ :]*\n?[ ]*([А-ЯA-Z][^\n,|(:/]{1,40})",
                             text, re.IGNORECASE):
            candidate = m.group(1)
            if places.find_cities(candidate) or (re.match(loose, m.group(0), re.IGNORECASE)
                                                 and re.match(r"[А-Я]", candidate)
                                                 and not re.match(r"(?i)(станци|пункт|отправ|прибыт)", candidate)):
                value = _title(candidate)
                break
        ends.append(value)
    if all(ends):
        return ends[0], ends[1]
    for line in text.splitlines():
        parts = re.split(_ARROW, line)
        if len(parts) == 2 and all(places.find_cities(p) for p in parts):
            return _title(re.sub(r"\([^)]*\)", "", parts[0])), _title(re.sub(r"\([^)]*\)", "", parts[1]))
    codes = list(dict.fromkeys(c for c in re.findall(r"\b[A-Z]{3}\b", text) if c in places.IATA))
    if len(codes) >= 2:
        return _title(places.IATA[codes[0]]), _title(places.IATA[codes[1]])
    cities: list[str] = []
    for line in text.splitlines():
        if re.search(r"(?i)авиакомпан|перевозчик|адрес|\bооо\b|\bоао\b|\bпао\b|\bао\b|ржд|фпк", line):
            continue
        cities += [c for _, c in places.find_cities(line) if c not in cities]
    if len(cities) >= 2:
        return _title(cities[0]), _title(cities[1])
    return ends[0], ends[1]


def _first(pattern: str, text: str) -> str:
    m = re.search(pattern, text, re.IGNORECASE)
    return m.group(1).upper() if m else ""


def parse_text(raw: str, now: datetime) -> TripData | None:
    """Поездка из текста билета. None — не нашли дату и время отправления."""
    text = _scrub(raw)
    stamps = _stamps(text, now)
    if not stamps:
        return None
    dep_label = r"отправл|вылет(?!а за)|departure|отпр\."
    arr_label = r"прибыти|прибыт\.|прилет|arrival|приб\."
    dep = _labelled(text, stamps, dep_label) or stamps[0]
    arr = _labelled(text, stamps, arr_label, skip=dep)
    if arr is None or arr.value <= dep.value - timedelta(hours=14):
        arr = next((s for s in stamps if s.start > dep.start and s.value != dep.value), None)
    if arr is None:  # одна дата и два времени
        m = _TIME_RE.search(text, dep.end, dep.end + 100)
        if m:
            value = dep.value.replace(hour=int(m.group(1)), minute=int(m.group(2)))
            if value <= dep.value:
                value += timedelta(days=1)
            arr = _Stamp(m.start(), m.end(), value)

    train = bool(re.search(r"поезд|вагон|\bржд\b|\btrain\b", text, re.IGNORECASE))
    kind = "train" if train else "flight"
    origin, destination = _route(text)
    # «время отправления и прибытия указано московское» — для всего билета
    moscow = bool(re.search(r"врем[яе][^\n.]{0,60}московск|московск(?:ое|ому) врем", text, re.IGNORECASE))
    depart_at = dep.value.replace(tzinfo=_zone(text, dep.end, origin, moscow))
    arrive_at = None
    if arr is not None:
        arrive_at = arr.value.replace(tzinfo=_zone(text, arr.end, destination, moscow))
        if not depart_at < arrive_at < depart_at + timedelta(days=8):
            arrive_at = None

    data = TripData(kind, depart_at, arrive_at, from_name=origin, to_name=destination)
    if train:
        data.number = _first(r"(?:поезд|\btrain\b)[^\d]{0,25}?(?<!\d)(\d{3}[А-ЯA-Z]{0,2})(?![\dА-ЯA-Z:.])", text)
        table = re.search(r"вагон(?: ?/ ?(?:car|coach))?\s+место(?: ?/ ?seat)?\s+(\d{1,2})\s+(\d{1,3})(?![\d:.])",
                          text, re.IGNORECASE)
        if table:
            data.carriage, data.seat = table.group(1), table.group(2)
        else:
            data.carriage = _first(r"(?:вагон|\bcar\b|\bcoach\b)(?: ?/ ?(?:car|coach))?[ :№\n]{0,6}(\d{1,2})(?![\d:.])", text)
            data.seat = _first(r"(?:\bместо\b|\bместа\b|\bseat\b)(?: ?/ ?seat)?[ :№\n]{0,6}(\d{1,3})(?![\d:.])", text)
    else:
        number = re.search(r"(?:рейс|flight)(?: ?/ ?flight)?[ :№\n]{0,8}([A-ZА-Я][A-ZА-Я0-9]|[0-9][A-ZА-Я])[ \-]?(\d{2,4})(?!\d)",
                           text, re.IGNORECASE) \
            or re.search(r"\b(UT|SU|S7|DP|U6|N4|5N|WZ|FV|D2|YC|ЮТ)[ \-]?(\d{2,4})\b", text)
        if number:
            data.number = f"{number.group(1).upper()}-{number.group(2)}"
        data.seat = _first(r"(?:\bместо\b|\bseat\b)(?: ?/ ?seat)?[ :№\n]{0,6}(\d{1,2}[A-KА-Е])(?![\w:.])", text)
    return data


def parse_ticket(data: bytes, now: datetime) -> TripData | None:
    return parse_text(extract_text(data), now)


_MANUAL_RE = re.compile(
    r"^поездка\s+(поезд|самолет|рейс)\s+(?:(?!\d{1,2}\.\d{1,2}[ .])(\S+)\s+)?"
    r"(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\s+(\d{1,2}):(\d{2})"
    r"(?:\s*[-—–]\s*(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\s+(\d{1,2}):(\d{2}))?"
    r"\s+(.+?)(?:\s+[-—–]\s+|\s*→\s*)(.+)$", re.IGNORECASE)


def parse_manual(text: str, now: datetime) -> TripData | None:
    """«поездка поезд 12.01 14:30 - 13.01 08:15 Пенза - Москва» (время — местное)."""
    m = _MANUAL_RE.match(text.strip().replace("ё", "е"))
    if not m:
        return None
    kind = "train" if m.group(1).lower() == "поезд" else "flight"
    origin, destination = _title(m.group(13)), _title(m.group(14))

    def stamp(first: int, place: str, after: datetime) -> datetime:
        day, month, year, hour, minute = m.group(*range(first, first + 5))
        zone = ZoneInfo(places.zone_for(place))
        value = datetime(int(year or after.year), int(month), int(day), int(hour), int(minute), tzinfo=zone)
        if year is None and value < after - timedelta(days=1):
            value = value.replace(year=value.year + 1)
        return value

    try:
        depart_at = stamp(3, origin, now)
        arrive_at = stamp(8, destination, depart_at) if m.group(8) else None
    except ValueError:
        return None
    if arrive_at is not None and arrive_at <= depart_at:
        return None
    return TripData(kind, depart_at, arrive_at, number=(m.group(2) or "").upper()[:12],
                    from_name=origin, to_name=destination)
