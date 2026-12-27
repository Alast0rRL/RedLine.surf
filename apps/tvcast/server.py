"""redline-tvcast: показывает экран ноутбука на телевизоре (DashCast + WebRTC). Сервер только передаёт SDP."""
import json
import os
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

BIND = os.environ.get('BIND', '0.0.0.0')
LAN_PORT = int(os.environ.get('LAN_PORT', '8795'))
CONTROL_PORT = int(os.environ.get('CONTROL_PORT', '8796'))
LAN_BASE = os.environ.get('LAN_BASE', 'http://192.168.31.197:8795').rstrip('/')
TVS = dict(
    item.strip().split('=', 1)
    for item in os.environ.get('TVS', 'kitchen=192.168.31.216,bedroom=192.168.31.200').split(',')
    if '=' in item
)
TV_PAGE = Path(__file__).with_name('tv.html').read_bytes()
DASHCAST_APP_ID = '84912283'
MAX_BODY = 64 * 1024
PING_TIMEOUT = 25

lock = threading.Lock()  # защищает session
cast_lock = threading.Lock()  # запуск и остановка на телевизоре строго по очереди
session = None  # {id, tv, offer, answer, last_ping, cast}


def current(sid):
    """Действующая сессия с таким id или None. Вызывать под lock."""
    if session and sid and secrets.compare_digest(session['id'].encode(), sid.encode()):
        return session
    return None


def connect_tv(ip):
    import pychromecast

    casts, browser = pychromecast.get_chromecasts(known_hosts=[ip])
    try:
        cast = next((c for c in casts if c.cast_info.host == ip), None)
        if cast is None:
            raise RuntimeError('TV not found')
        try:
            cast.wait(timeout=10)
        except Exception:
            cast.disconnect(timeout=5)
            raise
        return cast
    finally:
        browser.stop_discovery()


def launch(cast, url):
    from pychromecast.controllers.dashcast import DashCastController

    controller = DashCastController()
    cast.register_handler(controller)
    controller.load_url(url, force=True)


def release(old):
    """Закрыть DashCast, если на телевизоре всё ещё он, и отключиться."""
    cast = old and old.get('cast')
    if not cast:
        return
    try:
        if cast.app_id == DASHCAST_APP_ID:
            cast.quit_app()
    except Exception as e:
        print(f'stop failed: {type(e).__name__}', flush=True)
    try:
        cast.disconnect(timeout=5)
    except Exception as e:
        print(f'disconnect failed: {type(e).__name__}', flush=True)


def stop_session(sid=None):
    """Убрать сессию (любую или с данным id) и освободить телевизор. Вызывать под cast_lock."""
    global session
    with lock:
        old = session if sid is None else current(sid)
        if old:
            session = None
    if old:
        note(f"{old['tv']}: session ended")
    release(old)


def note(text):
    print(time.strftime('%H:%M:%S ') + text, flush=True)


def start_session(tv, offer):
    global session
    with cast_lock:
        stop_session()
        new = {'id': secrets.token_urlsafe(24), 'tv': tv, 'offer': offer, 'answer': None, 'last_ping': None, 'cast': None}
        with lock:
            session = new
        try:
            new['cast'] = connect_tv(TVS[tv])
            launch(new['cast'], f"{LAN_BASE}/tv?s={new['id']}")
            note(f'{tv}: page sent to TV')
        except Exception as e:
            print(f'cast to {tv} failed: {type(e).__name__}', flush=True)
            stop_session(new['id'])
            return None
        with lock:
            new['last_ping'] = time.monotonic()
        return new['id']


