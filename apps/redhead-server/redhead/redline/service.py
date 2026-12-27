"""Сборка сервисов Redline и отправка уведомлений (SPEC 0.36)."""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from redhead.redline.auth import MatrixAuth
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.push import RedlinePusher
from redhead.settings_repo import Settings

if TYPE_CHECKING:  # только для аннотаций — не тянем тяжёлые модули в рантайме
    from redhead.gcal import GoogleCalendarClient
    from redhead.gtasks import GoogleTasksClient
    from redhead.trips.service import TripService
    from redhead.reminders.service import ReminderService
    from redhead.vahta.service import VahtaService

log = logging.getLogger(__name__)


class RedlineService:
    """Группирует feed/auth/pusher/dialog и знает, куда слать уведомления.

    Кроме канала Redline здесь лежат ссылки на общие сервисы (вахта, напоминания, календарь,
    задачи), которые нужны главному экрану `/dashboard`. Каждый из них необязателен: без него
    соответствующая часть экрана отдаёт безопасное значение, а не роняет ответ.
    """

    def __init__(self, feed: RedlineFeed, auth: MatrixAuth, pusher: RedlinePusher,
                 dialog: RedlineDialog, settings: Settings, *,
                 vahta: "VahtaService | None" = None,
                 reminders: "ReminderService | None" = None,
                 calendar: "GoogleCalendarClient | None" = None,
                 tasks: "GoogleTasksClient | None" = None,
                 trips: "TripService | None" = None) -> None:
        self.feed = feed
        self.auth = auth
        self.pusher = pusher
        self.dialog = dialog
        self.settings = settings
        self.vahta = vahta
        self.reminders = reminders
        self.calendar = calendar
        self.tasks = tasks
        self.trips = trips

    async def notify(self, kind: str, text: str, section: str | None = None,
                     actions: list[dict[str, str]] | None = None,
                     image: str | None = None, trips: str | None = None) -> dict | None:
        """Положить уведомление в ленту и отправить push. Никогда не бросает исключение.

        actions — кнопки под сообщением, image — имя картинки в media (см. RedlineFeed.add).
        Возвращает запись ленты (None — запись не удалась)."""
        try:
            item = await self.feed.add("out", kind, text, actions=actions, image=image)
        except Exception:  # noqa: BLE001 — уведомление не должно ломать основной сценарий
            log.exception("Redline notify: не записать в ленту")
            return None
        try:
            extra = {} if trips is None else {"trips": trips}
            await self.pusher.send(item["id"], text, section, **extra)
        except Exception:  # noqa: BLE001
            log.exception("Redline notify: не отправить push")
        return item

    async def push_trips(self, item: dict) -> None:
        """Push о записи ленты про поездку вместе со списком поездок. Никогда не бросает исключение."""
        if self.trips is None:
            return
        try:
            await self.pusher.send(item["id"], item["text"], "trip", trips=await self.trips.push_json())
        except Exception:  # noqa: BLE001
            log.exception("Redline: не отправить push о поездке")

    async def record(self, kind: str, text: str,
                     actions: list[dict[str, str]] | None = None,
                     image: str | None = None) -> dict | None:
        """Только записать в ленту, без push (история мониторинга). Никогда не бросает исключение."""
        try:
            return await self.feed.add("out", kind, text, actions=actions, image=image)
        except Exception:  # noqa: BLE001
            log.exception("Redline record: не записать в ленту")
            return None

    async def channel(self) -> str:
        """Канал уведомлений всегда Redline."""
        return "redline"

    async def set_channel(self, value: str) -> str:
        """Канал уведомлений всегда Redline: вызов оставлен для совместимости."""
        return "redline"
