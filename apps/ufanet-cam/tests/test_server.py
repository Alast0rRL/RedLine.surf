import json
import threading
from http.client import HTTPConnection

import pytest

from ufanet_cam.client import NotLoggedIn, TokenStore, UfanetClient
from ufanet_cam.server import make_server


class FakeOpener:
    def __init__(self):
        self.calls = []
        self.responses = []

    def add(self, status: int, body):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        elif body is None:
            body = b""
        self.responses.append((status, body))

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append({"method": method, "url": url, "headers": headers, "body": body})
        if not self.responses:
            raise AssertionError("no fake response queued")
        return self.responses.pop(0)


def make_jwt(exp: int) -> str:
    import base64

    header = base64.urlsafe_b64encode(b'{"alg":"none","typ":"JWT"}').rstrip(b"=").decode()
    payload = (
        base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).rstrip(b"=").decode()
    )
    return f"{header}.{payload}.sig"


class FakeClient:
    def __init__(self):
        self.logged_in = True
        self.login_calls = []
        self.login_error = None
        self.phone_calls = []
        self.applied = []
        self._cams = [
            {
                "id": "42",
                "title": "Подъезд",
                "address": "ул. Ленина 1",
                "rtsp": "rtsp://cam/42?token=t",
                "hls": "https://cam/42/index.m3u8?token=t",
                "mse": "wss://cam/42/mse_ld?token=t",
                "snapshot": "https://shot/42.jpg?token=t",
                "expires_at": 5000,
            }
        ]

    def _access(self):
        if not self.logged_in:
            raise NotLoggedIn("run: python -m ufanet_cam login")
        return "token"

    def cameras(self):
        if not self.logged_in:
            raise NotLoggedIn("run: python -m ufanet_cam login")
        return list(self._cams)

    def login(self, contract, password):
        self.login_calls.append((contract, password))
        if self.login_error is not None:
            raise self.login_error

    def phone_init(self, phone):
        self.phone_calls.append(phone)
        return {"request_id": "req-1", "phone_to_call": "+73470000000"}

    def phone_contracts(self, request_id):
        return [{"id": 7, "title": "Договор", "address": "ул. Ленина 1"}]

    def phone_apply(self, request_id, contract_id):
        self.applied.append((request_id, contract_id))

    def snapshot(self, cam_id):
        if not self.logged_in:
            raise NotLoggedIn("run: python -m ufanet_cam login")
        if str(cam_id) != "42":
            raise KeyError(cam_id)
        return b"\xff\xd8\xffjpeg"


