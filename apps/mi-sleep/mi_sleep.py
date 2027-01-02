"""Сон, шаги, пульс и тренировки из облака Xiaomi (Mi Fitness) → RedHead (POST /health, тот же формат, что у HC Webhook).

login — вход по ссылке/QR (один раз), sync [дней] — загрузить сейчас, run — раз в час
и сразу, когда RedHead просит сон (владелец проснулся).
Ключ Xiaomi лежит только в томе этого контейнера (/state) и подходит ко всему аккаунту: не копировать, не печатать.
"""
from __future__ import annotations

import os
import sys
import time
from datetime import date, datetime, timedelta, timezone

import requests
from mifit import AuthError, MiFit, MiFitError
from mifit.auth.account_region import with_account_region
from mifit.auth.qr import exchange_sts, new_device_id, poll_qr_login, request_qr_login
from mifit.auth.session import save_session
from mifit.region import SID

URL = os.environ.get("REDHEAD_HEALTH_URL", "http://127.0.0.1:8765/health")
EVERY_SEC = 3600
RETRY_SEC = 300  # после сбоя ждать час незачем
WAIT_SEC = 25    # RedHead держит запрос не дольше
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


# Виды тренировок, которых нет в mifit; незнакомый вид RedHead считает только по пульсу
SPORTS = {2: "walking", 3: "running", 7: "biking_stationary", 303: "strength_training"}


def sleep(data) -> list:
    """Начало сна сервер берёт из stages, качество — из details (фазы в минутах от начала, пульс, кислород, оценка)."""
    segments = {}  # пульс, кислород и оценку mifit по отдельным кускам не отдаёт — берём из исходного ответа
    for value in data.raw:
        for seg in value.get("segment_details") or []:
            segments[seg.get("bedtime")] = {**seg, "score": value.get("sleep_score")}
    out = []
    for s in (s for r in data.records for s in r.sessions if s.asleep_min > 0):
        seg = segments.get(s.start_epoch_s, {})
        out.append({
            "metadata": {"id": f"mi-{s.start_epoch_s}"}, "session_end_time": iso(s.end_epoch_s),
            "duration_seconds": s.asleep_min * 60, "stages": [{"start_time": iso(s.start_epoch_s)}],
            "details": {
                "deep": s.deep_min, "light": s.light_min, "rem": s.rem_min, "awake": s.awake_min,
                "hr": seg.get("avg_hr"), "hr_min": seg.get("min_hr"),
                "spo2": seg.get("avg_spo2"), "spo2_min": seg.get("min_spo2"), "score": seg.get("score"),
                "stages": [[round((p.start_epoch_s - s.start_epoch_s) / 60), round((p.end_epoch_s - p.start_epoch_s) / 60),
                            p.stage] for p in s.stages]}})
    return out


def steps(data) -> list:
    """Итог дня одной записью: id — начало дня, поэтому повтор заменяет прежнее число."""
    return [{"metadata": {"id": f"mi-{r.epoch_s}"}, "start_time": iso(r.epoch_s), "end_time": iso(r.epoch_s + 86399),
             "count": r.steps} for r in data.records]


def heart_rate(data) -> list:
    return [{"time": iso(p.epoch_s), "bpm": p.bpm} for p in data.records]


def exercise(data) -> list:
    return [{"metadata": {"id": f"mi-{w.start_epoch_s}"}, "start_time": iso(w.start_epoch_s),
             "end_time": iso(w.start_epoch_s + w.duration_s),
             "type": w.sport or SPORTS.get(w.source_sport_code) or f"mi_{w.source_sport_code}"}
            for w in data.records if w.duration_s]


# тип в JSON HC Webhook → (метод mifit, перевод записей)
KINDS = {"sleep": ("sleep", sleep), "steps": ("steps", steps), "heart_rate": ("heart_rate", heart_rate),
         "exercise": ("workouts", exercise)}
CHUNK_DAYS = 5  # пульс — около 1400 точек в день: большую догрузку режем


def headers() -> dict:
    return {"Authorization": f"Bearer {os.environ['DELIVERY_TOKEN']}"}


def sync(days: int = DAYS, kinds: tuple = tuple(KINDS)) -> None:
    """Сбой одного вида данных не мешает остальным; о нём сообщаем в конце."""
    today, client, failed = date.today(), MiFit(), []
    for kind in kinds:
        method, convert = KINDS[kind]
        count, updated = 0, set()
        try:
            for back in range(days, -1, -CHUNK_DAYS):
                start = today - timedelta(days=back)
                end = min(start + timedelta(days=CHUNK_DAYS - 1), today)
                items = convert(getattr(client, method)(start.isoformat(), end.isoformat()))
                if not items:
                    continue
                res = requests.post(URL, json={kind: items}, timeout=60, headers=headers())
                res.raise_for_status()
                count += len(items)
                updated |= set(res.json()["days"])
        except AuthError:
            raise
        except (MiFitError, requests.RequestException) as exc:
            failed.append(kind)
            log(f"{kind}: не загрузилось: {type(exc).__name__}: {exc}")
        else:
            log(f"{kind}: {count} записей, дней обновлено {len(updated)}, последний {max(updated, default='—')}")
    if failed:
        raise RuntimeError(f"не загрузилось: {', '.join(failed)}")


def wanted(timeout: int) -> bool | None:
    """Просит ли RedHead сон прямо сейчас; None — RedHead не отвечает."""
    try:
        res = requests.get(f"{URL}/wait", params={"timeout": timeout}, timeout=timeout + 10, headers=headers())
        res.raise_for_status()
        return bool(res.json().get("sleep"))
    except (requests.RequestException, ValueError):
        return None


def attempt(*args) -> int:
    """Загрузить и вернуть, через сколько секунд повторить."""
    try:
        sync(*args)
        return EVERY_SEC
    except AuthError as exc:
        log(f"нужен новый вход в Xiaomi: {exc}")
        return EVERY_SEC
    except Exception as exc:  # noqa: BLE001 — сеть или облако: попробуем ещё раз
        log(f"не загрузилось: {type(exc).__name__}: {exc}")
        return RETRY_SEC


def run() -> None:
    # после включения хоума RedHead поднимается позже нас — без ожидания первый сон пропадал на час
    for _ in range(60):
        if wanted(0) is not None:
            break
        time.sleep(2)
    while True:
        until = time.monotonic() + attempt()
        while time.monotonic() < until:
            want = wanted(WAIT_SEC)
            if want:
                attempt(1, ("sleep",))
            elif want is None:
                time.sleep(5)


if __name__ == "__main__":
    command = sys.argv[1] if len(sys.argv) > 1 else "run"
    if command == "login":
        login()
    elif command == "sync":
        sync(int(sys.argv[2]) if len(sys.argv) > 2 else DAYS)
    else:
        run()
