import base64
import json
import threading
from http.client import HTTPConnection

import pytest

from ufanet_cam.client import NotLoggedIn, TokenStore, UfanetClient, UfanetError, jwt_exp
from ufanet_cam.server import make_server


def make_jwt(exp: int) -> str:
    header = base64.urlsafe_b64encode(b'{"alg":"none","typ":"JWT"}').rstrip(b"=").decode()
    payload = (
        base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).rstrip(b"=").decode()
    )
    return f"{header}.{payload}.sig"


class FakeOpener:
    def __init__(self):
        self.calls = []
        self.responses = []

    def add(self, status: int, body):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.responses.append((status, body))

    def __call__(self, method, url, headers, body, timeout):
        entry = {
            "method": method,
            "url": url,
            "headers": headers,
            "body": body,
            "timeout": timeout,
        }
        self.calls.append(entry)
        if not self.responses:
            raise AssertionError("no fake response queued")
        return self.responses.pop(0)


def make_client(tmp_path, now=1000):
    store = TokenStore(str(tmp_path / "tokens.json"))
    opener = FakeOpener()
    client = UfanetClient(store, opener=opener)
    client.clock = lambda: now
    return client, store, opener


def test_jwt_exp_parses_exp():
    token = make_jwt(123456)
    assert jwt_exp(token) == 123456


def test_jwt_exp_returns_none_on_garbage():
    assert jwt_exp("not-a-jwt") is None
    assert jwt_exp("") is None
    assert jwt_exp("a.b.c") is None
    assert jwt_exp("a.!!!.c") is None


def test_login_saves_tokens_and_password_not_stored(tmp_path):
    client, store, opener = make_client(tmp_path)
    opener.add(
        200,
        {
            "data": {
                "token": {"access": make_jwt(2000), "refresh": "refresh-1"},
            }
        },
    )

    client.login("12345", "super-secret")

    saved = store.load()
    assert saved["refresh"] == "refresh-1"
    assert "exp" in json.loads(
        base64.urlsafe_b64decode(saved["access"].split(".")[1] + "==")
    )
    raw = (tmp_path / "tokens.json").read_text(encoding="utf-8")
    assert "super-secret" not in raw
    assert "12345" not in raw
    req = opener.calls[0]
    assert req["url"] == "https://dom.ufanet.ru/api/v1/auth/auth_by_contract/"
    sent = json.loads(req["body"])
    assert sent["contract"] == "12345"
    assert sent["password"] == "super-secret"


def test_expired_access_triggers_refresh_and_saves_new_refresh(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(1100), "refresh": "refresh-old"})  # expires in 100s <= 300
    opener.add(200, {"access": make_jwt(5000), "refresh": "refresh-new"})
    opener.add(200, [])

    cams = client.cameras()

    assert cams == []
    assert store.load()["refresh"] == "refresh-new"
    assert store.load()["access"] == make_jwt(5000)
    assert opener.calls[0]["url"] == "https://dom.ufanet.ru/api/v1/auth/refresh/"
    assert json.loads(opener.calls[0]["body"]) == {"token": "refresh-old"}
    assert opener.calls[1]["url"] == "https://dom.ufanet.ru/api/v1/cctv"
    assert opener.calls[1]["headers"]["Authorization"] == f"JWT {make_jwt(5000)}"


def test_refresh_failure_raises_not_logged_in(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(1100), "refresh": "refresh-old"})
    opener.add(401, {"error": "nope"})

    with pytest.raises(NotLoggedIn):
        client.cameras()


def test_cameras_builds_urls_and_caches(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(5000), "refresh": "refresh-ok"})
    cam_payload = [
        {
            "number": 42,
            "title": "Подъезд",
            "address": "ул. Ленина 1",
            "token_l": make_jwt(5000),
            "servers": {"domain": "cam.ufanet.ru", "screenshot_domain": "shot.ufanet.ru"},
        }
    ]
    opener.add(200, cam_payload)

    cams1 = client.cameras()
    cams2 = client.cameras()

    assert len(opener.calls) == 1  # cached
    assert cams1 == cams2
    cam = cams1[0]
    assert cam["id"] == "42"
    assert cam["title"] == "Подъезд"
    assert cam["address"] == "ул. Ленина 1"
    assert cam["rtsp"] == f"rtsp://cam.ufanet.ru/42?token={make_jwt(5000)}&tracks=v1a1"
    assert cam["hls"] == f"https://cam.ufanet.ru/42/index.m3u8?token={make_jwt(5000)}"
    assert (
        cam["mse"]
        == f"wss://cam.ufanet.ru/42/mse_ld?tracks=a1v1&realtime=true&token={make_jwt(5000)}"
    )
    assert (
        cam["snapshot"]
        == f"https://shot.ufanet.ru/api/v0/screenshots/42~600.jpg?token={make_jwt(5000)}"
    )
    assert cam["expires_at"] == 5000


def test_cameras_refetch_when_token_l_near_expiry(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(5000), "refresh": "refresh-ok"})
    cam_payload = [
        {
            "number": 42,
            "title": "Подъезд",
            "address": "ул. Ленина 1",
            "token_l": make_jwt(1200),  # near expiry
            "servers": {"domain": "cam.ufanet.ru", "screenshot_domain": "shot.ufanet.ru"},
        }
    ]
    opener.add(200, cam_payload)
    opener.add(200, cam_payload)

    client.cameras()
    client.cameras()

    assert len(opener.calls) == 2


