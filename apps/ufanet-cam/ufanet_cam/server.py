import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .client import NotLoggedIn, UfanetClient, UfanetError


def _json_bytes(data: Any) -> bytes:
    return json.dumps(data, ensure_ascii=False).encode("utf-8")


def _log(msg: str) -> None:
    # В журнал (journalctl -u ufanet-cam) — только коды и типы ошибок, без паролей и договоров
    print(msg, file=sys.stderr, flush=True)


_CONTRACT_RE = re.compile(r"[0-9A-Za-z-]{1,32}")
_REQ_RE = re.compile(r"[0-9A-Za-z_.:-]{1,128}")


def make_server(client: UfanetClient, host: str, port: int) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, data: Any, cors: bool = True) -> None:
            body = _json_bytes(data)
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            if cors:
                self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_bytes(self, status: int, body: bytes, content_type: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _error(self, status: int, message: str) -> None:
            self._send_json(status, {"error": message})

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            try:
                if path == "/health":
                    try:
                        client._access()
                        logged_in = True
                    except NotLoggedIn:
                        logged_in = False
                    except Exception:
                        logged_in = False
                    self._send_json(200, {"ok": True, "logged_in": logged_in})
                    return

                if path == "/cameras":
                    cams = client.cameras()
                    out = [
                        {"id": c["id"], "title": c["title"], "address": c["address"]}
                        for c in cams
                    ]
                    self._send_json(200, out)
                    return

                if path.startswith("/cameras/") and path.endswith("/stream"):
                    cam_id = path[len("/cameras/") : -len("/stream")]
                    cam = _find_camera(client, cam_id)
                    self._send_json(
                        200,
                        {
                            "id": cam["id"],
                            "title": cam["title"],
                            "hls": cam["hls"],
                            "mse": cam["mse"],
                            "rtsp": cam["rtsp"],
                            "dvr": cam.get("dvr"),
                            "expires_at": cam["expires_at"],
                        },
                    )
                    return

                if path.startswith("/cameras/") and path.endswith("/snapshot.jpg"):
                    cam_id = path[len("/cameras/") : -len("/snapshot.jpg")]
                    body = client.snapshot(cam_id)
                    self._send_bytes(200, body, "image/jpeg")
                    return

                self._error(404, "not found")
            except KeyError:
                self._error(404, "unknown camera")
            except NotLoggedIn:
                self._error(503, "not logged in")
            except UfanetError as e:
                _log(f"GET {path}: {e}")
                self._error(502, str(e))
            except Exception as e:
                _log(f"GET {path}: {type(e).__name__}")
                self._error(502, type(e).__name__)

        def _read_json(self) -> Any:
            """Общие проверки POST: только от бэкенда Home (X-Home + JSON), тело до 4 КБ."""
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if self.headers.get("X-Home") != "1" or ctype != "application/json":
                self._send_json(403, {"error": "forbidden"}, cors=False)
                return None
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = 0
            if length < 1 or length > 4096:
                self._send_json(413, {"error": "too large"}, cors=False)
                return None
            try:
                data = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                data = None
            if not isinstance(data, dict):
                self._send_json(400, {"error": "bad request"}, cors=False)
                return None
            return data

        def _after_login(self, how: str) -> None:
            result: dict[str, Any] = {"ok": True}
            try:
                result["cameras"] = len(client.cameras())
                _log(f"{how}: ok, cameras={result['cameras']}")
            except UfanetError as e:
                result["cameras_error"] = str(e)
                _log(f"{how}: ok, but {e}")
            except Exception as e:
                result["cameras_error"] = type(e).__name__
                _log(f"{how}: ok, but cameras failed ({type(e).__name__})")
            self._send_json(200, result, cors=False)

        def do_POST(self) -> None:  # noqa: N802
            # Вход в Уфанет из карточки Redline Home (через её бэкенд).
            # Пароль, договор и телефон не логируются и не попадают в ответы.
            path = self.path.split("?", 1)[0]
            if path not in ("/login", "/phone/init", "/phone/check", "/phone/apply", "/door/open"):
                self._send_json(404, {"error": "not found"}, cors=False)
                return
            data = self._read_json()
            if data is None:
                return
            try:
                if path == "/door/open":
                    try:
                        client.open_door()
                    except UfanetError as e:
                        _log(f"door: failed ({e})")
                        self._send_json(502, {"error": "door failed"}, cors=False)
                        return
                    _log("door: opened")
                    self._send_json(200, {"ok": True}, cors=False)
                    return
                if path == "/login":
                    contract = data.get("contract")
                    password = data.get("password")
                    data = None
                    if (
                        not isinstance(contract, str)
                        or not isinstance(password, str)
                        or not _CONTRACT_RE.fullmatch(contract.strip())
                        or not 1 <= len(password) <= 128
                    ):
                        self._send_json(400, {"error": "bad request"}, cors=False)
                        return
                    try:
                        client.login(contract.strip(), password)
                    finally:
                        password = None
                    self._after_login("web login")
                    return
                if path == "/phone/init":
                    phone = data.get("phone")
                    digits = re.sub(r"\D", "", phone) if isinstance(phone, str) else ""
                    if len(digits) == 10:
                        digits = "7" + digits
                    if len(digits) == 11 and digits[0] == "8":
                        digits = "7" + digits[1:]
                    if not re.fullmatch(r"7\d{10}", digits):
                        self._send_json(400, {"error": "bad phone"}, cors=False)
                        return
                    info = client.phone_init("+" + digits)
                    _log("phone login: call requested")
                    self._send_json(200, info, cors=False)
                    return
                request_id = data.get("request_id")
                if not isinstance(request_id, str) or not _REQ_RE.fullmatch(request_id):
                    self._send_json(400, {"error": "bad request"}, cors=False)
                    return
                if path == "/phone/check":
                    contracts = client.phone_contracts(request_id)
                    self._send_json(200, {"contracts": contracts}, cors=False)
                    return
                contract_id = data.get("contract_id")
                if not isinstance(contract_id, int) or isinstance(contract_id, bool):
                    self._send_json(400, {"error": "bad request"}, cors=False)
                    return
                client.phone_apply(request_id, contract_id)
                self._after_login("phone login")
            except UfanetError as e:
                _log(f"{path}: rejected by Ufanet ({e})")
                self._send_json(401, {"error": "login failed"}, cors=False)
            except Exception as e:
                _log(f"{path}: Ufanet unavailable ({type(e).__name__})")
                self._send_json(502, {"error": "ufanet unavailable"}, cors=False)

    def _find_camera(client: UfanetClient, cam_id: str) -> dict[str, Any]:
        for cam in client.cameras():
            if cam["id"] == str(cam_id):
                return cam
        raise KeyError(cam_id)

    server = ThreadingHTTPServer((host, port), Handler)
    return server
