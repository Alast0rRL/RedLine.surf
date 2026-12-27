"""Мониторинг redline (SPEC 0.35): когда тревога, когда подъём, запись в Redline и буфер недоставленного."""
from __future__ import annotations

from redhead import monitor
from redhead.bot.monitor_loop import monitor_tick

OK = {"chat": None, "vpn": None}
CHAT_DOWN = {"chat": "таймаут", "vpn": None}


def test_one_failure_is_silent_two_alert_once():
    st: dict = {}
    assert monitor.evaluate(st, CHAT_DOWN, 1000) == []          # одна неудача — молчим
    msgs = monitor.evaluate(st, CHAT_DOWN, 1060)
    assert len(msgs) == 1 and msgs[0].startswith("🔴 Чат") and "таймаут" in msgs[0]
    assert monitor.evaluate(st, CHAT_DOWN, 1120) == []          # повторно не пишем


def test_recovery_reports_duration():
    st: dict = {}
    for minute in range(11):  # лежит 11 проверок подряд, раз в минуту
        monitor.evaluate(st, CHAT_DOWN, minute * 60)
    msgs = monitor.evaluate(st, OK, 60 * 11)
    assert msgs == ["🟢 Чат chat.redline.surf: снова работает (лежало 11 мин)"]
    assert monitor.evaluate(st, OK, 60 * 12) == []


def test_single_blip_then_ok_is_silent():
    st: dict = {}
    monitor.evaluate(st, CHAT_DOWN, 0)
    assert monitor.evaluate(st, OK, 60) == []


def test_offline_gap_reported():
    st = {"last_run": 0.0}
    msgs = monitor.evaluate(st, OK, 3600)
    assert len(msgs) == 1 and "Я не работала" in msgs[0] and "1 ч 0 мин" in msgs[0]


def test_times_in_owner_timezone():
    since = 1_766_695_080.0  # 25.12.2025 20:38 UTC
    st: dict = {}
    monitor.evaluate(st, CHAT_DOWN, since, "Etc/GMT-5")
    msgs = monitor.evaluate(st, CHAT_DOWN, since + 60, "Etc/GMT-5")
    assert "не работает с 26.12 01:38" in msgs[0]
    gap = monitor.evaluate({"last_run": since}, OK, since + 3600, "Etc/GMT-5")
    assert "Я не работала 26.12 01:38 — 26.12 02:38" in gap[0]


class FakeOutbox:
    """Заглушка Outbox: запоминает push и тихие записи; fail — Redline недоступен."""

    def __init__(self, *, notify: bool = True, fail: bool = False):
        self.notify = notify
        self.fail = fail
        self.texts: list[str] = []       # push
        self.records: list[str] = []     # тихие записи

    @property
    def has_redline(self) -> bool:
        return True

    async def monitor_notify(self) -> bool:
        return self.notify

    async def redline(self, kind: str, text: str, section: str | None = None) -> bool:
        if self.fail:
            return False
        self.texts.append(text)
        return True

    async def record(self, kind: str, text: str) -> bool:
        if self.fail:
            return False
        self.records.append(text)
        return True


async def _no_certs() -> list[str]:
    return []


def _checks(result):
    async def run():
        return dict(result)
    return run


async def test_tick_sends_and_persists(tmp_path):
    path = tmp_path / "monitor.json"
    outbox = FakeOutbox()
    for t in (0, 60):
        await monitor_tick(path, now=t, checks=_checks(CHAT_DOWN), certs=_no_certs, outbox=outbox)
    assert len(outbox.texts) == 1 and "🔴 Чат" in outbox.texts[0]
    # Перезапуск: состояние с диска, подъём замечен
    assert await monitor_tick(path, now=120, checks=_checks(OK), certs=_no_certs, outbox=outbox) == 1
    assert "🟢 Чат" in outbox.texts[-1]


async def test_unsent_is_delivered_later(tmp_path):
    path = tmp_path / "monitor.json"
    down = FakeOutbox(fail=True)
    for t in (0, 60):
        await monitor_tick(path, now=t, checks=_checks(CHAT_DOWN), certs=_no_certs, outbox=down)
    assert "🔴 Чат" in monitor.load_state(path)["unsent"]
    outbox = FakeOutbox()
    await monitor_tick(path, now=120, checks=_checks(CHAT_DOWN), certs=_no_certs, outbox=outbox)
    assert len(outbox.texts) == 1 and "🔴 Чат" in outbox.texts[0]
    assert "unsent" not in monitor.load_state(path)


async def test_cert_warning_once_a_day(tmp_path):
    path = tmp_path / "monitor.json"
    outbox = FakeOutbox()

    async def certs():
        return ["chat.redline.surf: осталось 3 дн."]
    await monitor_tick(path, now=100_000, checks=_checks(OK), certs=certs, outbox=outbox)
    await monitor_tick(path, now=100_060, checks=_checks(OK), certs=certs, outbox=outbox)
    assert len(outbox.texts) == 1 and "🔐" in outbox.texts[0]


def test_backup_freshness(tmp_path):
    assert monitor.check_backup(tmp_path / "нет") is None  # нет каталога — не проверяем
    (tmp_path / "fornex.ok").touch()
    now = (tmp_path / "fornex.ok").stat().st_mtime
    assert monitor.check_backup(tmp_path, now) == "нет свежего бэкапа: relay"
    (tmp_path / "relay.ok").touch()
    assert monitor.check_backup(tmp_path, now + 3600) is None
    assert "fornex" in monitor.check_backup(tmp_path, now + 37 * 3600)


async def test_notify_off_records_silently(tmp_path):
    outbox = FakeOutbox(notify=False)
    path = tmp_path / "monitor.json"
    sent = 0
    for t in (0, 60):
        sent += await monitor_tick(path, now=t, checks=_checks(CHAT_DOWN), certs=_no_certs, outbox=outbox)
    assert sent == 0 and outbox.texts == []
    assert len(outbox.records) == 1 and "🔴 Чат" in outbox.records[0]
    assert "unsent" not in monitor.load_state(path)


async def test_notify_on_pushes_and_records(tmp_path):
    outbox = FakeOutbox(notify=True)
    path = tmp_path / "monitor.json"
    for t in (0, 60):
        await monitor_tick(path, now=t, checks=_checks(CHAT_DOWN), certs=_no_certs, outbox=outbox)
    assert len(outbox.texts) == 1 and outbox.records == []


async def test_no_outbox_buffers_unsent(tmp_path):
    path = tmp_path / "monitor.json"
    for t in (0, 60):
        await monitor_tick(path, now=t, checks=_checks(CHAT_DOWN), certs=_no_certs)
    assert "🔴 Чат" in monitor.load_state(path)["unsent"]
