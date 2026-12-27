"""Мониторинг redline (SPEC 0.35): Мари раз в минуту проверяет сайты владельца, VPN и сертификаты
и пишет ему, когда что-то упало и когда поднялось.

Что проверяется (всё снаружи, тем же путём, каким ходят люди: RU relay → туннель frp → дом):
* чат, Matrix-сервер, сайт Minecraft, облако, CDN-вход VPN — HTTPS-запрос, успех — код 2xx/3xx;
* RU relay :443 и :8443, Fornex :22 — открывается ли TCP-соединение (443 Fornex открыт только Yandex CDN);
* выход через VPN — запрос к google.com через домашний VPN-клиент (SOCKS 127.0.0.1:10808);
* диск сервера — занято больше 90 %;
* ночной бэкап настроек Fornex и relay — отметка успеха не старше 36 ч;
* сертификаты — раз в сутки, предупреждение за 14 дней до конца.

Тревога — после FAIL_AFTER неудач подряд (одна случайная неудача не пишет). Подъём — сразу, с длительностью.
Состояние хранится в JSON рядом с БД: после перезапуска бота Мари помнит, что лежало, и замечает,
что сама не работала (выключен сервер) — тогда пишет, сколько её не было.

Запросы — через curl (он есть на сервере и умеет SOCKS; в зависимостях Mari SOCKS-клиента нет).
Описание инфраструктуры — репозиторий infra, services/monitoring.md.
"""
from __future__ import annotations

import asyncio
import json
import shutil
import socket
import ssl
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from pathlib import Path

RELAY = "193.233.248.142"  # RU relay: через него идут все сайты redline.surf
FORNEX = "130.17.12.42"  # сервер VPN за границей
FAIL_AFTER = 2  # неудач подряд до тревоги: проверка раз в минуту → ≈2 мин
CERT_WARN_DAYS = 14
DISK_WARN = 0.90
OFFLINE_GAP_SEC = 300  # проверки не было дольше 5 мин — значит, Мари (сервер) не работала


@dataclass(frozen=True)
class HttpCheck:
    key: str
    title: str
    url: str
    socks: str | None = None  # SOCKS5-прокси (для проверки VPN)


@dataclass(frozen=True)
class TcpCheck:
    key: str
    title: str
    host: str
    port: int


HTTP_CHECKS = (
    HttpCheck("chat", "Чат chat.redline.surf", "https://chat.redline.surf/"),
    HttpCheck("matrix", "Matrix-сервер чата", "https://matrix.redline.surf/_matrix/client/versions"),
    HttpCheck("site", "Сайт minecraft.redline.surf", "https://minecraft.redline.surf/"),
    HttpCheck("cloud", "Облако cloud.home.redline.surf", "https://cloud.home.redline.surf/status.php"),
    HttpCheck("cdn", "CDN-вход VPN (Yandex CDN → Fornex)", "https://ndc.redline.surf/"),
    HttpCheck("vpn", "VPN (выход через Fornex)", "https://www.google.com/generate_204", "127.0.0.1:10808"),
)
TCP_CHECKS = (
    TcpCheck("relay443", "RU relay :443", RELAY, 443),
    TcpCheck("relay8443", "RU relay :8443 (вход VPN)", RELAY, 8443),
    TcpCheck("fornex22", "Fornex (сервер VPN)", FORNEX, 22),
)
# (имя в сертификате, куда подключаться; None — по DNS)
CERT_HOSTS = (
    ("chat.redline.surf", RELAY), ("matrix.redline.surf", RELAY), ("minecraft.redline.surf", RELAY),
    ("cloud.home.redline.surf", RELAY), ("lk.redline.surf", RELAY), ("ru.redline.surf", RELAY),
    ("ndc.redline.surf", None),
)
TITLES = {c.key: c.title for c in (*HTTP_CHECKS, *TCP_CHECKS)} | {"disk": "Диск домашнего сервера",
                                                                   "backup": "Бэкап настроек Fornex и relay"}


# ---------- Проверки (сеть) ----------

async def check_http(c: HttpCheck) -> str | None:
    """None — работает, иначе короткая причина."""
    cmd = ["curl", "-s", "-o", "/dev/null", "-m", "15", "-w", "%{http_code}", c.url]
    if c.socks:
        cmd[1:1] = ["--socks5-hostname", c.socks]
    try:
        proc = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=25)
    except asyncio.TimeoutError:
        proc.kill()
        return "таймаут"
    except OSError as exc:  # нет curl
        return f"curl не запустить ({type(exc).__name__})"
    code = out.decode().strip()
    if proc.returncode != 0:
        return f"нет ответа (curl {proc.returncode})"
    if not code.startswith(("2", "3")):
        return f"HTTP {code}"
    return None


