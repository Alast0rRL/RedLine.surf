"""Диагностика серверов по запросу (redhead/diag.py): отчёт, текст, кэш, /proc, netprobe, команда в чате."""
from __future__ import annotations

import os
import time

from redhead import diag
from redhead.diag import Diagnostics, Item

NET_OK = {"vpn": (None, 120), "cdn": (None, 80), "relay8443": (None, 40), "relay443": (None, 35),
          "fornex22": (None, 60), "chat": (None, 200), "matrix": (None, 150), "site": (None, 90),
          "cloud": (None, 300)}


def _items(report):
    return {i["key"]: i for g in report["groups"] for i in g["items"]}


def test_all_ok_report_and_text():
    r = diag.build_report(NET_OK, [Item("home", "Домашний сервер", "ok", "нагрузка 0.5")], [], [], {}, 1000.0)
    assert r["level"] == "ok" and r["summary"] == "Всё работает"
    assert [g["key"] for g in r["groups"]] == ["vpn", "servers", "sites", "certs"]
    assert _items(r)["vpn"]["ms"] == 120
    text = diag.format_text(r)
    assert "🟢 Всё работает" in text and "VPN:" in text and "120 мс" in text
    assert "MONITOR_ENABLED=false" in text  # monitor.json пуст — фоновый мониторинг не запущен


def test_fail_uses_monitor_since_and_warn_level():
    net = dict(NET_OK, vpn=("таймаут", 25000))
    state = {"last_run": 990.0, "checks": {"vpn": {"fails": 3, "down": True, "since": 800.0}}}
    r = diag.build_report(net, [Item("disk", "Диск", "warn", "занято 95%")], ["chat.redline.surf: осталось 5 дн."],
                          [], state, 1000.0)
    it = _items(r)
    assert it["vpn"]["status"] == "fail" and it["vpn"]["since"] == 800.0 and it["vpn"]["detail"] == "таймаут"
    assert it["certs"]["status"] == "warn"
    assert r["level"] == "fail" and r["summary"].startswith("Не работает: VPN")
    text = diag.format_text(r)
    assert "🔴 VPN" in text and "лежит с" in text and "25000 мс" not in text
    assert "MONITOR_ENABLED" not in text and "давно не отрабатывал" not in text


def test_stale_monitor_is_reported():
    r = diag.build_report(NET_OK, [], [], [], {"last_run": 0.0}, 10_000.0)
    assert "давно не отрабатывал" in diag.format_text(r)


def test_home_status_from_proc(tmp_path):
    (tmp_path / "loadavg").write_text("0.42 0.30 0.20 1/300 1234\n")
    (tmp_path / "meminfo").write_text("MemTotal:       16000000 kB\nMemFree: 1000 kB\nMemAvailable:    8000000 kB\n")
    (tmp_path / "uptime").write_text("200000.5 10.0\n")
    it = diag.home_status(tmp_path)
    assert it.status == "ok"
    assert "нагрузка 0.42" in it.detail and "память свободна 50%" in it.detail and "работает 2 д 7 ч" in it.detail
    (tmp_path / "meminfo").write_text("MemTotal: 16000000 kB\nMemAvailable: 800000 kB\n")
    assert diag.home_status(tmp_path).status == "warn"
    assert diag.home_status(tmp_path / "nope").status == "warn"


LOG = """2026-12-15 08:05:01 +05 cascade ok g204=204/0.120 yt=204/0.300 dl=127
2026-12-15 08:05:20 +05 hy2 FAIL g204=000/10.0 yt=000/10.0 dl=0
2026-12-15 08:05:40 +05 direct ok g204=000/10.0 yt=000/10.0 dl=234
2026-12-15 08:05:50 +05 relay loss=5% rtt=39.1 mdev=2.0
2026-12-15 08:05:51 +05 mtr HOST: home Loss% Snt
"""


def test_netprobe_items(tmp_path):
    log = tmp_path / "netprobe.log"
    log.write_text("2026-12-15 07:35:01 +05 cascade FAIL g204=000/10 yt=000/10 dl=0\n" + LOG, encoding="utf-8")
    now = time.time()
    items = {i.key: i for i in diag.netprobe_items(log, now)}
    assert set(items) == {"np_cascade", "np_hy2", "np_direct", "np_relay"}
    assert items["np_cascade"].status == "ok"  # берётся последняя строка пути
    assert items["np_cascade"].detail.startswith("08:05 ok")
    assert items["np_hy2"].status == "fail"
    assert items["np_relay"].status == "warn"  # потери — предупреждение
    os.utime(log, (now - 3 * 3600, now - 3 * 3600))
    stale = diag.netprobe_items(log, now)
    assert stale[0].key == "np_stale" and all(i.status != "ok" for i in stale)
    assert diag.netprobe_items(tmp_path / "missing.log") == []
    assert diag.netprobe_items(None) == []


async def test_diagnostics_cache_and_fresh(tmp_path):
    calls = {"n": 0}

    async def net():
        calls["n"] += 1
        return NET_OK

    async def certs():
        return []

    d = Diagnostics(None, None, net=net, certs=certs, extra=lambda: [])
    r1 = await d.run()
    r2 = await d.run()
    assert r1 is r2 and calls["n"] == 1
    await d.run(fresh=True)
    assert calls["n"] == 2
    assert (await d.text()).startswith("🩺 Диагностика серверов")

