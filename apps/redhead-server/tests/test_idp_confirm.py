"""Подтверждение входа в Redline ID кнопками в RedHead."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import pytest
from aiohttp import web

from redhead.api.server import create_app
from redhead.redline.dialog import RedlineDialog
from redhead.redline.feed import RedlineFeed
from redhead.redline.service import RedlineService
from redhead.settings_repo import Settings

TOKEN = "x" * 32
DELIVERY_H = {"Authorization": f"Bearer {TOKEN}"}
HOOK = "hook-secret-token"
HOOK_H = {"Authorization": f"Bearer {HOOK}"}
MATRIX_H = {"Authorization": "Bearer matrix-secret-token"}
LOGIN_ID = "abcdefghijklmnopqrstuv"  # 22 символа, как base64url 16 байт у Redline ID
BODY = {"id": LOGIN_ID, "user": "maksim", "ip": "127.0.0.1",
        "ua": "Mozilla/5.0 (X11; Linux x86_64)", "choices": [42, 17, 88]}


class Clock:
    def __call__(self) -> datetime:
        return datetime(2026, 11, 1, tzinfo=timezone.utc)


class FakePusher:
    def __init__(self) -> None:
        self.sent: list[tuple[int, str, str | None]] = []

    async def send(self, item_id: int, text: str, section: str | None = None) -> int:
        self.sent.append((item_id, text, section))
        return 1


class FakeAuth:
    owner_mxid = "@maksim:redline.surf"

    async def check(self, token: str) -> bool:
        return token == "matrix-secret-token"


@pytest.fixture
async def idp_client(db, tmp_path, aiohttp_client):
    feed = RedlineFeed(db, asyncio.Lock(), clock=Clock())
    dialog = RedlineDialog(None, chat_id=1, idp_url="http://127.0.0.1:1", idp_hook_token=HOOK)
    pusher = FakePusher()
    redline = RedlineService(feed, FakeAuth(), pusher, dialog, Settings(db, "UTC"))  # type: ignore[arg-type]
    app = create_app(db, TOKEN, tmp_path, None, db_lock=asyncio.Lock(), redline=redline,
                     idp_hook_token=HOOK)
    client = await aiohttp_client(app)
    client.feed, client.dialog, client.pusher = feed, dialog, pusher
    return client


@pytest.fixture
async def idp_server(aiohttp_server):
    """Заглушка Redline ID: /auth/api/idp/decide с ответами по числу в кнопке."""
    seen: list[tuple[dict, str | None]] = []

    async def decide(request: web.Request) -> web.Response:
        body = await request.json()
        seen.append((body, request.headers.get("Authorization")))
        answer = body.get("answer")
        if answer == "77":
            return web.json_response({"error": "Not found"}, status=404)
        if answer == "17":
            return web.json_response({"error": "boom"}, status=500)
        status = "denied" if answer == "no" else "approved"
        return web.json_response({"ok": True, "status": status})

    app = web.Application()
    app.router.add_post("/auth/api/idp/decide", decide)
    server = await aiohttp_server(app)
    return str(server.make_url("")).rstrip("/"), seen


async def test_confirm_requires_hook_token(idp_client):
    for headers in ({}, {"Authorization": "Bearer wrong"}, DELIVERY_H):
        r = await idp_client.post("/api/v1/idp/confirm", json=BODY, headers=headers)
        assert r.status == 401 and (await r.json()) == {"error": "unauthorized"}
        assert await idp_client.feed.list() == []


async def test_confirm_off_without_hook_token(db, tmp_path, aiohttp_client):
    app = create_app(db, TOKEN, tmp_path, None)
    client = await aiohttp_client(app)
    assert (await client.post("/api/v1/idp/confirm", json=BODY, headers=HOOK_H)).status == 404


@pytest.mark.parametrize("bad", [
    {},
    {**BODY, "id": "short"},
    {**BODY, "id": "bad id with spaces"},
    {**BODY, "choices": [42, 17]},
    {**BODY, "choices": [42, 17, 100]},
    {**BODY, "choices": [42, 17, "88"]},
    {**BODY, "user": 123},
    {**BODY, "ua": None},
])
async def test_confirm_bad_body(idp_client, bad):
    r = await idp_client.post("/api/v1/idp/confirm", json=bad, headers=HOOK_H)
    assert r.status == 400
    assert await idp_client.feed.list() == []


async def test_confirm_creates_message_with_four_actions(idp_client):
    r = await idp_client.post("/api/v1/idp/confirm", json=BODY, headers=HOOK_H)
    assert r.status == 200 and await r.json() == {"ok": True}

    items = await idp_client.feed.list()
    assert len(items) == 1
    item = items[0]
    assert item["kind"] == "login" and item["direction"] == "out"
    assert "🔐 Вход в Redline ID" in item["text"] and "Mozilla/5.0 (X11; Linux x86_64)" in item["text"]
    assert item["actions"] == [
        {"label": "42", "action": f"id:{LOGIN_ID}:42"},
        {"label": "17", "action": f"id:{LOGIN_ID}:17"},
        {"label": "88", "action": f"id:{LOGIN_ID}:88"},
        {"label": "Это не я", "action": f"id:{LOGIN_ID}:no"},
    ]
    assert len(idp_client.pusher.sent) == 1
    assert idp_client.pusher.sent[0][0] == item["id"] and idp_client.pusher.sent[0][2] == "login"


@pytest.mark.parametrize("answer,expected", [
    ("42", "✅ Вход подтверждён"),
    ("no", "⛔ Вход отклонён"),
    ("77", "Запрос входа устарел"),
    ("17", "Не удалось связаться с Redline ID"),
])
async def test_idp_action_posts_to_auth_and_replies(idp_client, idp_server, answer, expected):
    base, seen = idp_server
    idp_client.dialog.idp_url = base
    r = await idp_client.post("/api/v1/redline/action",
                              json={"item_id": 0, "action": f"id:{LOGIN_ID}:{answer}"},
                              headers=MATRIX_H)
    assert r.status == 200
    data = await r.json()
    assert len(data["items"]) == 1 and data["items"][0]["text"] == expected
    assert seen == [({"id": LOGIN_ID, "answer": answer}, f"Bearer {HOOK}")]


async def test_idp_action_network_error(idp_client):
    idp_client.dialog.idp_url = "http://127.0.0.1:1"
    reply = await idp_client.dialog.handle_action(f"id:{LOGIN_ID}:42")
    assert reply is not None and reply.text == "Не удалось связаться с Redline ID"


async def test_idp_action_rejects_malformed(idp_client):
    assert await idp_client.dialog.handle_action("id:short:42") is None
    assert await idp_client.dialog.handle_action(f"id:{LOGIN_ID}:abc") is None
    assert await idp_client.dialog.handle_action(f"id:{LOGIN_ID}:42:extra") is None
