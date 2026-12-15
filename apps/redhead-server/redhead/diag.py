"""Диагностика серверов по запросу: «что с VPN, что с серверами» прямо сейчас.

Мониторинг (redhead/monitor.py) пишет только об изменениях: упало / поднялось. Диагностика —
полный снимок по требованию: все те же проверки с временем ответа, разложенные по группам,
плюс состояние домашнего сервера (нагрузка, память, диск, аптайм), сертификаты, отметки бэкапа,
с какого времени лежит каждое (из monitor.json) и последние замеры netprobe по путям VPN.

Где видно: команда «диагностика» (/diag, /status) в чате RedHead, GET /api/v1/redline/diag,
кнопка «Проверить сейчас» в разделе «Мониторинг». Результат кэшируется на CACHE_SEC, чтобы
частые нажатия не долбили сайты; параллельные запросы ждут один и тот же прогон.

Журнал netprobe (infra, scripts/netprobe) лежит на хосте; в контейнер его нужно смонтировать
и указать NETPROBE_LOG — без этого блок замеров просто не показывается.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import time
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from pathlib import Path

from redhead import monitor

CACHE_SEC = 30
NETPROBE_STALE_SEC = 2 * 3600  # netprobe раз в 30 мин; старше 2 ч — замеры не идут
NETPROBE_PATHS = ("cascade", "cascade8443", "hy2", "cdn", "direct")
NETPROBE_TITLES = {
    "cascade": "Путь cascade (relay → Fornex)",
    "cascade8443": "Путь cascade8443",
    "hy2": "Путь hy2 (Hysteria2)",
    "cdn": "Путь cdn (Yandex CDN)",
    "direct": "Без VPN (прямой канал)",
    "relay": "Связь дом → relay",
}
MEM_WARN = 0.10  # свободной памяти меньше 10 % — предупреждение

# Группы: ключи проверок мониторинга, в порядке показа
GROUPS: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("vpn", "VPN", ("vpn", "cdn", "relay8443")),
    ("servers", "Серверы", ("relay443", "fornex22", "home", "disk", "backup")),
    ("sites", "Сайты", ("chat", "matrix", "site", "cloud")),
)
STATUS_ICON = {"ok": "🟢", "warn": "🟡", "fail": "🔴"}


@dataclass
class Item:
    key: str
    title: str
    status: str  # ok | warn | fail
    detail: str = ""
    ms: int | None = None
    since: float | None = None  # лежит с (по monitor.json), unix-время


# ---------- Сбор (сеть и /proc) ----------

async def _timed(coro: Awaitable[str | None]) -> tuple[str | None, int]:
    t0 = time.monotonic()
    err = await coro
    return err, int((time.monotonic() - t0) * 1000)


async def network_checks() -> dict[str, tuple[str | None, int]]:
    """Все сетевые проверки мониторинга параллельно: {ключ: (ошибка или None, мс)}."""
    keys = [c.key for c in monitor.HTTP_CHECKS] + [c.key for c in monitor.TCP_CHECKS]
    res = await asyncio.gather(*(_timed(monitor.check_http(c)) for c in monitor.HTTP_CHECKS),
                               *(_timed(monitor.check_tcp(c)) for c in monitor.TCP_CHECKS))
    return dict(zip(keys, res))


def _read(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def home_status(proc: Path = Path("/proc")) -> Item:
    """Домашний сервер: нагрузка, память, аптайм. В контейнере /proc показывает хост."""
    parts: list[str] = []
    status = "ok"
    load = _read(proc / "loadavg")
    if load:
        la = float(load.split()[0])
        cpus = os.cpu_count() or 1
        parts.append(f"нагрузка {la:.2f} на {cpus} ядр.")
        if la > cpus * 2:
            status = "warn"
    mem = _read(proc / "meminfo")
    if mem:
        info = {}
        for line in mem.splitlines():
            name, _, rest = line.partition(":")
            if rest.split():
                info[name] = int(rest.split()[0])
        total, avail = info.get("MemTotal"), info.get("MemAvailable")
        if total and avail is not None:
            parts.append(f"память свободна {avail / total:.0%} из {total / 1048576:.1f} ГБ")
            if avail / total < MEM_WARN:
                status = "warn"
    up = _read(proc / "uptime")
    if up:
        sec = float(up.split()[0])
        days, rem = divmod(int(sec), 86400)
        parts.append(f"работает {days} д {rem // 3600} ч" if days else f"работает {rem // 3600} ч {rem % 3600 // 60} мин")
    if not parts:
        return Item("home", "Домашний сервер", "warn", "нет данных /proc")
    return Item("home", "Домашний сервер", status, ", ".join(parts))


def disk_item(path: str = "/") -> Item:
    du = shutil.disk_usage(path)
    share = du.used / du.total
    free_gb = du.free / 1024 ** 3
    status = "warn" if share > monitor.DISK_WARN else "ok"
    return Item("disk", monitor.TITLES["disk"], status, f"занято {share:.0%}, свободно {free_gb:.0f} ГБ")


def parse_netprobe(text: str) -> dict[str, str]:
    """Последняя строка каждого пути из журнала netprobe.

    Строки: «2026-12-07 04:24:01 +05 cascade ok g204=204/0.123 yt=204/0.2 dl=127»
    и «… relay loss=0% rtt=39.1 mdev=2.0». Возвращает {путь: «хвост строки после имени» с временем}.
    """
    last: dict[str, str] = {}
    for line in text.splitlines():
        tok = line.split()
        if len(tok) < 5:
            continue
        name = tok[3]
        if name in NETPROBE_TITLES:
            last[name] = f"{tok[1][:5]} " + " ".join(tok[4:])
    return last


def netprobe_items(log_path: Path | None, now: float | None = None) -> list[Item]:
    """Замеры netprobe по путям VPN. Нет файла — пусто (блок не показывается)."""
    if log_path is None or not log_path.is_file():
        return []
    now = time.time() if now is None else now
    try:
        with log_path.open("rb") as f:  # нужен только хвост: журнал растёт месяц
            f.seek(max(0, log_path.stat().st_size - 16384))
            tail = f.read().decode("utf-8", "replace")
        age = now - log_path.stat().st_mtime
    except OSError:
        return []
    stale = age > NETPROBE_STALE_SEC
    items = []
    for name, rest in parse_netprobe(tail).items():
        bad = " FAIL " in f" {rest} " or (name == "relay" and "loss=0%" not in rest)
        status = "fail" if bad and name != "relay" else "warn" if bad or stale else "ok"
        items.append(Item(f"np_{name}", NETPROBE_TITLES[name], status, rest))
    items.sort(key=lambda i: (list(NETPROBE_TITLES).index(i.key[3:])))
    if stale and items:
        items.insert(0, Item("np_stale", "Замеры netprobe", "warn",
                             f"последний замер {int(age // 3600)} ч назад — таймер netprobe не работает?"))
    return items


# ---------- Сборка отчёта (без сети — проверяется тестами) ----------

def build_report(net: dict[str, tuple[str | None, int]], extra: list[Item], certs: list[str],
                 netprobe: list[Item], state: dict, now: float) -> dict:
    """Собирает JSON-отчёт: группы с пунктами, итог и строки для чата."""
    checks = state.get("checks") or {}
    items: dict[str, Item] = {}
    for key, (err, ms) in net.items():
        st = checks.get(key) if isinstance(checks.get(key), dict) else {}
        since = st.get("since") if st.get("down") else None
        items[key] = Item(key, monitor.TITLES.get(key, key), "fail" if err else "ok", err or "", ms,
                          float(since) if isinstance(since, (int, float)) else None)
    for it in extra:
        items[it.key] = it
    groups = []
    for gkey, gtitle, keys in GROUPS:
        g_items = [items[k] for k in keys if k in items]
        if gkey == "vpn":
            g_items += netprobe
        if g_items:
            groups.append({"key": gkey, "title": gtitle, "items": [asdict(i) for i in g_items]})
    cert_items = [Item("certs", "Сертификаты", "warn" if certs else "ok",
                       "; ".join(certs) if certs else f"все действуют дольше {monitor.CERT_WARN_DAYS} дн.")]
    groups.append({"key": "certs", "title": "Сертификаты", "items": [asdict(i) for i in cert_items]})

    all_items = [i for g in groups for i in g["items"]]
    failed = [i["title"] for i in all_items if i["status"] == "fail"]
    warned = [i["title"] for i in all_items if i["status"] == "warn"]
    level = "fail" if failed else "warn" if warned else "ok"
    if failed:
        summary = "Не работает: " + ", ".join(failed)
    elif warned:
        summary = "Работает, но есть предупреждения: " + ", ".join(warned)
    else:
        summary = "Всё работает"
    last_run = state.get("last_run")
    return {
        "checked_at": now,
        "level": level,
        "summary": summary,
        "groups": groups,
        "monitor_last_run": float(last_run) if isinstance(last_run, (int, float)) else None,
    }


def format_text(report: dict) -> str:
    """Отчёт текстом для чата RedHead."""
    lines = [f"🩺 Диагностика серверов — {time.strftime('%d.%m %H:%M', time.localtime(report['checked_at']))}",
             f"{STATUS_ICON[report['level']]} {report['summary']}"]
    for g in report["groups"]:
        lines.append("")
        lines.append(f"{g['title']}:")
        for i in g["items"]:
            tail = []
            if i["detail"]:
                tail.append(i["detail"])
            if i["ms"] is not None and i["status"] == "ok":
                tail.append(f"{i['ms']} мс")
            if i["since"]:
                tail.append("лежит с " + time.strftime("%d.%m %H:%M", time.localtime(i["since"])))
            lines.append(f"{STATUS_ICON[i['status']]} {i['title']}" + (f" — {', '.join(tail)}" if tail else ""))
    lr = report.get("monitor_last_run")
    lines.append("")
    if lr is None:
        lines.append("Фоновый мониторинг не запущен (MONITOR_ENABLED=false).")
    elif report["checked_at"] - lr > monitor.OFFLINE_GAP_SEC:
        lines.append("⚠️ Фоновый мониторинг давно не отрабатывал: последний проход "
                     + time.strftime("%d.%m %H:%M", time.localtime(lr)))
    return "\n".join(lines)


# ---------- Запуск с кэшем ----------

class Diagnostics:
    """Прогон диагностики с кэшем CACHE_SEC; одновременные вызовы ждут один прогон."""

    def __init__(self, monitor_state: Path | None = None, netprobe_log: Path | None = None,
                 net: Callable[[], Awaitable[dict[str, tuple[str | None, int]]]] = network_checks,
                 certs: Callable[[], Awaitable[list[str]]] = monitor.check_certs,
                 extra: Callable[[], list[Item]] | None = None) -> None:
        self.monitor_state = monitor_state
        self.netprobe_log = netprobe_log
        self._net = net
        self._certs = certs
        self._extra = extra or (lambda: [home_status(), disk_item(),
                                         Item("backup", monitor.TITLES["backup"],
                                              "fail" if (b := monitor.check_backup()) else "ok",
                                              b or "свежие отметки (или каталог не смонтирован)")])
        self._lock = asyncio.Lock()
        self._cached: dict | None = None

    async def run(self, fresh: bool = False) -> dict:
        async with self._lock:
            now = time.time()
            if not fresh and self._cached is not None and now - self._cached["checked_at"] < CACHE_SEC:
                return self._cached
            net, certs = await asyncio.gather(self._net(), self._certs())
            state = monitor.load_state(self.monitor_state) if self.monitor_state is not None else {}
            report = build_report(net, self._extra(), certs, netprobe_items(self.netprobe_log, now), state, now)
            self._cached = report
            return report

    async def text(self) -> str:
        return format_text(await self.run())
