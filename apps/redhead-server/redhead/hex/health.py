"""Разбор данных часов из Health Connect и пересчёт показателей дня (SPEC «Изменения 0.15»).

Откуда: приложение HC Webhook на телефоне читает Health Connect (туда пишет Mi Fitness) и шлёт JSON
на POST /health. Формат — https://github.com/mcnaveen/health-connect-webhook/blob/main/docs/webhook.md
Что считаем из этого сами (владельцу не нужно ничего вводить):
* sleep_start / sleep_end — самая длинная сессия сна, закончившаяся в этот день (ночь, после которой проснулся);
* steps — сумма шагов за день;
* cardio_moderate_min / cardio_vigorous_min — по пульсу: «приступ» нагрузки = не меньше BOUT_MIN минут
  подряд с пульсом от 64 % максимума; минуты приступа с пульсом от 77 % — интенсивные, остальные — умеренные
  (границы — ACSM, доля от максимального пульса). Короткие всплески пульса (лестница, стресс) не считаются;
* тренировки (Mi Fitness пишет их редко, зато пульс — раз в час): ходьба и велосипед — умеренное кардио, бег,
  плавание и интервальные — интенсивное, силовые — strength_min; кардио дня = большее из «по пульсу» и «по тренировкам».
"""
from __future__ import annotations

import json
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo

MODERATE_FROM = 0.64   # доля максимального пульса: с неё нагрузка умеренная
VIGOROUS_FROM = 0.77   # с неё — интенсивная
BOUT_MIN = 10          # минут подряд нужно, чтобы нагрузка считалась (короткое — не тренировка)
MAX_GAP_SEC = 180      # провал датчика короче этого не рвёт приступ
MIN_SLEEP_SEC = 3 * 3600  # сессия короче — дневной сон, ночью не считается
SLEEP_MERGE_GAP_SEC = 4 * 3600  # куски сна с перерывом до 4 ч — одна ночь (владелец, 13.11.2026)
# Тип тренировки приходит либо словом (RUNNING), либо числом Health Connect (Mi Fitness шлёт «79»).
# Числа — ExerciseSessionRecord.EXERCISE_TYPE_* из Health Connect (developer.android.com): 70 — силовая,
# 81 — тяжёлая атлетика, 13 — гимнастика, 56 — бег, 36 — интервальная (HIIT), 74/75 — плавание, 8 — велосипед, 79 — ходьба.
STRENGTH_WORDS = ("STRENGTH", "WEIGHTLIFTING", "CALISTHENICS", "BODYWEIGHT")
STRENGTH_IDS = {"70", "81", "13"}
VIGOROUS_WORDS = ("RUNNING", "HIGH_INTENSITY", "HIIT", "SWIMMING", "ROWING", "JUMP_ROPE")
VIGOROUS_IDS = {"56", "36", "74", "75"}
MODERATE_WORDS = ("WALKING", "HIKING", "BIKING", "CYCLING", "ELLIPTICAL", "DANCING", "AEROBICS")
MODERATE_IDS = {"79", "8"}
KEEP_DAYS = 70         # сырые записи старше, кроме сна, хранить незачем (шестиугольник — 7 дней, приём — до 60)


@dataclass(frozen=True)
class Sample:
    kind: str       # steps | hr | sleep | ex
    rec_id: str
    start_ts: int
    end_ts: int
    value: float
    label: str = ""


def parse_ts(raw: Any) -> int | None:
    """Время из JSON: ISO-8601 с поясом («...Z» или «+03:00») или секунды Unix → секунды Unix. Непонятное — None."""
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        return int(raw / 1000) if raw > 1e11 else int(raw)  # миллисекунды на всякий случай
    if isinstance(raw, str):
        try:
            dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    return None


def _num(raw: Any) -> float | None:
    return float(raw) if isinstance(raw, (int, float)) and not isinstance(raw, bool) else None


def _rec_id(item: dict, fallback: str) -> str:
    meta = item.get("metadata")
    rid = meta.get("id") if isinstance(meta, dict) else None
    return rid if isinstance(rid, str) and rid else fallback


PHASES = ("deep", "light", "rem", "awake")
SLEEP_DETAILS = {**{p: (0, 1440) for p in PHASES}, "hr": (20, 250), "hr_min": (20, 250),
                 "spo2": (50, 100), "spo2_min": (50, 100), "score": (1, 100)}


def _sleep_details(raw: Any) -> str:
    """Качество куска сна (присылает mi-sleep) → JSON для label. Чего нет или что не похоже на правду — выкидываем."""
    if not isinstance(raw, dict):
        return ""
    out: dict[str, Any] = {}
    for key, (lo, hi) in SLEEP_DETAILS.items():
        n = _num(raw.get(key))
        if n is not None and lo <= n <= hi:
            out[key] = round(n)
    stages = [[round(s[0]), round(s[1]), s[2]] for s in raw.get("stages") or []
              if isinstance(s, list) and len(s) == 3 and s[2] in PHASES
              and _num(s[0]) is not None and _num(s[1]) is not None and s[0] >= 0 and 0 < s[1] <= 1440]
    if stages:
        out["stages"] = stages
    return json.dumps(out) if out else ""