async def check_tcp(c: TcpCheck) -> str | None:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(c.host, c.port), timeout=8)
    except (OSError, asyncio.TimeoutError) as exc:
        return type(exc).__name__
    writer.close()
    return None


def check_disk(path: str = "/") -> str | None:
    du = shutil.disk_usage(path)
    share = du.used / du.total
    return f"занято {share:.0%}" if share > DISK_WARN else None


BACKUP_STATE = Path("/var/lib/redline-backup")  # отметки успеха ночного бэкапа Fornex и relay (infra)
BACKUP_HOSTS = ("fornex", "relay")
BACKUP_MAX_AGE_SEC = 36 * 3600  # бэкап раз в сутки; 36 ч — с запасом на сдвиг и один повтор


def check_backup(state_dir: Path = BACKUP_STATE, now: float | None = None) -> str | None:
    """Ночной бэкап настроек серверов давно не удавался. Нет каталога (ноутбук, тесты) — не проверяем."""
    if not state_dir.is_dir():
        return None
    now = time.time() if now is None else now
    stale = []
    for name in BACKUP_HOSTS:
        mark = state_dir / f"{name}.ok"
        if not mark.exists() or now - mark.stat().st_mtime > BACKUP_MAX_AGE_SEC:
            stale.append(name)
    return f"нет свежего бэкапа: {', '.join(stale)}" if stale else None


def _cert_days_sync(name: str, addr: str | None) -> float:
    ctx = ssl.create_default_context()
    with socket.create_connection((addr or name, 443), timeout=10) as raw:
        with ctx.wrap_socket(raw, server_hostname=name) as tls:
            not_after = tls.getpeercert()["notAfter"]
    exp = datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
    return (exp - datetime.now(timezone.utc)).total_seconds() / 86400


async def check_certs() -> list[str]:
    """Сертификаты, которые скоро истекают или не читаются (пустой список — всё в порядке)."""
    warn = []
    for name, addr in CERT_HOSTS:
        try:
            days = await asyncio.to_thread(_cert_days_sync, name, addr)
            if days < CERT_WARN_DAYS:
                warn.append(f"{name}: осталось {days:.0f} дн.")
        except Exception as exc:  # noqa: BLE001
            warn.append(f"{name}: не проверить ({type(exc).__name__})")
    return warn


async def run_checks() -> dict[str, str | None]:
    """Все проверки параллельно: {ключ: None или причина}."""
    keys = [c.key for c in HTTP_CHECKS] + [c.key for c in TCP_CHECKS]
    res = await asyncio.gather(*(check_http(c) for c in HTTP_CHECKS), *(check_tcp(c) for c in TCP_CHECKS))
    out = dict(zip(keys, res))
    out["disk"] = check_disk()
    out["backup"] = check_backup()
    return out


# ---------- Решение, что написать (без сети — проверяется тестами) ----------

def _fmt_dur(sec: float) -> str:
    m = int(sec // 60)
    return f"{m // 60} ч {m % 60} мин" if m >= 60 else f"{max(m, 1)} мин"


def _when(ts: float, tz: str | None = None) -> str:
    """Время в поясе владельца; без пояса — часы сервера."""
    moment = datetime.fromtimestamp(ts, ZoneInfo(tz)) if tz else datetime.fromtimestamp(ts)
    return moment.strftime("%d.%m %H:%M")


def evaluate(state: dict, results: dict[str, str | None], now: float,
             tz: str | None = None) -> list[str]:
    """Обновляет state и возвращает строки для сообщения владельцу.

    state["checks"][ключ] = {"fails": неудач подряд, "down": тревога отправлена, "since": когда начались неудачи}.
    """
    msgs: list[str] = []
    last = state.get("last_run")
    if last is not None and now - last > OFFLINE_GAP_SEC:
        msgs.append(f"⚠️ Я не работала {_when(last, tz)} — {_when(now, tz)} ({_fmt_dur(now - last)}): "
                    "сервер был выключен или без сети, чат всё это время мог лежать.")
    state["last_run"] = now
    checks = state.setdefault("checks", {})
    for key, err in results.items():
        title = TITLES.get(key, key)
        c = checks.setdefault(key, {"fails": 0, "down": False})
        if err:
            c["fails"] += 1
            c.setdefault("since", now)
            if not c["down"] and c["fails"] >= FAIL_AFTER:
                c["down"] = True
                msgs.append(f"🔴 {title}: не работает с {_when(c['since'], tz)} — {err}")
        else:
            if c["down"]:
                msgs.append(f"🟢 {title}: снова работает (лежало {_fmt_dur(now - c.get('since', now))})")
            checks[key] = {"fails": 0, "down": False}
    return msgs


def load_state(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_state(path: Path, state: dict) -> None:
    """Через временный файл: обрыв на записи не испортит состояние."""
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(path)
