import base64
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

Opener = Callable[[str, str, dict[str, str], bytes | None, float], tuple[int, bytes]]


class UfanetError(Exception):
    pass


class NotLoggedIn(UfanetError):
    pass


def jwt_exp(token: str) -> int | None:
    try:
        parts = token.split(".")
        if len(parts) != 3:
            return None
        payload = parts[1]
        payload += "=" * (-len(payload) % 4)
        data = json.loads(base64.urlsafe_b64decode(payload))
        exp = data.get("exp")
        if isinstance(exp, (int, float)):
            return int(exp)
        return None
    except Exception:
        return None


class TokenStore:
    def __init__(self, path: str):
        self.path = path

    def load(self) -> dict[str, Any]:
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return data
            return {}
        except FileNotFoundError:
            return {}
        except Exception:
            return {}

    def save(self, data: dict[str, Any]) -> None:
        directory = os.path.dirname(self.path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, self.path)
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass


def _default_opener(
    method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float
) -> tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


class UfanetClient:
    def __init__(
        self,
        store: TokenStore,
        base_url: str = "https://dom.ufanet.ru/",
        opener: Opener | None = None,
    ):
        self.store = store
        self.base_url = base_url
        self.opener = opener or _default_opener
        self.clock = time.time
        self._lock = threading.RLock()
        self._camera_cache: list[dict[str, Any]] | None = None
        self._camera_cache_at: float | None = None

    def _url(self, path: str) -> str:
        return urllib.parse.urljoin(self.base_url, path)

    def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        auth: bool = False,
        timeout: float = 20.0,
    ) -> tuple[int, Any]:
        headers = {
            "User-Agent": "okhttp/4.9.0",
            "Content-Type": "application/json",
        }
        body = None
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
        if auth:
            headers["Authorization"] = f"JWT {self._access()}"
        status, raw = self.opener(method, self._url(path), headers, body, timeout)
        payload: Any = None
        if raw:
            try:
                payload = json.loads(raw.decode("utf-8"))
            except Exception:
                payload = raw
        return status, payload

    def _request_with_auth_retry(
        self, method: str, path: str, *, timeout: float = 20.0
    ) -> tuple[int, Any]:
        status, payload = self._request(method, path, auth=True, timeout=timeout)
        if status == 401:
            self._refresh_tokens()
            status, payload = self._request(method, path, auth=True, timeout=timeout)
        return status, payload

    def _tokens(self) -> dict[str, Any]:
        return self.store.load()

    def _save_tokens(self, access: str, refresh: str) -> None:
        self.store.save({"access": access, "refresh": refresh})

    def _refresh_tokens(self) -> None:
        with self._lock:
            tokens = self._tokens()
            refresh = tokens.get("refresh")
            if not refresh:
                raise NotLoggedIn("run: python -m ufanet_cam login")
            status, payload = self._request(
                "POST", "api/v1/auth/refresh/", json_body={"token": refresh}, auth=False
            )
            if status != 200 or not isinstance(payload, dict):
                raise NotLoggedIn("run: python -m ufanet_cam login")
            access = payload.get("access")
            new_refresh = payload.get("refresh")
            if not access or not new_refresh:
                raise NotLoggedIn("run: python -m ufanet_cam login")
            self._save_tokens(access, new_refresh)

    def _access(self) -> str:
        with self._lock:
            tokens = self._tokens()
            access = tokens.get("access")
            if not access:
                raise NotLoggedIn("run: python -m ufanet_cam login")
            exp = jwt_exp(access)
            now = self.clock()
            if exp is None or exp - 300 <= now:
                self._refresh_tokens()
                tokens = self._tokens()
                access = tokens.get("access")
                if not access:
                    raise NotLoggedIn("run: python -m ufanet_cam login")
            return access

    def login(self, contract: str, password: str) -> None:
        with self._lock:
            status, payload = self._request(
                "POST",
                "api/v1/auth/auth_by_contract/",
                json_body={"contract": contract, "password": password},
                auth=False,
            )
            if status != 200 or not isinstance(payload, dict):
                raise UfanetError(f"login failed: {status}")
            token = (payload.get("data") or {}).get("token") or {}
            access = token.get("access")
            refresh = token.get("refresh")
            if not access or not refresh:
                raise UfanetError("login failed: missing tokens")
            self._save_tokens(access, refresh)
            self._camera_cache = None
            self._camera_cache_at = None

    # ----- Вход по звонку (как в приложении «Уфанет»): телефон → звонок на номер → выбор договора -----
    PHONE_APPLICATION_ID = "ru.ufanet.smarthome"
    PHONE_COUNTRY_ID = 1

    def _phone_post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        status, payload = self._request("POST", path, json_body=body, auth=False)
        if status >= 400 or not isinstance(payload, dict):
            raise UfanetError(f"phone auth failed: {status}")
        data = payload.get("data")
        return data if isinstance(data, dict) else {}

    def phone_init(self, phone: str) -> dict[str, str]:
        data = self._phone_post(
            "api/v4/phone_auth/call/init/",
            {"phone": phone, "application_id": self.PHONE_APPLICATION_ID, "country_id": self.PHONE_COUNTRY_ID},
        )
        request_id = data.get("request_id")
        phone_to_call = data.get("phone_to_call")
        if not request_id or not phone_to_call:
            raise UfanetError("phone auth failed: unexpected init response")
        return {"request_id": str(request_id), "phone_to_call": str(phone_to_call)}

    def phone_contracts(self, request_id: str) -> list[dict[str, Any]]:
        data = self._phone_post("api/v4/phone_auth/call/contact_list/", {"request_id": request_id})
        out = []
        for c in data.get("contracts") or []:
            if not isinstance(c, dict) or c.get("id") is None:
                continue
            addrs = [a.get("string_view") for a in (c.get("addresses") or []) if isinstance(a, dict) and a.get("string_view")]
            out.append({"id": int(c["id"]), "title": str(c.get("title") or ""), "address": ", ".join(addrs)})
        return out

    def phone_apply(self, request_id: str, contract_id: int) -> None:
        with self._lock:
            data = self._phone_post(
                "api/v4/phone_auth/call/apply/", {"request_id": request_id, "contract_id": int(contract_id)}
            )
            access = data.get("access")
            refresh = data.get("refresh")
            if not access or not refresh:
                raise UfanetError("phone auth failed: missing tokens")
            self._save_tokens(access, refresh)
            self._camera_cache = None
            self._camera_cache_at = None

    def open_door(self) -> None:
        """Открывает домофон. Работает, только если на аккаунте ровно один доступный."""
        status, payload = self._request_with_auth_retry("GET", "api/v0/skud/shared/")
        if status != 200 or not isinstance(payload, list):
            raise UfanetError(f"intercom list failed: {status}")
        usable = [
            x for x in payload
            if isinstance(x, dict) and isinstance(x.get("id"), int)
            and not x.get("is_blocked") and not x.get("disable_button")
        ]
        if len(usable) != 1:
            raise UfanetError(f"expected one intercom, got {len(usable)}")
        status, payload = self._request_with_auth_retry(
            "GET", f"api/v0/skud/shared/{usable[0]['id']}/open/"
        )
        if status != 200 or not (isinstance(payload, dict) and payload.get("result")):
            raise UfanetError(f"open failed: {status}")

    def _camera_fresh(self, cameras: list[dict[str, Any]]) -> bool:
        now = self.clock()
        if not cameras:
            # пустой ответ (например, сразу после загрузки сервера) не запоминаем — спросим снова
            return False
        for cam in cameras:
            exp = cam.get("expires_at")
            if isinstance(exp, int):
                if exp - 300 <= now:
                    return False
            else:
                if self._camera_cache_at is None or now - self._camera_cache_at >= 60:
                    return False
        return True

    def cameras(self) -> list[dict[str, Any]]:
        with self._lock:
            if self._camera_cache is not None and self._camera_fresh(self._camera_cache):
                return list(self._camera_cache)
            status, payload = self._request_with_auth_retry("GET", "api/v1/cctv")
            if status != 200 or not isinstance(payload, list):
                raise UfanetError(f"cameras failed: {status}")
            result: list[dict[str, Any]] = []
            for item in payload:
                if not isinstance(item, dict):
                    continue
                number = item.get("number")
                token_l = item.get("token_l")
                servers = item.get("servers") or {}
                domain = servers.get("domain")
                screenshot_domain = servers.get("screenshot_domain")
                if number is None or not token_l or not domain or not screenshot_domain:
                    continue
                cam = str(number)
                token = str(token_l)
                # token_r — ключ архива (DVR); с token_l архив отвечает 403
                token_r = item.get("token_r")
                result.append(
                    {
                        "id": cam,
                        "title": item.get("title") or "",
                        "address": item.get("address") or "",
                        "rtsp": f"rtsp://{domain}/{cam}?token={token}&tracks=v1a1",
                        "hls": f"https://{domain}/{cam}/index.m3u8?token={token}",
                        "mse": f"wss://{domain}/{cam}/mse_ld?tracks=a1v1&realtime=true&token={token}",
                        "snapshot": f"https://{screenshot_domain}/api/v0/screenshots/{cam}~600.jpg?token={token}",
                        "dvr": f"https://{domain}/{cam}/index.m3u8?token={token_r}" if token_r else None,
                        "expires_at": jwt_exp(token),
                    }
                )
            self._camera_cache = result
            self._camera_cache_at = self.clock()
            return list(result)

    def snapshot(self, cam_id: str) -> bytes:
        cams = self.cameras()
        cam = next((c for c in cams if c["id"] == str(cam_id)), None)
        if cam is None:
            raise KeyError(cam_id)
        url = cam["snapshot"]
        headers = {
            "User-Agent": "okhttp/4.9.0",
            "Content-Type": "application/json",
            "Authorization": f"JWT {self._access()}",
        }
        status, body = self.opener("GET", url, headers, None, 20.0)
        if status == 401:
            self._refresh_tokens()
            headers["Authorization"] = f"JWT {self._access()}"
            status, body = self.opener("GET", url, headers, None, 20.0)
        if status != 200:
            raise UfanetError(f"snapshot failed: {status}")
        return body
