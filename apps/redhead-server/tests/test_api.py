"""API доставки: токен, pending, ack (идемпотентность), вложения, ежедневные заметки."""
from datetime import date

import pytest

from redhead.api.server import create_app
from redhead.daily.dirty import mark_dirty
from redhead.timeutil import to_iso, utcnow

TOKEN = "x" * 32
H = {"Authorization": f"Bearer {TOKEN}"}


async def seed_message(db, *, text: str = "заметка", attachment: tuple[str, bytes] | None = None) -> int:
    """Положить в очередь готовую заметку (статус pending) и, при желании, вложение."""
    now = to_iso(utcnow())
    cur = await db.execute(
        "INSERT INTO inbox_messages (chat_id, first_tg_message_id, kind, received_at, note_name, markdown, status) "
        "VALUES (1, ?, 'text', ?, ?, ?, 'pending')",
        (seed_message.counter, now, f"note-{seed_message.counter}.md", text),
    )
    inbox_id = cur.lastrowid
    seed_message.counter += 1
    if attachment is not None:
        name, data = attachment
        await db.execute(
            "INSERT INTO inbox_attachments (inbox_id, position, kind, subfolder, file_name, size_bytes, "
            "sha256, local_path, status) VALUES (?, 0, 'photo', 'photos', ?, ?, NULL, ?, 'ok')",
            (inbox_id, name, len(data), name),
        )
    await db.commit()
    return inbox_id


seed_message.counter = 1


@pytest.fixture
async def client(db, tmp_path, aiohttp_client):
    errors = []

    async def report(day, reason):
        errors.append((day, reason))

    media = tmp_path / "media"
    media.mkdir()
    app = create_app(db, TOKEN, media, report)
    c = await aiohttp_client(app)
    c.errors, c.db, c.media = errors, db, media
    return c


async def test_requires_token(client):
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": TOKEN}):
        r = await client.get("/api/v1/inbox/pending", headers=headers)
        assert r.status == 401 and (await r.json()) == {"error": "unauthorized"}


def test_short_token_rejected(db, tmp_path):
    with pytest.raises(ValueError):
        create_app(db, "short", tmp_path, None)


async def test_pending_attachment_ack_idempotent(client):
    (client.media / "photo.jpg").write_bytes(b"data-big1")
    await seed_message(client.db, text="фото", attachment=("photo.jpg", b"data-big1"))
    items = (await (await client.get("/api/v1/inbox/pending", headers=H)).json())["items"]
    assert len(items) == 1 and items[0]["attachments"][0]["status"] == "ok"
    att = items[0]["attachments"][0]
    r = await client.get(f"/api/v1/inbox/attachments/{att['id']}", headers=H)
    assert r.status == 200 and await r.read() == b"data-big1"
    assert (await client.get("/api/v1/inbox/attachments/999", headers=H)).status == 404
    body = {"ids": [items[0]["id"], 12345]}
    r1 = await (await client.post("/api/v1/inbox/ack", json=body, headers=H)).json()
    r2 = await (await client.post("/api/v1/inbox/ack", json=body, headers=H)).json()
    assert r1 == r2 == {"acked": [items[0]["id"]], "unknown": [12345]}
    assert (await (await client.get("/api/v1/inbox/pending", headers=H)).json())["items"] == []


async def test_bad_ack_body(client):
    for body in ([1], {"ids": "1"}, {"ids": ["a"]}):
        assert (await client.post("/api/v1/inbox/ack", json=body, headers=H)).status == 400


async def test_daily_versions(client):
    await mark_dirty(client.db, date(2026, 10, 31))
    items = (await (await client.get("/api/v1/daily/dirty", headers=H)).json())["items"]
    assert items[0]["file_name"] == "31.10.2026.md" and "# Показатели" in items[0]["block_markdown"]
    # Пока забиралка писала, дату пометили снова: старая версия ack не снимает пометку
    await mark_dirty(client.db, date(2026, 10, 31))
    r = (await (await client.post("/api/v1/daily/ack", json={"items": [{"date": "2026-10-31", "version": 1}]},
                                  headers=H)).json())
    assert r == {"acked": []}
    r = (await (await client.post("/api/v1/daily/ack", json={"items": [{"date": "2026-10-31", "version": 2}]},
                                  headers=H)).json())
    assert r == {"acked": ["2026-10-31"]}
    assert (await (await client.get("/api/v1/daily/dirty", headers=H)).json())["items"] == []


