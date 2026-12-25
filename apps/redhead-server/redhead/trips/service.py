"""Хранение поездок, PDF-билетов и расчёт напоминаний."""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable

import aiosqlite

from redhead.timeutil import from_iso, to_iso, utcnow
from redhead.trips.parse import TripData

MIN_DELAY, MAX_DELAY = -720, 1440
KEEP_TICKET = timedelta(days=7)
# Ограничение push: FCM принимает не больше 4 КБ данных вместе с остальными полями
PUSH_TRIPS_BYTES = 2800

# код напоминания → за сколько до отправления (для arr15 — до прибытия), для кого
_REMINDERS = (
    ("d24", timedelta(hours=24), None),
    ("h3", timedelta(hours=3), None),
    ("m60", timedelta(minutes=60), "flight"),
    ("m40", timedelta(minutes=40), None),
    ("arr15", timedelta(minutes=15), "train"),
)


class TripService:
    def __init__(self, db: aiosqlite.Connection, lock: asyncio.Lock, tickets_dir: Path | str,
                 clock: Callable[[], datetime] = utcnow) -> None:
        self.db = db
        self.lock = lock
        self.tickets_dir = Path(tickets_dir)
        self.clock = clock

    async def _write(self, sql: str, args: tuple) -> aiosqlite.Cursor:
        async with self.lock:
            cur = await self.db.execute(sql, args)
            await self.db.commit()
            return cur

    async def _row(self, trip_id: int) -> aiosqlite.Row | None:
        if not 0 < trip_id < 2**62:
            return None
        cur = await self.db.execute("SELECT * FROM trips WHERE id = ?", (trip_id,))
        return await cur.fetchone()

    async def _rows(self) -> list[aiosqlite.Row]:
        cur = await self.db.execute("SELECT * FROM trips ORDER BY id")
        return list(await cur.fetchall())

    @staticmethod
    def _times(row: aiosqlite.Row) -> tuple[datetime, datetime | None]:
        """Отправление и прибытие с учётом задержки."""
        delay = timedelta(minutes=row["delay_min"])
        arrive = datetime.fromisoformat(row["arrive_at"]) + delay if row["arrive_at"] else None
        return datetime.fromisoformat(row["depart_at"]) + delay, arrive

    def _public(self, row: aiosqlite.Row) -> dict[str, Any]:
        depart, arrive = self._times(row)
        return {
            "id": row["id"], "kind": row["kind"], "number": row["number"], "carriage": row["carriage"],
            "seat": row["seat"], "from": row["from_name"], "to": row["to_name"],
            "depart_at": depart.isoformat(timespec="seconds"),
            "arrive_at": arrive.isoformat(timespec="seconds") if arrive else None,
            "delay_min": row["delay_min"],
            "ticket_url": f"/mari/ticket/{row['id']}" if row["ticket"] else None,
        }

    async def get(self, trip_id: int) -> dict[str, Any] | None:
        row = await self._row(trip_id)
        return self._public(row) if row else None

    async def upcoming(self) -> list[dict[str, Any]]:
        """Будущие и идущие поездки (до часа после прибытия), по времени отправления."""
        now = self.clock()
        found = []
        for row in await self._rows():
            depart, arrive = self._times(row)
            if (arrive or depart) + timedelta(hours=1) >= now:
                found.append((depart, row["id"], self._public(row)))
        return [item[2] for item in sorted(found, key=lambda x: x[:2])]

    async def push_json(self) -> str:
        """Список поездок компактной строкой для push; дальние отбрасываются, если не помещаются."""
        trips = await self.upcoming()
        while True:
            raw = json.dumps(trips, ensure_ascii=False, separators=(",", ":"))
            if len(raw.encode("utf-8")) <= PUSH_TRIPS_BYTES:
                return raw
            trips.pop()

    def _save_pdf(self, pdf: bytes) -> str:
        self.tickets_dir.mkdir(parents=True, exist_ok=True)
        name = f"{uuid.uuid4().hex}.pdf"
        (self.tickets_dir / name).write_bytes(pdf)
        return name

    def _remove_pdf(self, name: str | None) -> None:
        if name:
            (self.tickets_dir / name).unlink(missing_ok=True)

    async def add(self, data: TripData, pdf: bytes | None = None) -> dict[str, Any]:
        """Добавить поездку. Тот же билет повторно — заменяет PDF, не создавая копию."""
        ticket = self._save_pdf(pdf) if pdf is not None else None
        depart = data.depart_at.isoformat(timespec="seconds")
        arrive = data.arrive_at.isoformat(timespec="seconds") if data.arrive_at else None
        same = next((r for r in await self._rows()
                     if (r["kind"], r["number"], r["carriage"], r["seat"], r["depart_at"], r["to_name"])
                     == (data.kind, data.number, data.carriage, data.seat, depart, data.to_name)), None)
        if same is not None:
            if ticket:
                await self._write("UPDATE trips SET ticket = ? WHERE id = ?", (ticket, same["id"]))
                self._remove_pdf(same["ticket"])
            return await self.get(same["id"])  # type: ignore[return-value]
        cur = await self._write(
            "INSERT INTO trips(kind, number, carriage, seat, from_name, to_name, depart_at, arrive_at, "
            "ticket, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (data.kind, data.number, data.carriage, data.seat, data.from_name, data.to_name, depart,
             arrive, ticket, to_iso(self.clock())))
        return await self.get(int(cur.lastrowid))  # type: ignore[return-value]

    async def delay(self, trip_id: int, minutes: int) -> dict[str, Any] | None:
        """Сдвинуть время поездки на minutes (накапливается). None — поездки нет."""
        row = await self._row(trip_id)
        if row is None:
            return None
        total = max(MIN_DELAY, min(MAX_DELAY, row["delay_min"] + minutes))
        await self._write("UPDATE trips SET delay_min = ? WHERE id = ?", (total, trip_id))
        return await self.get(trip_id)

    async def delete(self, trip_id: int) -> dict[str, Any] | None:
        """Удалить поездку и её билет. Возвращает удалённую или None."""
        row = await self._row(trip_id)
        if row is None:
            return None
        await self._write("DELETE FROM trips WHERE id = ?", (trip_id,))
        self._remove_pdf(row["ticket"])
        return self._public(row)

    async def ticket_path(self, trip_id: int) -> Path | None:
        row = await self._row(trip_id)
        if row is None or not row["ticket"]:
            return None
        path = self.tickets_dir / row["ticket"]
        return path if path.is_file() else None

    async def due(self) -> list[tuple[dict[str, Any], str, list[str]]]:
        """Напоминания к отправке: (поездка, код для текста, все коды, которые этим закрываются).

        Напоминания, время которых прошло ещё до добавления поездки, не отправляются.
        Если после простоя сервера накопилось несколько — уходит только самое позднее.
        """
        now = self.clock()
        out = []
        for row in await self._rows():
            depart, arrive = self._times(row)
            added = from_iso(row["created_at"])
            sent = set(row["sent"].split(","))
            before: list[tuple[datetime, str]] = []
            for code, lead, only in _REMINDERS:
                target = arrive if code == "arr15" else depart
                if code in sent or (only and row["kind"] != only) or target is None:
                    continue
                fire = target - lead
                if not (added <= fire <= now < target):
                    continue
                if code == "arr15":
                    out.append((self._public(row), code, [code]))
                else:
                    before.append((fire, code))
            if before:
                out.append((self._public(row), max(before)[1], [c for _, c in before]))
        return out

    async def mark_sent(self, trip_id: int, codes: list[str]) -> None:
        row = await self._row(trip_id)
        if row is not None:
            sent = sorted({*filter(None, row["sent"].split(",")), *codes})
            await self._write("UPDATE trips SET sent = ? WHERE id = ?", (",".join(sent), trip_id))

    async def cleanup(self) -> None:
        """Удалить PDF через 7 дней после прибытия."""
        now = self.clock()
        for row in await self._rows():
            depart, arrive = self._times(row)
            if row["ticket"] and now - (arrive or depart) > KEEP_TICKET:
                await self._write("UPDATE trips SET ticket = NULL WHERE id = ?", (row["id"],))
                self._remove_pdf(row["ticket"])
