"""Проактивные сообщения RedHead (SPEC 0.36).

Единственный канал — Redline: напоминания, вахта, план, еда и мониторинг уходят
записью в ленту и push-уведомлением. Настройка notify_channel больше ни на что не влияет.
"""
from __future__ import annotations

import logging

from redhead.redline.service import RedlineService
from redhead.settings_repo import Settings

log = logging.getLogger(__name__)


# Какой раздел экрана RedHead открыть по нажатию на уведомление (решение владельца 09.12.2026).
# Напоминание о воде и проверки вахты (вода/цинк/еда) передают section сами; остальное без раздела — главный экран.
TELEGRAM_KINDS = ("reminder", "vahta", "plan", "food")
SECTION_BY_KIND = {"monitor": "monitor", "food": "food"}


class Outbox:
    """Маршрутизатор проактивных сообщений: только Redline."""

    def __init__(self, settings: Settings, redline: RedlineService | None) -> None:
        self.settings = settings
        self._redline = redline

    @property
    def has_redline(self) -> bool:
        """Redline настроен (есть куда писать историю)."""
        return self._redline is not None

    async def targets(self) -> tuple[bool, bool]:
        """Куда слать сейчас: (в_telegram, в_redline). Telegram выключен навсегда."""
        return False, self._redline is not None

    async def monitor_notify(self) -> bool:
        """Уведомлять ли о событиях мониторинга. Всё, кроме "off", — да."""
        return await self.settings.get("monitor_notify") != "off"

    async def record(self, kind: str, text: str) -> bool:
        """Записать в ленту Redline без push. True — Redline настроен и попытка выполнена."""
        if self._redline is None:
            return False
        try:
            await self._redline.record(kind, text)
        except Exception:  # noqa: BLE001 — подстраховка: запись не должна ронять цикл
            log.exception("Outbox: ошибка записи в ленту Redline (%s)", kind)
        return True

    async def redline(self, kind: str, text: str, section: str | None = None,
                      actions: list[dict[str, str]] | None = None,
                      image: str | None = None, trips: str | None = None) -> bool:
        """Отправить уведомление в Redline. True — Redline настроен и попытка выполнена.

        actions/image — кнопки и картинка сообщения (см. RedlineService.notify).
        Исключения не поднимаются: notify() сам их гасит и пишет в лог.
        """
        if self._redline is None:
            return False
        if kind in TELEGRAM_KINDS and await self.settings.get("tg_reminders") == "on":
            # Владелец переключил напоминания в Telegram: в ленту пишем, push не шлём,
            # чтобы не приходило дважды. Отправит Ginger.
            await self._redline.record(kind, text, actions=actions, image=image)
            return True
        try:
            await self._redline.notify(kind, text, section or SECTION_BY_KIND.get(kind),
                                       actions=actions, image=image,
                                       **({} if trips is None else {"trips": trips}))
        except Exception:  # noqa: BLE001 — подстраховка: канал не должен ронять цикл
            log.exception("Outbox: ошибка отправки в Redline (%s)", kind)
        return True
