"""Google Tasks: обновление OAuth-токена, списки/задачи, просрочка, отказы без сети (заглушки)."""
import json
import logging
from datetime import date, datetime, timezone

from aiohttp import web

from redhead.gtasks import GoogleTasksClient, parse_task_lists, parse_tasks

TZ = "Etc/GMT-3"  # UTC+3: 18.11.2026 12:00 UTC = 15:00 местного
NOW = lambda: datetime(2026, 11, 18, 12, tzinfo=timezone.utc)


def tasks_payload():
    return {"items": [
        {"id": "1", "title": "Купить хлеб", "status": "needsAction", "due": "2026-11-18T00:00:00Z"},
        {"id": "2", "title": "Сдать отчёт", "status": "needsAction", "due": "2026-11-16T00:00:00Z"},
        {"id": "3", "title": "Через неделю", "status": "needsAction", "due": "2026-11-25T00:00:00Z"},
        {"id": "4", "title": "Без срока", "status": "needsAction"},
        {"id": "5", "title": "Готово", "status": "completed", "due": "2026-11-18T00:00:00Z"},
        {"id": "6", "title": "Скрытая", "status": "needsAction", "due": "2026-11-18T00:00:00Z",
         "hidden": True},
    ]}


def test_parse_lists_and_tasks():
    assert parse_task_lists({"items": [{"id": "a"}, {"id": "b"}]}) == ["a", "b"]
    assert parse_task_lists({}) == []
    tasks = parse_tasks(tasks_payload(), date(2026, 11, 18))
    assert [t.title for t in tasks] == ["Сдать отчёт", "Купить хлеб"]
    assert tasks[0].overdue and tasks[0].due == date(2026, 11, 16)
    assert not tasks[1].overdue
    assert parse_tasks({"items": [{"title": "мусор", "status": "needsAction",
                                   "due": "не дата"}]}, date(2026, 11, 18)) == []


class FakeGoogle:
    """Поддельные три endpoint'а Google: токен, списки, задачи."""

    def __init__(self, token_status=200, tasks_status=200):
        self.token_status, self.tasks_status = token_status, tasks_status
        self.token_calls, self.task_calls = [], []

    async def token(self, request):
        self.token_calls.append(await request.post())
        if self.token_status != 200:
            return web.json_response({"error": "invalid_grant"}, status=400)
        return web.json_response({"access_token": "access-1", "expires_in": 3600})

    async def lists(self, request):
        return web.json_response({"items": [{"id": "list-1", "title": "Мои задачи"}]})

    async def tasks(self, request):
        self.task_calls.append(dict(request.query))
        if self.tasks_status != 200:
            return web.json_response({"error": "boom"}, status=500)
        return web.json_response(tasks_payload())


async def make_client(aiohttp_server, tmp_path, monkeypatch, **kwargs):
    fake = FakeGoogle(**kwargs)
    app = web.Application()
    app.router.add_post("/token", fake.token)
    app.router.add_get("/tasks/v1/users/@me/lists", fake.lists)
    app.router.add_get("/tasks/v1/lists/{list_id}/tasks", fake.tasks)
    srv = await aiohttp_server(app)
    base = str(srv.make_url("")).rstrip("/")
    monkeypatch.setattr("redhead.gtasks.LISTS_URL", f"{base}/tasks/v1/users/@me/lists")
    monkeypatch.setattr("redhead.gtasks.TASKS_URL", f"{base}/tasks/v1/lists/{{list_id}}/tasks")
    token_path = tmp_path / "tasks_token.json"
    token_path.write_text(json.dumps({
        "client_id": "cid", "client_secret": "sec", "refresh_token": "ref",
        "token_uri": str(srv.make_url("/token")),
    }), encoding="utf-8")
    return fake, GoogleTasksClient(token_path, clock=NOW), srv


async def test_token_refresh_and_today_tasks(aiohttp_server, tmp_path, monkeypatch):
    fake, client, _ = await make_client(aiohttp_server, tmp_path, monkeypatch)
    tasks = await client.today(TZ)
    assert [t.title for t in tasks] == ["Сдать отчёт", "Купить хлеб"]
    assert fake.token_calls[0]["grant_type"] == "refresh_token"
    assert fake.token_calls[0]["refresh_token"] == "ref"
    params = fake.task_calls[0]
    assert params["showCompleted"] == "false" and params["showHidden"] == "false"
    # dueMax — полночь UTC следующего дня: с «концом сегодняшнего дня» Google не отдаёт задачи на сегодня
    assert params["dueMax"] == "2026-11-19T00:00:00Z"
    assert params["maxResults"] == "100"
    # Второй вызов использует закэшированный access token
    await client.today(TZ)
    assert len(fake.token_calls) == 1


async def test_no_token_and_broken_token(tmp_path):
    assert await GoogleTasksClient(None, clock=NOW).today(TZ) is None
    missing = tmp_path / "none.json"
    assert await GoogleTasksClient(missing, clock=NOW).today(TZ) is None
    broken = tmp_path / "broken.json"
    broken.write_text('{"client_id": "cid"}', encoding="utf-8")
    assert await GoogleTasksClient(broken, clock=NOW).today(TZ) is None


async def test_api_error_is_none(aiohttp_server, tmp_path, monkeypatch, caplog):
    with caplog.at_level(logging.WARNING, logger="redhead.gtasks"):
        _, client, _ = await make_client(aiohttp_server, tmp_path, monkeypatch, token_status=400)
        assert await client.today(TZ) is None
    assert ("invalid_grant" in caplog.text and "Testing" in caplog.text
            and "7 дней" in caplog.text and "Production" in caplog.text
            and "google_tasks_auth.py" in caplog.text)
    _, client, _ = await make_client(aiohttp_server, tmp_path, monkeypatch, tasks_status=500)
    assert await client.today(TZ) is None