def sleep_quality(night: Sample, pieces: list[Sample]) -> dict[str, Any] | None:
    """Качество ночи из её кусков: фазы складываем, пульс и кислород усредняем по длительности сна, минимум —
    наименьший, оценка общая на день. stages — [минута от отбоя, длина, фаза]. None — часы фаз не дали."""
    parts = [(p, json.loads(p.label)) for p in pieces
             if p.label and p.start_ts >= night.start_ts and p.end_ts <= night.end_ts]
    if not any(phase in d for _, d in parts for phase in PHASES):
        return None
    out: dict[str, Any] = {phase: sum(d.get(phase, 0) for _, d in parts) for phase in PHASES}
    for key in ("hr", "spo2"):
        known = [(d[key], p.value) for p, d in parts if key in d]
        out[key] = round(sum(v * w for v, w in known) / sum(w for _, w in known)) if known else None
    for key, pick in (("hr_min", min), ("spo2_min", min), ("score", max)):
        out[key] = pick((d[key] for _, d in parts if key in d), default=None)
    out["span"] = round((night.end_ts - night.start_ts) / 60)
    out["stages"] = [[round((p.start_ts - night.start_ts) / 60) + at, length, phase]
                     for p, d in parts for at, length, phase in d.get("stages", [])]
    return out