def test_401_on_cctv_refreshes_and_retries(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(5000), "refresh": "refresh-old"})
    opener.add(401, {"error": "unauthorized"})
    opener.add(200, {"access": make_jwt(9000), "refresh": "refresh-new"})
    opener.add(200, [])

    cams = client.cameras()

    assert cams == []
    assert len(opener.calls) == 3
    assert opener.calls[0]["url"] == "https://dom.ufanet.ru/api/v1/cctv"
    assert opener.calls[1]["url"] == "https://dom.ufanet.ru/api/v1/auth/refresh/"
    assert opener.calls[2]["url"] == "https://dom.ufanet.ru/api/v1/cctv"
    assert opener.calls[2]["headers"]["Authorization"] == f"JWT {make_jwt(9000)}"
    assert store.load()["refresh"] == "refresh-new"


def test_parallel_access_refreshes_once(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(1100), "refresh": "refresh-old"})  # expired/near-expiry

    def delayed_opener(method, url, headers, body, timeout):
        entry = {
            "method": method,
            "url": url,
            "headers": headers,
            "body": body,
            "timeout": timeout,
        }
        opener.calls.append(entry)
        if "auth/refresh" in url:
            import time as _time

            _time.sleep(0.1)
            return 200, json.dumps({"access": make_jwt(5000), "refresh": "refresh-new"}).encode("utf-8")
        raise AssertionError("unexpected request")

    client.opener = delayed_opener

    results = []
    errors = []

    def worker():
        try:
            results.append(client._access())
        except Exception as e:
            errors.append(e)

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    assert len(results) == 2
    assert all(r == make_jwt(5000) for r in results)
    refresh_calls = [c for c in opener.calls if "auth/refresh" in c["url"]]
    assert len(refresh_calls) == 1
    assert store.load()["refresh"] == "refresh-new"


def test_camera_cache_non_jwt_token_uses_time_ttl(tmp_path):
    now = {"v": 1000}
    client, store, opener = make_client(tmp_path, now=1000)
    client.clock = lambda: now["v"]
    store.save({"access": make_jwt(5000), "refresh": "refresh-ok"})
    cam_payload = [
        {
            "number": 42,
            "title": "Подъезд",
            "address": "ул. Ленина 1",
            "token_l": "plain-token",
            "servers": {"domain": "cam.ufanet.ru", "screenshot_domain": "shot.ufanet.ru"},
        }
    ]
    opener.add(200, cam_payload)
    opener.add(200, cam_payload)

    cams1 = client.cameras()
    cams2 = client.cameras()
    assert len(opener.calls) == 1
    assert cams1[0]["expires_at"] is None

    now["v"] += 61
    cams3 = client.cameras()
    assert len(opener.calls) == 2
    assert cams3[0]["expires_at"] is None


def test_phone_auth_flow_saves_tokens(tmp_path):
    from ufanet_cam.client import TokenStore, UfanetClient
    import json as _json
    calls = []
    responses = [
        (200, {"data": {"request_id": "r1", "phone_to_call": "+73470000000"}}),
        (200, {"data": {"contracts": [{"id": 5, "title": "Д", "addresses": [{"string_view": "ул. 1"}]}]}}),
        (200, {"data": {"access": "a", "refresh": "b"}}),
    ]
    def opener(method, url, headers, body, timeout):
        calls.append((url, _json.loads(body)))
        st, b = responses.pop(0)
        return st, _json.dumps(b).encode()
    store = TokenStore(str(tmp_path / "t.json"))
    c = UfanetClient(store, opener=opener)
    assert c.phone_init("+79170000000")["request_id"] == "r1"
    assert c.phone_contracts("r1") == [{"id": 5, "title": "Д", "address": "ул. 1"}]
    c.phone_apply("r1", 5)
    assert store.load() == {"access": "a", "refresh": "b"}
    assert calls[0][0].endswith("api/v4/phone_auth/call/init/")
    assert calls[0][1]["application_id"] == "ru.ufanet.smarthome" and calls[0][1]["country_id"] == 1
    assert calls[2][1] == {"request_id": "r1", "contract_id": 5}


def test_empty_camera_list_is_not_cached(tmp_path):
    client, store, opener = make_client(tmp_path, now=1000)
    store.save({"access": make_jwt(5000), "refresh": "refresh-ok"})
    opener.add(200, [])
    opener.add(200, [
        {
            "number": 42,
            "title": "Подъезд",
            "address": "ул. Ленина 1",
            "token_l": make_jwt(9000),
            "servers": {"domain": "cam.ufanet.ru", "screenshot_domain": "shot.ufanet.ru"},
        }
    ])

    assert client.cameras() == []
    assert len(client.cameras()) == 1
    assert len(opener.calls) == 2


def test_open_door_refuses_when_several(tmp_path):
    client = UfanetClient(TokenStore(str(tmp_path / "t.json")))
    calls = []

    def fake(method, path, **kw):
        calls.append(path)
        return 200, [{"id": 1}, {"id": 2}]

    client._request_with_auth_retry = fake
    with pytest.raises(UfanetError):
        client.open_door()
    assert calls == ["api/v0/skud/shared/"]


def test_open_door_opens_single(tmp_path):
    client = UfanetClient(TokenStore(str(tmp_path / "t.json")))
    calls = []

    def fake(method, path, **kw):
        calls.append(path)
        return 200, ([{"id": 7}] if path.endswith("shared/") else {"result": True})

    client._request_with_auth_retry = fake
    client.open_door()
    assert calls[-1] == "api/v0/skud/shared/7/open/"
