"""Диагностика серверов и VPN по требованию (SPEC мониторинга): сводка проверок + netprobe."""
from __future__ import annotations

import asyncio
import re
import time
from pathlib import Path

from redhead import monitor

GROUPS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("VPN", ("vpn", "cdn", "relay8443", "fornex22")),
    ("Сайты и чат", ("chat", "matrix", "site", "cloud", "relay443")),
    ("Домашний сервер", ("disk", "backup")),
)

NETPROBE_LOG = Path("/var/log/netprobe.log")
NETPROBE_PATHS = ("cascade", "cascade8443", "hy2", "cdn", "direct")

_cache: tuple[float, dict] | None = None
_lock: asyncio.Lock | None = None


def _lock_obj() -> asyncio.Lock:
    global _lock
    if _lock is None:
        _lock = asyncio.Lock()
    return _lock


def read_netprobe(path: Path = NETPROBE_LOG, max_bytes: int = 200_000) -> dict[str, str]:
    """Последние замеры netprobe по каждому пути. Нет файла/ошибка — пусто, исключений нет."""
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > max_bytes:
                fh.seek(-max_bytes, 2)
            chunk = fh.read()
        lines = chunk.decode("utf-8", errors="replace").splitlines()
    except Exception:  # noqa: BLE001 — диагностика не должна падать из-за лога
        return {}

    found: dict[str, str] = {}
    for line in lines:
        for name in NETPROBE_PATHS:
            # имя пути — отдельное слово; значение — строка начиная с него
            m = re.search(rf"(?:^|\s)({re.escape(name)}(?:\s.*)?)$", line)
            if m:
                found[name] = m.group(1).strip()
    return {name: found[name] for name in NETPROBE_PATHS if name in found}


def build(results: dict[str, str | None], certs: list[str], state: dict, now: float,
          netprobe: dict[str, str] | None = None) -> dict:
    """Собрать JSON-сводку диагностики."""
    checks_state = state.get("checks", {}) if isinstance(state, dict) else {}
    grouped: list[dict] = []
    seen: set[str] = set()
    for title, keys in GROUPS:
        items = []
        for key in keys:
            if key not in results:
                continue
            seen.add(key)
            err = results[key]
            info = checks_state.get(key, {}) if isinstance(checks_state, dict) else {}
            down_since = info.get("since") if err and isinstance(info, dict) and info.get("down") else None
            items.append({
                "key": key,
                "title": monitor.TITLES.get(key, key),
                "ok": err is None,
                "error": err,
                "down_since": down_since,
            })
        if items:
            grouped.append({"title": title, "items": items})

    rest = [k for k in results if k not in seen]
    if rest:
        grouped.append({
            "title": "Прочее",
            "items": [
                {
                    "key": key,
                    "title": monitor.TITLES.get(key, key),
                    "ok": results[key] is None,
                    "error": results[key],
                    "down_since": (
                        checks_state.get(key, {}).get("since")
                        if results[key] and isinstance(checks_state.get(key, {}), dict)
                        and checks_state.get(key, {}).get("down") else None
                    ),
                }
                for key in rest
            ],
        })

    ok = sum(1 for v in results.values() if v is None)
    fail = sum(1 for v in results.values() if v is not None)
    return {
        "checked_at": now,
        "ok": ok,
        "fail": fail,
        "groups": grouped,
        "certs": list(certs),
        "netprobe": dict(netprobe or {}),
    }


def text(d: dict) -> str:
    """Человекочитаемый текст диагностики."""
    fail = int(d.get("fail", 0))
    certs = list(d.get("certs") or [])
    problems = fail + (1 if certs else 0)
    if problems == 0:
        lines = ["🩺 Диагностика: всё работает"]
    else:
        lines = [f"🩺 Диагностика: проблем — {problems}"]

    for group in d.get("groups") or []:
        lines.append("")
        lines.append(str(group.get("title", "")))
        for item in group.get("items") or []:
            title = item.get("title", item.get("key", ""))
            if item.get("ok"):
                lines.append(f"✅ {title}")
            else:
                err = item.get("error") or "ошибка"
                since = item.get("down_since")
                tail = ""
                if isinstance(since, (int, float)) and since > 0:
                    tail = f" (лежит с {time.strftime('%d.%m %H:%M', time.localtime(float(since)))})"
                lines.append(f"❌ {title} — {err}{tail}")

    lines.append("")
    if certs:
        lines.append("Сертификаты")
        for warn in certs:
            lines.append(f"⚠️ {warn}")
    else:
        lines.append("✅ Сертификаты в порядке")

    netprobe = d.get("netprobe") or {}
    if netprobe:
        lines.append("")
        lines.append("Замеры VPN (netprobe)")
        for value in netprobe.values():
            lines.append(f"• {value}")
    return "\n".join(lines)


async def run(state_path: Path | None, now: float | None = None) -> dict:
    """Запустить проверки и собрать диагностику."""
    current = time.time() if now is None else now
    results = await monitor.run_checks()
    certs = await monitor.check_certs()
    state = monitor.load_state(state_path) if state_path else {}
    netprobe = await asyncio.to_thread(read_netprobe)
    return build(results, certs, state, current, netprobe)


async def run_cached(state_path: Path | None, max_age: float = 30.0, now_fn=time.time) -> dict:
    """Диагностика с коротким кэшем, чтобы не долбить сеть при частых запросах."""
    global _cache
    now = float(now_fn())
    if _cache is not None and now - _cache[0] < max_age:
        return _cache[1]
    async with _lock_obj():
        now = float(now_fn())
        if _cache is not None and now - _cache[0] < max_age:
            return _cache[1]
        result = await run(state_path, now=now)
        _cache = (now, result)
        return result