def parse_payload(payload: dict) -> tuple[list[Sample], list[tuple[str, str]]]:
    """JSON HC Webhook → (записи, удалённые). Лишние типы и битые записи пропускаются молча:
    приложение шлёт десятки типов данных, нам нужны четыре. Удалённые — пары (тип Health Connect, id)."""
    out: list[Sample] = []
    for item in payload.get("steps") or []:
        if not isinstance(item, dict):
            continue
        s, e, n = parse_ts(item.get("start_time")), parse_ts(item.get("end_time")), _num(item.get("count"))
        if s is not None and e is not None and n is not None and n >= 0:
            out.append(Sample("steps", _rec_id(item, str(s)), s, e, n))  # без id — по началу: конец растёт от синхронизации к синхронизации
    for item in payload.get("heart_rate") or []:
        if not isinstance(item, dict):
            continue
        t = parse_ts(item.get("time"))
        bpm = _num(item.get("avg", item.get("bpm")))
        if t is not None and bpm is not None and 20 <= bpm <= 250:
            out.append(Sample("hr", str(t // 60), t, t, bpm))  # rec_id пульса — минута: повтор заменяет
    for item in payload.get("sleep") or []:
        if not isinstance(item, dict):
            continue
        e, dur = parse_ts(item.get("session_end_time")), _num(item.get("duration_seconds"))
        if e is None or dur is None or dur <= 0:
            continue
        starts = [t for st in item.get("stages") or [] if isinstance(st, dict)
                  for t in [parse_ts(st.get("start_time"))] if t is not None]
        s = min(starts) if starts else int(e - dur)
        out.append(Sample("sleep", _rec_id(item, f"{s}-{e}"), s, e, dur, _sleep_details(item.get("details"))))
    for item in payload.get("exercise") or []:
        if not isinstance(item, dict):
            continue
        s, e = parse_ts(item.get("start_time")), parse_ts(item.get("end_time"))
        if s is not None and e is not None and e > s:
            out.append(Sample("ex", _rec_id(item, str(s)), s, e, float(e - s), str(item.get("type") or "")))
    deleted = [(str(d.get("type")), str(d.get("id"))) for d in payload.get("deleted") or []
               if isinstance(d, dict) and d.get("id")]
    return out, deleted


def exercise_kind(label: str) -> str:
    """Тип тренировки Health Connect (слово или число) → strength | vigorous | moderate | other."""
    name = label.strip().upper()
    for words, ids, kind in ((STRENGTH_WORDS, STRENGTH_IDS, "strength"), (VIGOROUS_WORDS, VIGOROUS_IDS, "vigorous"),
                             (MODERATE_WORDS, MODERATE_IDS, "moderate")):
        if name in ids or any(w in name for w in words):
            return kind
    return "other"


def local_day(ts: int, tz: ZoneInfo) -> date:
    return datetime.fromtimestamp(ts, tz).date()


def hhmm_minutes(ts: int, tz: ZoneInfo) -> float:
    """Время суток по поясу владельца в минутах от полуночи (так хранится сон в hex_metrics)."""
    dt = datetime.fromtimestamp(ts, tz)
    return float(dt.hour * 60 + dt.minute)


def cardio_minutes(minutes: dict[int, float], hr_max: float) -> tuple[int, int]:
    """minutes: минута Unix (ts // 60) → средний пульс. Возвращает (умеренные, интенсивные) минуты.
    Приступ — цепочка минут с пульсом ≥ MODERATE_FROM·hr_max, где соседние отсчёты не дальше MAX_GAP_SEC,
    длиной не меньше BOUT_MIN минут. Внутри приступа минута ≥ VIGOROUS_FROM·hr_max — интенсивная."""
    lo, hi = MODERATE_FROM * hr_max, VIGOROUS_FROM * hr_max
    moderate = vigorous = 0
    bout: list[float] = []
    prev = None

    def flush() -> None:
        nonlocal moderate, vigorous
        if len(bout) >= BOUT_MIN:
            vigorous += sum(1 for b in bout if b >= hi)
            moderate += sum(1 for b in bout if b < hi)
        bout.clear()

    for minute in sorted(minutes):
        bpm = minutes[minute]
        if prev is not None and (minute - prev) * 60 > MAX_GAP_SEC:
            flush()
        if bpm >= lo:
            bout.append(bpm)
        else:
            flush()
        prev = minute
    flush()
    return moderate, vigorous


def merge_sleep(sessions: list[Sample]) -> list[Sample]:
    """Склеить куски сна с перерывом не больше SLEEP_MERGE_GAP_SEC. value склейки — сумма сна кусков
    (перерывы не считаются сном), начало — первого куска, конец — последнего."""
    merged: list[Sample] = []
    for s in sorted(sessions, key=lambda x: x.start_ts):
        last = merged[-1] if merged else None
        if last is not None and s.start_ts - last.end_ts <= SLEEP_MERGE_GAP_SEC:
            merged[-1] = Sample("sleep", last.rec_id, last.start_ts, max(last.end_ts, s.end_ts),
                                last.value + s.value)
        else:
            merged.append(s)
    return merged


def prefer_cloud(samples: list[Sample]) -> list[Sample]:
    """Одно и то же приходит с телефона (Health Connect) и из облака Xiaomi (mi-sleep, id «mi-…»).
    Облако полнее, поэтому если за день есть оно — записи телефона не берём, иначе посчитали бы дважды."""
    return [s for s in samples if s.rec_id.startswith("mi-")] or samples


def day_metrics(samples: dict[str, list[Sample]], tz: ZoneInfo, hr_max: float,
                sleep_from: int | None = None) -> dict[str, float]:
    """Показатели одного дня из накопленных записей (samples: kind → записи, отобранные на этот день;
    сон — ещё и куски, закончившиеся за SLEEP_MERGE_GAP_SEC до начала дня sleep_from, для склейки).
    Возвращает только то, что часы знают: нет сессии сна — нет sleep_*, нет пульса — нет кардио."""
    out: dict[str, float] = {}
    steps = samples.get("steps")
    if steps:
        out["steps"] = float(round(sum(s.value for s in steps)))
    # Часы делят ночь на куски (проснулся и снова уснул) — куски с перерывом до SLEEP_MERGE_GAP_SEC
    # склеиваем в одну ночь (решение владельца 13.11.2026). Ночь — склейка с наибольшим сном;
    # она должна закончиться в этот день (sleep_from — начало дня): кусок вчерашнего вечера
    # приходит только ради склейки.
    nights = [n for n in merge_sleep(samples.get("sleep", []))
              if n.value >= MIN_SLEEP_SEC and (sleep_from is None or n.end_ts >= sleep_from)]
    if nights:
        night = max(nights, key=lambda s: s.value)
        out["sleep_start"] = hhmm_minutes(night.start_ts, tz)
        out["sleep_end"] = hhmm_minutes(night.end_ts, tz)
    mod = vig = 0
    hr = samples.get("hr")
    if hr:
        buckets: dict[int, list[float]] = defaultdict(list)
        for s in hr:
            buckets[s.start_ts // 60].append(s.value)
        mod, vig = cardio_minutes({m: sum(v) / len(v) for m, v in buckets.items()}, hr_max)
    ex_mod = ex_vig = 0
    strength = []
    for s in samples.get("ex", []):
        kind = exercise_kind(s.label)
        if kind == "strength":
            strength.append(s)
        elif kind == "vigorous":
            ex_vig += round(s.value / 60)
        elif kind == "moderate":
            ex_mod += round(s.value / 60)
    # Пульс и тренировка описывают одни и те же минуты — берём большее, а не сумму
    if hr or ex_mod or ex_vig:
        out["cardio_moderate_min"], out["cardio_vigorous_min"] = float(max(mod, ex_mod)), float(max(vig, ex_vig))
    if strength:
        out["strength_min"] = float(round(sum(s.value for s in strength) / 60))
    return out
