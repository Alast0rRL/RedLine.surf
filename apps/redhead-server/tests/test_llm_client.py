"""Клиент модели: JSON по схеме, повторы при мусоре, отказ от response_format, недоступность (SPEC 5.3)."""
import json

import pytest
from aiohttp import web

from redhead.food.estimate import LLMEstimate
from redhead.llm.client import LLMClient, LLMUnavailable, extract_json


class FakeLLMServer:
    def __init__(self, replies):
        self.replies = list(replies)  # (status, content) по очереди
        self.bodies = []

    async def handler(self, request):
        self.bodies.append(await request.json())
        status, content = self.replies.pop(0)
        if status != 200:
            return web.json_response({"error": "x"}, status=status)
        return web.json_response({"choices": [{"message": {"content": content}}]})


@pytest.fixture
async def server(aiohttp_server):
    async def make(replies):
        fake = FakeLLMServer(replies)
        app = web.Application()
        app.router.add_post("/v1/chat/completions", fake.handler)
        srv = await aiohttp_server(app)
        client = LLMClient(str(srv.make_url("/v1")), "test-model", api_key="k", reasoning_effort="none")
        return fake, client
    return make


GOOD = json.dumps({"kcal": 120, "p": 4, "f": 2, "c": 21})


async def test_good_answer_with_schema(server):
    fake, client = await server([(200, GOOD)])
    est = await client.ask_json("sys", "киноа", LLMEstimate)
    await client.close()
    assert est.kcal == 120
    body = fake.bodies[0]
    assert body["response_format"]["type"] == "json_schema" and body["reasoning_effort"] == "none"
    assert body["model"] == "test-model" and body["temperature"] == 0


async def test_retries_on_garbage_then_gives_up(server):
    fake, client = await server([(200, "не знаю"), (200, '{"kcal": 5000, "p": 1, "f": 1, "c": 1}'), (200, "{")])
    assert await client.ask_json("sys", "x", LLMEstimate) is None
    await client.close()
    assert len(fake.bodies) == 3  # 1 + 2 повтора (SPEC 5.3)


async def test_fenced_and_thinking_answer(server):
    fake, client = await server([(200, "<think>хм</think>\nВот:\n```json\n" + GOOD + "\n```")])
    assert (await client.ask_json("sys", "x", LLMEstimate)).c == 21
    await client.close()


async def test_400_drops_response_format(server):
    fake, client = await server([(400, ""), (200, GOOD)])
    assert (await client.ask_json("sys", "x", LLMEstimate)).kcal == 120
    await client.close()
    assert "response_format" in fake.bodies[0] and "response_format" not in fake.bodies[1]


async def test_server_error_is_unavailable(server):
    _, client = await server([(503, "")])
    with pytest.raises(LLMUnavailable):
        await client.ask_json("sys", "x", LLMEstimate)
    await client.close()


async def test_connection_refused_is_unavailable():
    client = LLMClient("http://127.0.0.1:9/v1", "m", timeout_sec=2)
    with pytest.raises(LLMUnavailable):
        await client.ask_json("sys", "x", LLMEstimate)
    await client.close()


async def test_not_configured():
    with pytest.raises(LLMUnavailable):
        await LLMClient("", "").ask_json("s", "u", LLMEstimate)


def test_extract_json():
    assert extract_json('Ответ: {"a": 1} спасибо') == {"a": 1}
    with pytest.raises(ValueError):
        extract_json("без json")


def test_estimate_rejects_impossible_macros():
    with pytest.raises(ValueError):
        LLMEstimate(kcal=100, p=60, f=30, c=30)


async def test_redirect_not_followed(aiohttp_server):
    async def redirect(request):
        raise web.HTTPFound("http://evil.example/steal")
    app = web.Application()
    app.router.add_post("/v1/chat/completions", redirect)
    srv = await aiohttp_server(app)
    client = LLMClient(str(srv.make_url("/v1")), "m", api_key="secret")
    with pytest.raises(LLMUnavailable):
        await client.ask_json("s", "u", LLMEstimate)
    await client.close()


async def test_huge_answer_rejected(server):
    fake, client = await server([(200, "x" * (2 * 1024 * 1024))] * 3)
    assert await client.ask_json("s", "u", LLMEstimate) is None
    await client.close()


async def test_400_remembered_and_example_instead_of_schema(server):
    """FreeToken не умеет response_format (400) — второй запрос сразу без него; в подсказке —
    пример ответа, а не JSON-схема (на схему Qwen3 отвечал самой схемой, проверка 01.11.2026)."""
    fake, client = await server([(400, ""), (200, GOOD), (200, GOOD)])
    await client.ask_json("sys", "x", LLMEstimate)
    await client.ask_json("sys", "y", LLMEstimate)
    await client.close()
    assert [("response_format" in b) for b in fake.bodies] == [True, False, False]
    system = fake.bodies[1]["messages"][0]["content"]
    assert LLMEstimate.JSON_EXAMPLE in system and '"properties"' not in system


async def test_image_sent_as_base64_data_url(server):
    # Фото еды (этап 4): картинка — частью сообщения, base64 (Ollama ссылки на картинки не принимает)
    fake, client = await server([(200, GOOD)])
    await client.ask_json("sys", "что на фото?", LLMEstimate, image=b"\xff\xd8JPEG")
    await client.close()
    content = fake.bodies[0]["messages"][1]["content"]
    assert content[0] == {"type": "text", "text": "что на фото?"}
    assert content[1] == {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,/9hKUEVH"}}
