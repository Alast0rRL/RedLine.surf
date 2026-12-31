"""Шестиугольник здоровья: хранение показателей и сборка недельного отчёта (SPEC «Изменения 0.14»).

Откуда берутся данные:
* кайдзен (Big Pickle на ноутбуке) вечером присылает показатели дня — POST /hex (api/server.py,
  скрипт picker/send_hex.py): питание по еде за день, сон и активность с часов, алкоголь, самочувствие;
* команды бота — запасной ручной ввод: /sleep, /workout, /med (bot/hex_handlers.py).

Повторная запись того же показателя за тот же день заменяет значение: кайдзен присылает итог дня.
Исключение — /workout: минуты тренировки прибавляются (две тренировки за день — два вызова).
Калории — только за дни, по которым прошёл кайдзен (см. days); если он их не прислал, берутся
из учёта еды Мари за этот день.
"""
from __future__ import annotations

from collections.abc import Callable
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import aiosqlite

from redhead.hex import health
from redhead.hex.score import MED_ITEMS, METRICS, WINDOW_DAYS, HexReport, compute
from redhead.plans.service import parse_hhmm
from redhead.settings_repo import Settings
from redhead.timeutil import record_now, to_iso, utcnow

MAX_PAST_DAYS = 60  # старше — не принимаем: в шестиугольник (7 дней) это уже не попадёт, скорее опечатка


def parse_value(key: str, raw: Any) -> float:
    """Значение показателя из JSON или команды → число для БД. Ошибка — ValueError по-русски.
    Время сна «23:30» → 1410 (минуты от полуночи); числа — в пределах METRICS (защита от опечаток)."""
    metric = METRICS.get(key)
    if metric is None:
        raise ValueError(f"неизвестный показатель «{key}»; можно: {', '.join(METRICS)}")
    if metric.time:
        if not isinstance(raw, str):
            raise ValueError(f"{key}: нужно время строкой ЧЧ:ММ")
        hh, mm = parse_hhmm(raw).split(":")
        return float(int(hh) * 60 + int(mm))
    if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
        raise ValueError(f"{key}: нужно число")
    try:
        value = float(str(raw).replace(",", ".").strip())
    except ValueError:
        raise ValueError(f"{key}: нужно число, а не «{raw}»") from None
    if not metric.low <= value <= metric.high:
        raise ValueError(f"{key}: {value:g} — вне пределов {metric.low:g}–{metric.high:g}")
    return value