def watchdog():
    while True:
        time.sleep(2)
        with lock:
            stale = session and session['last_ping'] is not None and time.monotonic() - session['last_ping'] > PING_TIMEOUT
            sid = session['id'] if stale else None
        if sid:
            with cast_lock:
                # пока ждали очередь, пинг мог прийти
                with lock:
                    s = current(sid)
                    stale = s and time.monotonic() - s['last_ping'] > PING_TIMEOUT
                if stale:
                    stop_session(sid)


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *args):
        pass  # в адресах есть id сессии — не логируем

    def reply(self, status, body=b'', content_type=None):
        self.send_response(status)
        if content_type:
            self.send_header('Content-Type', content_type)
        if status != 204:
            self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()
        if body:
            self.wfile.write(body)

    def json(self, status, obj):
        self.reply(status, json.dumps(obj).encode(), 'application/json; charset=utf-8')

    def route(self):
        url = urlsplit(self.path)
        return url.path, parse_qs(url.query)

    def body(self):
        """JSON-объект из тела запроса; None, если тело слишком большое или неверное."""
        try:
            size = int(self.headers.get('Content-Length', ''))
            if not 0 < size <= MAX_BODY:
                return None
            data = json.loads(self.rfile.read(size))
        except (ValueError, OSError):
            return None
        return data if isinstance(data, dict) else None


def valid_sdp(data, kind):
    return isinstance(data, dict) and data.get('type') == kind and isinstance(data.get('sdp'), str)


class Control(Handler):
    """Только для Redline Home."""

    def do_GET(self):
        path, query = self.route()
        if path != '/session':
            return self.reply(404)
        with lock:
            s = current(query.get('id', [''])[0])
            if s:
                if s['last_ping'] is not None:
                    s['last_ping'] = time.monotonic()
                answer = s['answer']
        if not s:
            return self.json(404, {'error': 'трансляция закончена'})
        self.json(200, {'answer': answer})

    def do_POST(self):
        path, _ = self.route()
        data = self.body()
        if data is None:
            return self.json(400, {'error': 'неверный запрос'})
        if path == '/start':
            tv, offer = data.get('tv'), data.get('offer')
            if not isinstance(tv, str) or tv not in TVS or not valid_sdp(offer, 'offer'):
                return self.json(400, {'error': 'неверный запрос'})
            sid = start_session(tv, {'type': 'offer', 'sdp': offer['sdp']})
            if not sid:
                return self.json(502, {'error': 'Телевизор не отвечает. Проверь, что он включён'})
            return self.json(200, {'id': sid})
        if path == '/stop':
            sid = data.get('id')
            if isinstance(sid, str) and sid:
                with cast_lock:
                    stop_session(sid)
            return self.json(200, {'ok': True})
        self.reply(404)


class Lan(Handler):
    """Только для телевизора: всё без id действующей сессии — пустой 404."""

    def do_GET(self):
        path, query = self.route()
        with lock:
            s = current(query.get('s', [''])[0])
            offer = s and s['offer']
        if not s:
            return self.reply(404)
        if path == '/tv':
            note(f"{s['tv']}: TV opened the page")
            return self.reply(200, TV_PAGE, 'text/html; charset=utf-8')
        if path == '/offer':
            return self.json(200, offer)
        if path == '/alive':
            return self.reply(204)
        self.reply(404)

    def do_POST(self):
        path, query = self.route()
        sid = query.get('s', [''])[0]
        with lock:
            known = current(sid) is not None
        if path not in ('/answer', '/diag') or not known:
            return self.reply(404)
        data = self.body()
        if path == '/diag':
            # состояние приёмника для разбора «чёрного экрана»: без SDP и id
            with lock:
                s = current(sid)
            if s and data:
                note(f"{s['tv']}: tv {json.dumps(data, ensure_ascii=True)[:600]}")
            return self.reply(204 if s else 404)
        if not valid_sdp(data, 'answer'):
            return self.reply(400)
        with lock:
            s = current(sid)
            if s:
                s['answer'] = {'type': 'answer', 'sdp': data['sdp']}
        self.reply(204 if s else 404)


def main():
    control = ThreadingHTTPServer((BIND, CONTROL_PORT), Control)
    lan = ThreadingHTTPServer((BIND, LAN_PORT), Lan)
    threading.Thread(target=watchdog, daemon=True).start()
    threading.Thread(target=control.serve_forever, daemon=True).start()
    print(f'redline-tvcast: lan :{LAN_PORT}, control :{CONTROL_PORT}', flush=True)
    lan.serve_forever()


if __name__ == '__main__':
    main()
