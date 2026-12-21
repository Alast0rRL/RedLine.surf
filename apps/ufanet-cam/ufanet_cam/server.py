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

        def do_POST(self) -> None:  # noqa: N802
            # Вход в Уфанет из карточки Redline Home (через её бэкенд).
            # Пароль и договор не логируются и не попадают в ответы.
            path = self.path.split("?", 1)[0]
            if path != "/login":
                self._send_json(404, {"error": "not found"}, cors=False)
                return
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if self.headers.get("X-Home") != "1" or ctype != "application/json":
                self._send_json(403, {"error": "forbidden"}, cors=False)
                return
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = 0
            if length < 1 or length > 4096:
                self._send_json(413, {"error": "too large"}, cors=False)
                return
            try:
                data = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                data = None
            contract = data.get("contract") if isinstance(data, dict) else None
            password = data.get("password") if isinstance(data, dict) else None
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
            except UfanetError as e:
                _log(f"web login: rejected by Ufanet ({e})")
                self._send_json(401, {"error": "login failed"}, cors=False)
                return
            except Exception as e:
                _log(f"web login: Ufanet unavailable ({type(e).__name__})")
                self._send_json(502, {"error": "ufanet unavailable"}, cors=False)
                return
            finally:
                password = None
                data = None
            result: dict[str, Any] = {"ok": True}
            try:
                result["cameras"] = len(client.cameras())
                _log(f"web login: ok, cameras={result['cameras']}")
            except UfanetError as e:
                result["cameras_error"] = str(e)
                _log(f"web login: ok, but {e}")
            except Exception as e:
                result["cameras_error"] = type(e).__name__
                _log(f"web login: ok, but cameras failed ({type(e).__name__})")
            self._send_json(200, result, cors=False)

    def _find_camera(client: UfanetClient, cam_id: str) -> dict[str, Any]:
        for cam in client.cameras():
            if cam["id"] == str(cam_id):
                return cam
        raise KeyError(cam_id)

    server = ThreadingHTTPServer((host, port), Handler)
    return server