class HexService:
    def __init__(self, db: aiosqlite.Connection, settings: Settings,
                 day_kcal: Callable[[date], Any] | None = None,
                 clock: Callable[[], datetime] = utcnow, hr_max: float = 190) -> None:
        """day_kcal — async-функция «съедено ккал за день по учёту Мари» (0 — записей нет);
        None — калории только от кайдзена."""
        self.db = db
        self.settings = settings
        self.lock = settings.lock  # общая блокировка записи в БД
        self.day_kcal = day_kcal
        self.clock = clock
        self.hr_max = hr_max  # максимальный пульс: зоны кардио по данным часов

    async def today(self) -> date:
        return record_now(self.clock).astimezone(ZoneInfo(await self.settings.tz())).date()

    async def check_day(self, day: date) -> None:
        """День в будущем или слишком давно — ValueError."""
        today = await self.today()
        if day > today:
            raise ValueError("дата ещё не наступила")
        if day < today - timedelta(days=MAX_PAST_DAYS):
            raise ValueError(f"дата старше {MAX_PAST_DAYS} дней")

    # ------------------------------------------------------------------ запись
    async def save_metrics(self, day: date, metrics: dict[str, Any], source: str) -> list[str]:
        """Записать показатели дня (заменяя прежние). null — удалить показатель (исправление).
        Сначала проверяется всё, потом пишется всё: ошибка в одном — не пишется ничего.
        Возвращает имена записанных/удалённых показателей."""
        await self.check_day(day)
        parsed = {k: (None if v is None else parse_value(k, v)) for k, v in metrics.items()}
        now = to_iso(self.clock())
        async with self.lock:
            for key, value in parsed.items():
                if value is None:
                    await self.db.execute("DELETE FROM hex_metrics WHERE local_date = ? AND key = ?",
                                          (day.isoformat(), key))
                else:
                    await self.db.execute(
                        "INSERT INTO hex_metrics(local_date, key, value, source, updated_at) VALUES (?, ?, ?, ?, ?) "
                        "ON CONFLICT(local_date, key) DO UPDATE SET value = excluded.value, "
                        "source = excluded.source, updated_at = excluded.updated_at",
                        (day.isoformat(), key, value, source, now))
            await self.db.commit()
        return list(parsed)

    async def add_minutes(self, day: date, key: str, minutes: float) -> float:
        """/workout: прибавить минуты к показателю дня. Возвращает итог за день."""
        await self.check_day(day)
        parse_value(key, minutes)
        async with self.lock:
            cur = await self.db.execute("SELECT value FROM hex_metrics WHERE local_date = ? AND key = ?",
                                        (day.isoformat(), key))
            row = await cur.fetchone()
            total = (row["value"] if row else 0.0) + minutes
            parse_value(key, total)  # итог тоже в пределах (600 мин силовой за день — уже опечатка)
            await self.db.execute(
                "INSERT INTO hex_metrics(local_date, key, value, source, updated_at) VALUES (?, ?, ?, 'manual', ?) "
                "ON CONFLICT(local_date, key) DO UPDATE SET value = excluded.value, "
                "source = excluded.source, updated_at = excluded.updated_at",
                (day.isoformat(), key, total, to_iso(self.clock())))
            await self.db.commit()
        return total

    async def ingest_health(self, payload: dict) -> dict[str, list[str]]:
        """Данные часов из Health Connect (POST /health): накопить записи и пересчитать затронутые дни.

        Записи (шаги, пульс, сон, тренировки) копятся в hc_samples — приложение шлёт только новое, а шаги и
        минуты кардио считаются за весь день. Пересчитанные показатели пишутся с источником watch; показатель,
        который владелец ввёл сам (manual) или прислал кайдзен, часы не затирают. Возвращает {день: [показатели]}.
        """
        samples, deleted = health.parse_payload(payload)
        tz = ZoneInfo(await self.settings.tz())
        today = await self.today()
        kinds = {"steps": "steps", "heart_rate": "hr", "sleep": "sleep", "exercise": "ex"}
        days: set[date] = set()
        for s in samples:  # сон относится ко дню подъёма, остальное — ко дню начала
            days.add(health.local_day(s.end_ts if s.kind == "sleep" else s.start_ts, tz))
        if deleted:  # у удалённой записи времени нет — пересчитываем последние дни
            days.update(today - timedelta(days=n) for n in range(3))
        oldest = today - timedelta(days=MAX_PAST_DAYS)
        # старые дни — только ради сна (история хранится вся): остальные сырые записи за них уже вычищены
        sleep_days = {health.local_day(s.end_ts, tz) for s in samples if s.kind == "sleep"}
        days = {d for d in days if d <= today and (d >= oldest or d in sleep_days)}
        saved: dict[str, list[str]] = {}
        now = to_iso(self.clock())
        async with self.lock:
            for kind_hc, rec_id in deleted:
                if kind_hc in kinds:
                    await self.db.execute("DELETE FROM hc_samples WHERE kind = ? AND rec_id = ?", (kinds[kind_hc], rec_id))
            for s in samples:
                await self.db.execute(
                    "INSERT INTO hc_samples(kind, rec_id, start_ts, end_ts, value, label) VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(kind, rec_id) DO UPDATE SET start_ts = excluded.start_ts, end_ts = excluded.end_ts, "
                    "value = excluded.value, label = excluded.label",
                    (s.kind, s.rec_id, s.start_ts, s.end_ts, s.value, s.label))
            cutoff = int(self.clock().timestamp()) - health.KEEP_DAYS * 86400
            await self.db.execute("DELETE FROM hc_samples WHERE kind != 'sleep' AND end_ts < ?", (cutoff,))
            for day in sorted(days):
                lo = int(datetime.combine(day, datetime.min.time(), tz).timestamp())
                hi = int(datetime.combine(day + timedelta(days=1), datetime.min.time(), tz).timestamp())
                cur = await self.db.execute(
                    "SELECT kind, rec_id, start_ts, end_ts, value, label FROM hc_samples WHERE "
                    "(kind = 'sleep' AND end_ts >= ? AND end_ts < ?) OR (kind != 'sleep' AND start_ts >= ? AND start_ts < ?)",
                    (lo - health.SLEEP_MERGE_GAP_SEC, hi, lo, hi))  # сон — и вчерашний вечер, для склейки кусков
                by_kind: dict[str, list[health.Sample]] = {}
                for r in await cur.fetchall():
                    by_kind.setdefault(r["kind"], []).append(health.Sample(*tuple(r)))
                for kind in ("steps", "sleep", "ex"):  # пульс не двоится: его id — минута
                    if kind in by_kind:
                        by_kind[kind] = health.prefer_cloud(by_kind[kind])
                if day < oldest:
                    by_kind = {"sleep": by_kind.get("sleep", [])}
                metrics = health.day_metrics(by_kind, tz, self.hr_max, sleep_from=lo)
                cur = await self.db.execute("SELECT key, source FROM hex_metrics WHERE local_date = ?", (day.isoformat(),))
                own = {r["key"] for r in await cur.fetchall() if r["source"] != "watch"}  # чужое не затираем
                written = []
                for key, value in metrics.items():
                    if key in own:
                        continue
                    parse_value(key, value if key not in ("sleep_start", "sleep_end") else
                                f"{int(value) // 60:02d}:{int(value) % 60:02d}")  # те же пределы, что у ручного ввода
                    await self.db.execute(
                        "INSERT INTO hex_metrics(local_date, key, value, source, updated_at) VALUES (?, ?, ?, 'watch', ?) "
                        "ON CONFLICT(local_date, key) DO UPDATE SET value = excluded.value, "
                        "source = excluded.source, updated_at = excluded.updated_at",
                        (day.isoformat(), key, value, now))
                    written.append(key)
                if written:
                    saved[day.isoformat()] = written
            await self.db.commit()
        return saved

    async def set_med(self, items: dict[str, date]) -> None:
        """Медицина: дата последней проверки по каждому пункту (MED_ITEMS). Дата в будущем — ошибка."""
        today = await self.today()
        for key, d in items.items():
            if key not in MED_ITEMS:
                raise ValueError(f"неизвестный пункт медицины «{key}»; можно: {', '.join(MED_ITEMS)}")
            if d > today:
                raise ValueError(f"{key}: дата ещё не наступила")
        now = to_iso(self.clock())
        async with self.lock:
            for key, d in items.items():
                await self.db.execute(
                    "INSERT INTO hex_med(item, last_date, updated_at) VALUES (?, ?, ?) ON CONFLICT(item) "
                    "DO UPDATE SET last_date = excluded.last_date, updated_at = excluded.updated_at",
                    (key, d.isoformat(), now))
            await self.db.commit()

    # ------------------------------------------------------------------ чтение
    async def med(self) -> dict[str, date]:
        cur = await self.db.execute("SELECT item, last_date FROM hex_med")
        return {r["item"]: date.fromisoformat(r["last_date"]) for r in await cur.fetchall()}

    async def days(self, start: date, end: date) -> dict[date, dict[str, float]]:
        """Показатели по дням за start..end.

        Калории считаются только за дни, «закрытые» кайдзеном (он прислал хоть один показатель):
        день без кайдзена — ещё не законченный или записанный не полностью, и его неполные
        калории выглядели бы как недоедание (решение владельца 02.11.2026). В закрытый день
        калории — от кайдзена, а если он их не прислал — из учёта еды Мари.
        """
        cur = await self.db.execute(
            "SELECT local_date, key, value, source FROM hex_metrics WHERE local_date BETWEEN ? AND ?",
            (start.isoformat(), end.isoformat()))
        out: dict[date, dict[str, float]] = {}
        closed: set[date] = set()  # дни, за которые пришли данные кайдзена
        for r in await cur.fetchall():
            day = date.fromisoformat(r["local_date"])
            out.setdefault(day, {})[r["key"]] = r["value"]
            if r["source"] == "kaizen":
                closed.add(day)
        for day in closed:
            if "kcal" not in out[day] and self.day_kcal is not None:
                kcal = await self.day_kcal(day)
                if kcal:
                    out[day]["kcal"] = float(kcal)
        # День без кайдзена: калорий в шестиугольнике нет (ручные команды калории не пишут, так что
        # здесь убирать нечего, — правило записано явно, чтобы новая команда его не обошла)
        for day, metrics in out.items():
            if day not in closed:
                metrics.pop("kcal", None)
        return {d: m for d, m in out.items() if m}

    async def sleep_days(self, start: date, end: date) -> dict[date, dict[str, Any]]:
        """Сон по дням подъёма за start..end: {start, end — минуты от полуночи, minutes, source}.
        Только дни, где есть и отбой, и подъём; если хоть одно из двух введено вручную — source manual."""
        cur = await self.db.execute(
            "SELECT local_date, key, value, source FROM hex_metrics WHERE key IN ('sleep_start', 'sleep_end') "
            "AND local_date BETWEEN ? AND ?", (start.isoformat(), end.isoformat()))
        rows: dict[str, dict[str, Any]] = {}
        for r in await cur.fetchall():
            rows.setdefault(r["local_date"], {})[r["key"]] = (int(r["value"]), r["source"])
        out: dict[date, dict[str, Any]] = {}
        for day, pair in rows.items():
            if len(pair) == 2:
                (lo, src_lo), (hi, src_hi) = pair["sleep_start"], pair["sleep_end"]
                out[date.fromisoformat(day)] = {"start": lo, "end": hi, "minutes": (hi - lo) % 1440,
                                                "source": "manual" if "manual" in (src_lo, src_hi) else src_hi}
        await self._add_quality(out)
        return out

    async def _add_quality(self, nights: dict[date, dict[str, Any]]) -> None:
        """Чистый сон и качество ночей по записям часов: ночь бывает из кусков, перерывы между ними — не сон.
        Ночь ищем по длине от отбоя до подъёма, а не по часам: пояс мог смениться после записи."""
        days = [d for d, night in nights.items() if night["source"] == "watch"]
        if not days:
            return

        def noon(day: date) -> int:
            return int(datetime.combine(day, datetime.min.time(), ZoneInfo("UTC")).timestamp()) + 43200

        cur = await self.db.execute(
            "SELECT kind, rec_id, start_ts, end_ts, value, label FROM hc_samples WHERE kind = 'sleep' "
            "AND end_ts BETWEEN ? AND ?", (noon(min(days)) - 2 * 86400, noon(max(days)) + 86400))
        samples = [health.Sample(*tuple(r)) for r in await cur.fetchall()]
        for day in days:
            mid, span = noon(day), nights[day]["minutes"]
            pieces = health.prefer_cloud([s for s in samples if mid - 2 * 86400 <= s.end_ts <= mid + 86400])
            for merged in health.merge_sleep(pieces):
                if merged.end_ts >= mid - 86400 and abs(merged.end_ts // 60 - merged.start_ts // 60 - span) <= 1:
                    nights[day]["minutes"] = round(merged.value / 60)
                    nights[day]["quality"] = health.sleep_quality(merged, pieces)
                    break

    async def last_sleep_day(self) -> date | None:
        """Последний день, за который есть и отбой, и подъём; None — сна не было ни разу."""
        cur = await self.db.execute(
            "SELECT local_date FROM hex_metrics WHERE key IN ('sleep_start', 'sleep_end') "
            "GROUP BY local_date HAVING COUNT(*) = 2 ORDER BY local_date DESC LIMIT 1")
        row = await cur.fetchone()
        return date.fromisoformat(row["local_date"]) if row is not None else None

    async def report(self, end: date | None = None) -> HexReport:
        """Шестиугольник за 7 дней по end (по умолчанию — сегодня) включительно."""
        end = end or await self.today()
        norms = await self.settings.norms()
        days = await self.days(end - timedelta(days=WINDOW_DAYS - 1), end)
        return compute(days, await self.med(), norms.kcal if norms else None, end)
