import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .client import NotLoggedIn, UfanetClient, UfanetError


def _json_bytes(data: Any) -> bytes:
    return json.dumps(data, ensure_ascii=False).encode("utf-8")


def make_server(client: UfanetClient, host: str, port: int) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, data: Any) -> None:
            body = _json_bytes(data)
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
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
                self._error(502, str(e))
            except Exception as e:
                self._error(502, str(e))

    def _find_camera(client: UfanetClient, cam_id: str) -> dict[str, Any]:
        for cam in client.cameras():
            if cam["id"] == str(cam_id):
                return cam
        raise KeyError(cam_id)

    server = ThreadingHTTPServer((host, port), Handler)
    return server
