"""Клиент OpenCode: сессия с «спрашивать на всё», отказ на запросы разрешений, ошибки, повторы."""
import asyncio
import base64
import json

import pytest
from aiohttp import web

from redhead.config import Config
from redhead.food.estimate import LLMEstimate
from redhead.llm.client import LLMUnavailable
from redhead.llm.opencode import ASK_ALL, OpenCodeClient

GOOD = json.dumps({"kcal": 120, "p": 4, "f": 2, "c": 21})


class FakeOpenCode:
    """Поддельный `opencode serve`: те же пути и формы ответов, что в OpenAPI 1.18.29."""

    def __init__(self, replies, ask_permission=False, foreign_permission=False, delay=0.0, status=200):
        self.replies = list(replies)  # по очереди: текст ответа или dict с info.error
        self.ask_permission = ask_permission        # модель «просит» прочитать файл
        self.foreign_permission = foreign_permission  # ждущий запрос чужой сессии
        self.delay = delay
        self.status = status
        self.sessions, self.messages, self.replied, self.deleted, self.aborted = [], [], [], [], []
        self.pending: list[dict] = []
        self.auth = []
        self.state: dict = {}

    async def create_session(self, request):
        self.auth.append(request.headers.get("Authorization"))
        if self.status != 200:
            return web.json_response({}, status=self.status)
        body = await request.json()
        sid = f"ses_{len(self.sessions)}"
        self.sessions.append(body)
        if self.foreign_permission:
            self.pending.append({"id": "per_foreign", "sessionID": "ses_other", "permission": "bash",
                                 "patterns": ["*"], "metadata": {}, "always": []})
        return web.json_response({"id": sid})

    async def message(self, request):
        sid = request.match_info["sid"]
        self.messages.append(await request.json())
        if self.ask_permission:
            self.pending.append({"id": f"per_{sid}", "sessionID": sid, "permission": "read",
                                 "patterns": ["probe.txt"], "metadata": {}, "always": []})
            for _ in range(100):  # ждём отказа, как настоящий OpenCode
                if any(r[0] == f"per_{sid}" for r in self.replied):
                    break
                await asyncio.sleep(0.02)
        if self.delay:
            await asyncio.sleep(self.delay)
        reply = self.replies.pop(0)
        if isinstance(reply, dict):
            return web.json_response({"info": {"error": reply}, "parts": []})
        return web.json_response({"info": {"id": "msg_1"},
                                  "parts": [{"type": "step-start"}, {"type": "text", "text": reply}]})

    async def session_status(self, request):
        return web.json_response(self.state)

    async def list_permissions(self, request):
        return web.json_response(self.pending)

    async def reply_permission(self, request):
        pid = request.match_info["pid"]
        body = await request.json()
        self.replied.append((pid, body["reply"]))
        self.pending = [p for p in self.pending if p["id"] != pid]
        return web.json_response(True)

    async def abort(self, request):
        self.aborted.append(request.match_info["sid"])
        return web.json_response(True)

    async def delete(self, request):
        self.deleted.append(request.match_info["sid"])
        return web.json_response(True)


@pytest.fixture
async def opencode(aiohttp_server):
    async def make(replies, timeout=10, **kw):
        fake = FakeOpenCode(replies, **kw)
        app = web.Application()
        app.router.add_post("/session", fake.create_session)
        app.router.add_post("/session/{sid}/message", fake.message)
        app.router.add_post("/session/{sid}/abort", fake.abort)
        app.router.add_delete("/session/{sid}", fake.delete)
        app.router.add_get("/session/status", fake.session_status)
        app.router.add_get("/permission", fake.list_permissions)
        app.router.add_post("/permission/{pid}/reply", fake.reply_permission)
        srv = await aiohttp_server(app)
        client = OpenCodeClient(str(srv.make_url("")), "opencode/big-pickle", password="pw", timeout_sec=timeout)
        return fake, client
    return make


async def test_good_answer(opencode):
    fake, client = await opencode([GOOD])
    est = await client.ask_json("sys", "киноа", LLMEstimate)
    await client.close()
    assert est.kcal == 120
    # Сессия — с правилом «спрашивать на всё», вход — по паролю (Basic)
    assert fake.sessions[0]["permission"] == ASK_ALL
    assert fake.auth[0] == "Basic " + base64.b64encode(b"opencode:pw").decode()
    msg = fake.messages[0]
    assert msg["model"] == {"providerID": "opencode", "modelID": "big-pickle"}
    assert msg["system"].startswith("sys") and LLMEstimate.JSON_EXAMPLE in msg["system"]
    assert msg["parts"] == [{"type": "text", "text": "киноа"}]
    assert fake.deleted == ["ses_0"]  # сессия не копится на сервере


async def test_permission_request_rejected(opencode):
    """Модель пытается прочитать файл — Мари отказывает, ответ всё равно приходит."""
    fake, client = await opencode([GOOD], ask_permission=True)
    assert (await client.ask_json("sys", "x", LLMEstimate)).kcal == 120
    await client.close()
    assert fake.replied == [("per_ses_0", "reject")]


