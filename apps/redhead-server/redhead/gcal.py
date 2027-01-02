"""Google Календарь: только чтение — где сейчас владелец и сколько дней прошло / осталось.

Как владелец ведёт календарь (посмотрено 21.11.2026): в основном календаре долгие события «на весь
день» отмечают, где он находится — «ВАХТА» 11.11–25.12, «ДОМ» 26.12–11.01 и т. п. Однодневные
события на весь день («ДР», «Спишется мегафон») — это не место, а напоминания. Поэтому «пребывание»
(Stay) здесь — событие на весь день длиной от MIN_STAY_DAYS дней. Название берём как есть: Мари не
угадывает, что значит «ВАХТА» или «ПИТЕР», а просто называет его.

Факты по API проверены на официальных страницах 21.11.2026:
* список событий — https://developers.google.com/workspace/calendar/api/v3/reference/events/list :
  GET https://www.googleapis.com/calendar/v3/calendars/calendarId/events, calendarId «primary» —
  основной календарь; timeMin — «Lower bound (exclusive) for an event's end time», timeMax — «Upper
  bound (exclusive) for an event's start time», оба RFC 3339 со смещением; singleEvents=true
  разворачивает повторы, orderBy=startTime доступен только вместе с ним; maxResults по умолчанию 250;
  nextPageToken — следующая страница; отменённые события без showDeleted не приходят;
  достаточно области calendar.readonly;
* событие — https://developers.google.com/workspace/calendar/api/v3/reference/events :
  у события на весь день start.date / end.date в виде «yyyy-mm-dd», end — «(exclusive)»: событие
  11.11–25.12 приходит с end.date = 2026-12-26.

Токен — тот же файл authorized_user, что у Google Tasks (tools/google_tasks_auth.py выдаёт обе
области). Старый токен только с tasks.readonly получит 403 → None → «нет доступа» в приветствии.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import date, datetime, time as dtime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from redhead.gtasks import GoogleTasksClient

log = logging.getLogger(__name__)

EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events"
MIN_STAY_DAYS = 2      # событие на весь день короче — напоминание, а не место
LOOKAHEAD_DAYS = 120   # насколько вперёд искать следующий период («до вахты 12 дней»)
SESSION_WORD = "СЕССИЯ"  # событие «Сессия …» на весь день — учебная сессия (SPEC Мари 3.0, 4.2)
EVENT_DAYS = 7         # на сколько дней вперёд показывать события на утренней странице
MAX_PAGES = 10         # защита от бесконечного pageToken: 10 × 250 событий


@dataclass(frozen=True)
class Stay:
    """Пребывание: title — название события, first/last — первый и последний день включительно."""
    title: str
    first: date
    last: date

    @property
    def total(self) -> int:
        """Сколько всего дней (11.11–25.12 → 45)."""
        return (self.last - self.first).days + 1

    def day_no(self, today: date) -> int:
        """Какой сегодня день по счёту: первый день — 1."""
        return (today - self.first).days + 1

    def left(self, today: date) -> int:
        """Сколько дней осталось после сегодняшнего (в последний день — 0)."""
        return (self.last - today).days


@dataclass(frozen=True)
class Event:
    """Короткое событие календаря (не пребывание): time — «ЧЧ:ММ» начала, у события на весь день None."""
    title: str
    day: date
    time: str | None = None


@dataclass(frozen=True)
class Where:
    """Где владелец сегодня. ok=False — календарь недоступен (нет токена, нет области, сеть)."""
    today: date
    current: Stay | None = None
    next: Stay | None = None
    ok: bool = True
    home: Stay | None = None  # ближайший будущий «ДОМ» — для /home; next может быть и «ПИТЕР»
    session: Stay | None = None  # идущая или ближайшая учебная сессия (событие со словом «Сессия»)
    vahta: Stay | None = None  # идущая или ближайшая «ВАХТА» — сроки на утренней странице
    events: tuple[Event, ...] = field(default=(), compare=False)  # короткие события ближайших дней, по времени


def _all_day(event: dict[str, Any], min_days: int = MIN_STAY_DAYS) -> Stay | None:
    """Событие → Stay, если это событие на весь день длиной от min_days; иначе None."""
    if event.get("status") == "cancelled":
        return None
    start, end = event.get("start") or {}, event.get("end") or {}
    title = str(event.get("summary") or "").strip()
    if not title or not isinstance(start.get("date"), str) or not isinstance(end.get("date"), str):
        return None  # у событий со временем вместо date — dateTime
    try:
        first = date.fromisoformat(start["date"])
        last = date.fromisoformat(end["date"]) - timedelta(days=1)  # end.date исключительный
    except ValueError:
        return None
    if (last - first).days + 1 < min_days:
        return None
    return Stay(title, first, last)


def _timed_session(event: dict[str, Any], tz_name: str) -> Stay | None:
    """Событие со временем → Stay сессии, если это «Сессия» с dateTime; иначе None."""
    if event.get("status") == "cancelled":
        return None
    start, end = event.get("start") or {}, event.get("end") or {}
    title = str(event.get("summary") or "").strip()
    if not title or SESSION_WORD not in title.upper():
        return None
    if not isinstance(start.get("dateTime"), str) or not isinstance(end.get("dateTime"), str):
        return None
    try:
        tz = ZoneInfo(tz_name)
        start_dt = datetime.fromisoformat(start["dateTime"]).astimezone(tz)
        end_dt = datetime.fromisoformat(end["dateTime"]).astimezone(tz)
    except (ValueError, KeyError):
        return None
    first = start_dt.date()
    last = end_dt.date()
    # Конец ровно в полночь по местному времени — это уже не этот день (как exclusive end у all-day)
    if end_dt.timetz().replace(tzinfo=None) == dtime(0, 0) and last > first:
        last = last - timedelta(days=1)
    if last < first:
        last = first
    return Stay(title, first, last)


def _event(raw: dict[str, Any], tz: ZoneInfo) -> Event | None:
    """Событие одного дня → Event; пребывания, отменённые и битые → None."""
    title = str(raw.get("summary") or "").strip()
    if not title or raw.get("status") == "cancelled":
        return None
    day = _all_day(raw, 1)
    if day is not None:
        return Event(title, day.first) if day.total < MIN_STAY_DAYS else None
    try:
        start, end = (datetime.fromisoformat(raw[k]["dateTime"]).astimezone(tz) for k in ("start", "end"))
    except (KeyError, TypeError, ValueError):
        return None
    if end - start >= timedelta(days=1):
        return None
    return Event(title, start.date(), f"{start:%H:%M}")


def near_events(events: list[Any], today: date, tz: str) -> tuple[Event, ...]:
    """События от сегодня на EVENT_DAYS вперёд; внутри дня сначала на весь день, потом по времени."""
    found = [e for e in (_event(raw, ZoneInfo(tz)) for raw in events if isinstance(raw, dict))
             if e is not None and today <= e.day <= today + timedelta(days=EVENT_DAYS)]
    return tuple(sorted(found, key=lambda e: (e.day, e.time or "")))


def parse_where(events: list[Any], today: date, tz: str = "UTC") -> Where:
    """Текущее место — пребывание, в которое попадает сегодня; следующее — ближайшее после него.

    Если пребывания пересекаются (например, «ПИТЕР» внутри «ДОМ»), текущим считаем начавшееся
    позже: оно уточняет более общее. Следующее ищем после конца текущего, иначе после сегодня.
    """
    # Сессия — отдельно: она идёт поверх вахты или дома и не должна становиться «текущим местом»,
    # иначе счёт «до дома / до вахты» сломается. Сессия может длиться и один день (экзамен).
    is_session = lambda title: SESSION_WORD in title.upper()  # noqa: E731
    stays = [s for s in (_all_day(e) for e in events if isinstance(e, dict))
             if s is not None and not is_session(s.title)]
    sessions = [s for s in (_all_day(e, 1) for e in events if isinstance(e, dict))
                if s is not None and is_session(s.title) and s.last >= today]
    timed = [s for s in (_timed_session(e, tz) for e in events if isinstance(e, dict))
             if s is not None and s.last >= today]
    sessions = sessions + timed
    session = min(sessions, key=lambda s: s.first) if sessions else None
    covering = [s for s in stays if s.first <= today <= s.last]
    current = max(covering, key=lambda s: (s.first, -s.total)) if covering else None
    after = current.last if current else today
    upcoming = sorted((s for s in stays if s.first > after), key=lambda s: (s.first, s.title))
    homes = [s for s in stays if s.first > today and s.title.upper() == HOME]
    home = min(homes, key=lambda s: s.first) if homes else None
    vahtas = [s for s in stays if s.last >= today and s.title.upper() == VAHTA]
    vahta = min(vahtas, key=lambda s: s.first) if vahtas else None
    return Where(today, current, upcoming[0] if upcoming else None, home=home, session=session, vahta=vahta,
                 events=near_events(events, today, tz))


class GoogleCalendarClient(GoogleTasksClient):
    """Read-only клиент Календаря: токен и запросы — из GoogleTasksClient, каждая ошибка → None."""

    label = "Google Календарь"

    async def where(self, tz: str) -> Where | None:
        """Где владелец сегодня по поясу tz. Нет токена / нет доступа / ошибка → None."""
        token = await self._access_token()
        if token is None:
            return None
        local = self.clock().astimezone(ZoneInfo(tz))
        today = local.date()
        # timeMin ограничивает конец события: берём всё, что заканчивается после начала сегодняшнего дня
        time_min = datetime.combine(today, dtime(0, 0), tzinfo=local.tzinfo).isoformat()
        time_max = datetime.combine(today + timedelta(days=LOOKAHEAD_DAYS), dtime(0, 0),
                                    tzinfo=local.tzinfo).isoformat()
        events: list[Any] = []
        page: str | None = None
        for _ in range(MAX_PAGES):
            params: dict[str, str | int | bool] = {
                "timeMin": time_min, "timeMax": time_max, "singleEvents": "true",
                "orderBy": "startTime", "maxResults": 250,
            }
            if page:
                params["pageToken"] = page
            payload = await self._request("GET", EVENTS_URL, token=token, params=params)
            if not isinstance(payload, dict):
                return None
            events.extend(payload.get("items") or [])
            page = payload.get("nextPageToken")
            if not page:
                break
        else:
            log.warning("Google Календарь: слишком много страниц событий")
            return None
        return parse_where(events, today, tz)


def _days(n: int) -> str:
    """Склонение: 1 день, 2 дня, 5 дней, 11 дней, 21 день."""
    if n % 10 == 1 and n % 100 != 11:
        return f"{n} день"
    if n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14):
        return f"{n} дня"
    return f"{n} дней"


# Как называть известные периоды владельца: эмодзи, подпись в строке, родительный падеж («до вахты»,
# «последний день вахты») и куда («завтра на вахту»). Остальные — 📍 и название как есть.
KNOWN: dict[str, tuple[str, str, str, str]] = {
    "ВАХТА": ("⛑", "Вахта", "вахты", "на вахту"),
    "ДОМ": ("🏠", "Дома", "дома", "домой"),
}
VAHTA = "ВАХТА"
HOME = "ДОМ"


def _names(stay: Stay) -> tuple[str, str, str, str]:
    key = stay.title.strip().upper()
    if key in KNOWN:
        return KNOWN[key]
    return ("📍", stay.title, f"«{stay.title}»", f"в «{stay.title}»")


def _left(n: int) -> str:
    """«осталась неделя» (решение владельца 21.11.2026), «остался 1 день», «осталось 34 дня»."""
    if n == 7:
        return "осталась неделя"
    return f"остался {_days(n)}" if n % 10 == 1 and n % 100 != 11 else f"осталось {_days(n)}"


def _until(n: int, genitive: str) -> str:
    """«до вахты неделя», «до вахты 12 дней»."""
    return f"до {genitive} неделя" if n == 7 else f"до {genitive} {_days(n)}"


def where_lines(where: Where | None) -> list[str]:
    """Строка «где я» для приветствия (SPEC 0.24). None — календарь не подключён: строки нет.

    ⛑ Вахта: 11 дней · осталось 34 дня         (владелец 21.11.2026: «убери из скольки»)
    🏠 Дома: 5 дней · до вахты 12 дней          (следующая — вахта: считаем до неё)
    ⛑ Последний день вахты 🎉 / 🏠 Завтра на вахту
    """
    if where is None:
        return []
    if not where.ok:
        return ["📍 Календарь: нет доступа"]
    cur, nxt, today = where.current, where.next, where.today
    to_next = (nxt.first - today).days if nxt else None
    vahta_next = nxt is not None and nxt.title.strip().upper() == VAHTA
    if cur is None:
        if nxt is None:
            return []
        emoji, _, genitive, whither = _names(nxt)
        if to_next == 1:
            return [f"{emoji} Завтра {whither}"]
        until = _until(to_next, genitive)
        return [f"{emoji} {until[0].upper()}{until[1:]} (с {nxt.first:%d.%m})"]
    emoji, name, genitive, _ = _names(cur)
    is_vahta = cur.title.strip().upper() == VAHTA
    left = cur.left(today)
    if not is_vahta and vahta_next and to_next == 1:
        return [f"{emoji} Завтра на вахту"]
    if left == 0:
        return [f"{emoji} Последний день {genitive}" + (" 🎉" if is_vahta else "")]
    head = f"{emoji} {name}: {_days(cur.day_no(today))}"
    # Дома (и в любом периоде не-вахте) владельцу важнее, сколько до отъезда на вахту
    if not is_vahta and vahta_next:
        return [f"{head} · {_until(to_next, 'вахты')}"]
    return [f"{head} · {_left(left)}"]


def home_text(where: Where | None) -> str:
    """Ответ /home (SPEC 0.30): «🏠 До дома 33 дня (26.12)».

    Считаем до первого дня «ДОМ». Если он не отмечен, а сейчас вахта, — до дня после её конца.
    Это на 1 больше, чем «осталось» в утреннем сообщении: там дни вахты после сегодняшнего.
    """
    if where is None or not where.ok:
        return "📍 Календарь: нет доступа"
    cur, today = where.current, where.today
    title = cur.title.upper() if cur else ""
    if title == HOME:
        return "🏠 Вы уже дома"
    if where.home:
        first = where.home.first
    elif cur and title == VAHTA:
        first = cur.last + timedelta(days=1)
    else:
        return "🏠 Не вижу в календаре, когда домой: отметьте «ДОМ» событием на весь день, от 2 дней"
    days = (first - today).days
    if days == 1:
        return f"🏠 Завтра домой ({first:%d.%m}) 🎉"
    return f"🏠 До дома {_days(days)} ({first:%d.%m})"