@pytest.fixture
def server_client():
    client = FakeClient()
    server = make_server(client, "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    try:
        yield client, host, port
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def http_get(host, port, path):
    conn = HTTPConnection(host, port, timeout=5)
    conn.request("GET", path)
    resp = conn.getresponse()
    body = resp.read()
    headers = dict(resp.getheaders())
    conn.close()
    return resp.status, headers, body


def test_health(server_client):
    client, host, port = server_client
    status, headers, body = http_get(host, port, "/health")
    assert status == 200
    assert json.loads(body) == {"ok": True, "logged_in": True}
    assert headers["Access-Control-Allow-Origin"] == "*"
    assert headers["Cache-Control"] == "no-store"


def test_cameras_no_urls(server_client):
    client, host, port = server_client
    status, _, body = http_get(host, port, "/cameras")
    assert status == 200
    data = json.loads(body)
    assert data == [{"id": "42", "title": "Подъезд", "address": "ул. Ленина 1"}]
    assert "hls" not in data[0]
    assert "rtsp" not in data[0]
    assert "snapshot" not in data[0]


def test_stream(server_client):
    client, host, port = server_client
    status, _, body = http_get(host, port, "/cameras/42/stream")
    assert status == 200
    data = json.loads(body)
    assert data["id"] == "42"
    assert data["hls"] == "https://cam/42/index.m3u8?token=t"
    assert data["mse"] == "wss://cam/42/mse_ld?token=t"
    assert data["rtsp"] == "rtsp://cam/42?token=t"
    assert data["expires_at"] == 5000


def test_snapshot_returns_jpeg_bytes(server_client):
    client, host, port = server_client
    status, headers, body = http_get(host, port, "/cameras/42/snapshot.jpg")
    assert status == 200
    assert headers["Content-Type"] == "image/jpeg"
    assert body == b"\xff\xd8\xffjpeg"


def test_unknown_camera_404(server_client):
    client, host, port = server_client
    status, _, body = http_get(host, port, "/cameras/999/stream")
    assert status == 404
    assert json.loads(body) == {"error": "unknown camera"}


def test_not_logged_in_503(server_client):
    client, host, port = server_client
    client.logged_in = False
    status, _, body = http_get(host, port, "/cameras")
    assert status == 503
    assert json.loads(body) == {"error": "not logged in"}


def test_unknown_path_404(server_client):
    client, host, port = server_client
    status, _, body = http_get(host, port, "/nope")
    assert status == 404
    assert json.loads(body) == {"error": "not found"}


def http_post(host, port, path, body, headers=None):
    conn = HTTPConnection(host, port, timeout=5)
    raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
    hdrs = {"Content-Type": "application/json", "X-Home": "1"}
    if headers is not None:
        hdrs = headers
    conn.request("POST", path, body=raw, headers=hdrs)
    resp = conn.getresponse()
    data = resp.read()
    out = dict(resp.getheaders())
    conn.close()
    return resp.status, out, data


def test_login_ok(server_client):
    client, host, port = server_client
    status, headers, body = http_post(host, port, "/login", {"contract": " 123456 ", "password": "s3cret"})
    assert status == 200
    assert json.loads(body) == {"ok": True, "cameras": 1}
    assert client.login_calls == [("123456", "s3cret")]
    assert "Access-Control-Allow-Origin" not in headers


def test_login_requires_x_home(server_client):
    client, host, port = server_client
    status, _, _ = http_post(host, port, "/login", {"contract": "1", "password": "p"}, {"Content-Type": "application/json"})
    assert status == 403
    assert client.login_calls == []


def test_login_requires_json(server_client):
    client, host, port = server_client
    status, _, _ = http_post(host, port, "/login", {"contract": "1", "password": "p"}, {"Content-Type": "text/plain", "X-Home": "1"})
    assert status == 403
    assert client.login_calls == []


def test_login_bad_body(server_client):
    client, host, port = server_client
    assert http_post(host, port, "/login", b"{not json")[0] == 400
    assert http_post(host, port, "/login", {"contract": "123"})[0] == 400
    assert http_post(host, port, "/login", {"contract": "12 3;", "password": "p"})[0] == 400
    assert client.login_calls == []


def test_login_failed_hides_password(server_client):
    from ufanet_cam.client import UfanetError

    client, host, port = server_client
    client.login_error = UfanetError("login failed: 400 s3cret")
    status, headers, body = http_post(host, port, "/login", {"contract": "123", "password": "s3cret"})
    assert status == 401
    assert b"s3cret" not in body
    assert json.loads(body) == {"error": "login failed"}
    assert "Access-Control-Allow-Origin" not in headers


def test_login_other_path_404(server_client):
    client, host, port = server_client
    assert http_post(host, port, "/nope", {"contract": "1", "password": "p"})[0] == 404


def test_login_ok_but_cameras_fail(server_client):
    client, host, port = server_client
    client.logged_in = False  # cameras() raises NotLoggedIn (a UfanetError)
    status, _, body = http_post(host, port, "/login", {"contract": "1", "password": "p"})
    assert status == 200
    data = json.loads(body)
    assert data["ok"] is True and "cameras_error" in data


def test_phone_flow(server_client):
    client, host, port = server_client
    st, _, body = http_post(host, port, "/phone/init", {"phone": "8 (917) 123-45-67"})
    assert st == 200 and json.loads(body)["phone_to_call"] == "+73470000000"
    assert client.phone_calls == ["+79171234567"]
    st, _, body = http_post(host, port, "/phone/check", {"request_id": "req-1"})
    assert st == 200 and json.loads(body)["contracts"][0]["id"] == 7
    st, _, body = http_post(host, port, "/phone/apply", {"request_id": "req-1", "contract_id": 7})
    assert st == 200 and json.loads(body)["ok"] is True
    assert client.applied == [("req-1", 7)]


def test_phone_bad_input(server_client):
    client, host, port = server_client
    assert http_post(host, port, "/phone/init", {"phone": "123"})[0] == 400
    assert http_post(host, port, "/phone/check", {"request_id": "a b"})[0] == 400
    assert http_post(host, port, "/phone/apply", {"request_id": "r", "contract_id": "7"})[0] == 400
    assert http_post(host, port, "/phone/init", {"phone": "+79171234567"}, {"Content-Type": "application/json"})[0] == 403