async def test_foreign_session_permission_untouched(opencode):
    """Запросы чужих сессий (владелец работает в OpenCode сам) Мари не трогает."""
    fake, client = await opencode([GOOD], foreign_permission=True, ask_permission=True)
    await client.ask_json("sys", "x", LLMEstimate)
    await client.close()
    assert ("per_foreign", "reject") not in fake.replied


async def test_model_error_is_unavailable(opencode):
    # Так OpenCode отвечает, когда бесплатный тариф не пропустил запрос (проверено 09.11.2026)
    fake, client = await opencode([{"name": "APIError", "data": {
        "message": "Free usage limit reached.", "isRetryable": False}}])
    with pytest.raises(LLMUnavailable, match="Free usage limit"):
        await client.ask_json("sys", "x", LLMEstimate)
    await client.close()
    assert fake.deleted == ["ses_0"]


async def test_retries_on_garbage_then_gives_up(opencode):
    fake, client = await opencode(["не знаю", '{"kcal": 5000, "p": 1, "f": 1, "c": 1}', "{"])
    assert await client.ask_json("sys", "x", LLMEstimate) is None
    await client.close()
    assert len(fake.sessions) == 3  # 1 + 2 повтора (SPEC 5.3), каждый — в новой сессии


async def test_wrong_password_is_unavailable(opencode):
    _, client = await opencode([GOOD], status=401)
    with pytest.raises(LLMUnavailable, match="OPENCODE_PASSWORD"):
        await client.ask_json("sys", "x", LLMEstimate)
    await client.close()


async def test_timeout_aborts_session(opencode):
    fake, client = await opencode([GOOD], timeout=0.3, delay=2)
    with pytest.raises(LLMUnavailable):
        await client.ask_json("sys", "x", LLMEstimate)
    await client.close()
    assert fake.aborted == ["ses_0"] and fake.deleted == ["ses_0"]


async def test_external_cancel_aborts_and_deletes(opencode):
    """wait_for из приветствия отменил запрос: сессию всё равно надо прервать и удалить."""
    fake, client = await opencode(["привет"], delay=2)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(client.ask_text("sys", "текст"), timeout=0.2)
    for _ in range(50):  # уборка идёт под shield: ждём её, не продлевая таймаут запроса
        if fake.aborted and fake.deleted:
            break
        await asyncio.sleep(0.02)
    assert fake.aborted == ["ses_0"] and fake.deleted == ["ses_0"]
    await client.close()


async def test_connection_refused_is_unavailable():
    client = OpenCodeClient("http://127.0.0.1:9", "opencode/big-pickle", timeout_sec=2)
    with pytest.raises(LLMUnavailable):
        await client.ask_json("sys", "x", LLMEstimate)
    await client.close()


async def test_image_sent_as_file_part(opencode):
    fake, client = await opencode([GOOD])
    await client.ask_json("sys", "что на фото?", LLMEstimate, image=b"\xff\xd8JPEG")
    await client.close()
    assert fake.messages[0]["parts"][1] == {"type": "file", "mime": "image/jpeg",
                                            "url": "data:image/jpeg;base64,/9hKUEVH"}


def test_not_configured():
    assert not OpenCodeClient("", "opencode/big-pickle").configured
    assert not OpenCodeClient("http://127.0.0.1:4096", "big-pickle").configured  # без поставщика


def test_config_warnings():
    ok = Config(_env_file=None, opencode_url="http://127.0.0.1:4096", opencode_password="p")
    assert ok.warnings() == []
    bad = Config(_env_file=None, opencode_url="http://8.8.8.8:4096", opencode_model="big-pickle")
    w = " ".join(bad.warnings())
    assert "OPENCODE_URL" in w and "OPENCODE_MODEL" in w and "OPENCODE_PASSWORD" in w
    # С OpenCode адрес LLM_BASE_URL может быть только для фото — без предупреждения
    vision_only = Config(_env_file=None, opencode_url="http://127.0.0.1:4096", opencode_password="p",
                         llm_base_url="https://x/v1", llm_vision_model="v")
    assert vision_only.warnings() == []


async def test_free_limit_fails_fast_and_is_remembered(opencode, monkeypatch):
    """Лимит исчерпан: OpenCode молча повторяет запрос часами, а мы сразу сдаёмся и какое-то время не спрашиваем."""
    monkeypatch.setattr("redhead.llm.opencode.LIMIT_POLL_SEC", 0.05)
    fake, client = await opencode(["поздно"], delay=3)
    fake.state = {"ses_0": {"type": "retry", "attempt": 1, "message": "Free usage exceeded, subscribe to Go",
                            "action": {"reason": "free_tier_limit"}, "next": 99999999999999}}
    start = asyncio.get_running_loop().time()
    with pytest.raises(LLMUnavailable, match="лимит"):
        await client._ask_once("s", [{"type": "text", "text": "x"}])
    assert asyncio.get_running_loop().time() - start < 2 and fake.deleted == ["ses_0"]
    with pytest.raises(LLMUnavailable, match="лимит"):
        await client._ask_once("s", [{"type": "text", "text": "x"}])
    assert len(fake.sessions) == 1  # второй раз к службе не ходили
    client._limited_until, fake.state, fake.delay = 0, {}, 0
    assert await client._ask_once("s", [{"type": "text", "text": "x"}]) == "поздно"
    await client.close()