async def test_daily_error_reported(client):
    r = await client.post("/api/v1/daily/error", json={"date": "2026-10-31", "reason": "двойные маркеры"}, headers=H)
    assert r.status == 200 and client.errors == [("2026-10-31", "двойные маркеры")]
    assert (await client.post("/api/v1/daily/error", json={"date": "../x", "reason": "r"}, headers=H)).status == 400


async def test_pending_cursor_after_id(client):
    for i in (1, 2, 3):
        await seed_message(client.db, text=f"m{i}")
    first = (await (await client.get("/api/v1/inbox/pending?limit=2", headers=H)).json())["items"]
    assert len(first) == 2
    rest = (await (await client.get(f"/api/v1/inbox/pending?limit=2&after_id={first[-1]['id']}",
                                    headers=H)).json())["items"]
    assert [x["id"] for x in rest] == [first[-1]["id"] + 1]
    assert (await client.get("/api/v1/inbox/pending?after_id=abc", headers=H)).status == 400


async def test_wait_returns_state_and_wakes_on_new_message(client, monkeypatch):
    """Долгий опрос: пустой since — ответ сразу; новое сообщение будит ожидание."""
    import asyncio
    import time

    from redhead.api import server as api_server
    monkeypatch.setattr(api_server, "WAIT_POLL_SECONDS", 0.05)

    state = (await (await client.get("/api/v1/inbox/wait", headers=H)).json())["state"]
    same = (await (await client.get(f"/api/v1/inbox/wait?since={state}&timeout=0", headers=H)).json())["state"]
    assert same == state  # ничего не изменилось

    async def later():
        await asyncio.sleep(0.3)
        await seed_message(client.db, text="новое")

    task = asyncio.create_task(later())
    started = time.monotonic()
    r = await client.get("/api/v1/inbox/wait", params={"since": state, "timeout": "10"}, headers=H)
    new_state = (await r.json())["state"]
    await task
    assert new_state != state
    assert time.monotonic() - started < 5  # проснулось по сообщению, а не по таймауту

    # Подтверждение тоже меняет отпечаток
    items = (await (await client.get("/api/v1/inbox/pending", headers=H)).json())["items"]
    await client.post("/api/v1/inbox/ack", json={"ids": [items[0]["id"]]}, headers=H)
    after_ack = (await (await client.get("/api/v1/inbox/wait", params={"since": new_state}, headers=H)).json())["state"]
    assert after_ack != new_state


async def test_wait_marks_dirty_dates_and_validates(client):
    state = (await (await client.get("/api/v1/inbox/wait", headers=H)).json())["state"]
    await mark_dirty(client.db, date(2026, 11, 1))
    changed = (await (await client.get("/api/v1/inbox/wait", params={"since": state}, headers=H)).json())["state"]
    assert changed != state
    assert (await client.get("/api/v1/inbox/wait?timeout=abc", headers=H)).status == 400
    assert (await client.get("/api/v1/inbox/wait")).status == 401


async def test_ack_triggers_delete_from_chat(db, tmp_path, aiohttp_client):
    """После подтверждения доставки сервер в фоне вызывает удаление из чата."""
    import asyncio

    calls = []

    async def on_delivered(ids):
        calls.append(ids)

    async def report(day, reason):
        pass

    media = tmp_path / "media"
    media.mkdir()
    c = await aiohttp_client(create_app(db, TOKEN, media, report, on_delivered=on_delivered))
    await seed_message(db, text="удалить после доставки")
    item = (await (await c.get("/api/v1/inbox/pending", headers=H)).json())["items"][0]
    await c.post("/api/v1/inbox/ack", json={"ids": [item["id"], 999]}, headers=H)
    for _ in range(50):
        if calls:
            break
        await asyncio.sleep(0.01)
    assert calls == [[item["id"]]]  # только доставленные, неизвестный 999 — нет
