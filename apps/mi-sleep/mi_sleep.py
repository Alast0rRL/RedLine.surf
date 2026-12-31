"""Сон из облака Xiaomi (Mi Fitness) → RedHead (POST /health, тот же формат, что у HC Webhook).

login — вход по ссылке/QR (один раз), sync [дней] — загрузить сейчас, run — раз в час.
Ключ Xiaomi лежит только в томе этого контейнера (/state) и подходит ко всему аккаунту: не копировать, не печатать.
"""
from __future__ import annotations

import os
import sys
import time
from datetime import date, datetime, timedelta, timezone

import requests
from mifit import AuthError, MiFit
from mifit.auth.account_region import with_account_region
from mifit.auth.qr import exchange_sts, new_device_id, poll_qr_login, request_qr_login
from mifit.auth.session import save_session
from mifit.region import SID

URL = os.environ.get("REDHEAD_HEALTH_URL", "http://127.0.0.1:8765/health")
EVERY_SEC = 3600
DAYS = 3  # с запасом: часы могут отдать ночь с опозданием


def log(text: str) -> None:
    print(f"{datetime.now():%Y-%m-%d %H:%M:%S} {text}", flush=True)


def browser_url(login_url: str) -> str:
    """Без входа в браузере Xiaomi отвечает на свою ссылку голым JSON; та же страница без _json — обычная форма."""
    target = requests.get(login_url, timeout=30, allow_redirects=False).headers.get("Location", "")
    if not target.startswith("https://account.xiaomi.com/"):
        return login_url
    return target.replace("&_json=true", "")


def login(minutes: int = 30) -> None:
    """Ссылка живёт недолго, поэтому новая выдаётся, пока вход не подтвердят."""
    until = time.monotonic() + minutes * 60
    while time.monotonic() < until:
        http = requests.Session()
        device = new_device_id()
        challenge = request_qr_login(http, device_id=device)
        log(f"LOGIN {browser_url(challenge.login_url)}")
        started = time.monotonic()
        while time.monotonic() - started < 900:
            try:
                result = poll_qr_login(challenge, http, device_id=device)
            except requests.Timeout:
                continue
            except Exception as exc:  # noqa: BLE001 — срок ссылки вышел или отказ: дать новую
                log(f"вход не подтверждён: {type(exc).__name__}: {exc}")
                break
            session = with_account_region(exchange_sts(result, SID, http, device_id=device), http)
            save_session(session)
            log(f"вход выполнен, регион {session.region}")
            return
        time.sleep(5)
    sys.exit("вход не подтвердили")


def iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def payload(records: list) -> dict:
    """SleepRecord → JSON HC Webhook. Начало сна сервер берёт из stages."""
    return {"sleep": [
        {"metadata": {"id": f"mi-{s.start_epoch_s}"}, "session_end_time": iso(s.end_epoch_s),
         "duration_seconds": s.asleep_min * 60, "stages": [{"start_time": iso(s.start_epoch_s)}]}
        for r in records for s in r.sessions if s.asleep_min > 0]}


def sync(days: int = DAYS) -> None:
    today = date.today()
    result = MiFit().sleep((today - timedelta(days=days)).isoformat(), (today + timedelta(days=1)).isoformat())
    body = payload(result.records)
    if not body["sleep"]:
        log(f"сна в облаке за {days} дн. нет")
        return
    res = requests.post(URL, json=body, timeout=30, headers={"Authorization": f"Bearer {os.environ['DELIVERY_TOKEN']}"})
    res.raise_for_status()
    log(f"сон: {len(body['sleep'])} записей, дни {', '.join(sorted(res.json()['days'])) or '—'}")


def run() -> None:
    while True:
        try:
            sync()
        except AuthError as exc:
            log(f"нужен новый вход в Xiaomi: {exc}")
        except Exception as exc:  # noqa: BLE001 — сеть или облако: попробуем через час
            log(f"не загрузилось: {type(exc).__name__}: {exc}")
        time.sleep(EVERY_SEC)


if __name__ == "__main__":
    command = sys.argv[1] if len(sys.argv) > 1 else "run"
    if command == "login":
        login()
    elif command == "sync":
        sync(int(sys.argv[2]) if len(sys.argv) > 2 else DAYS)
    else:
        run()
