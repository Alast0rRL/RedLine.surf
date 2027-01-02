// Бэкенд дашборда «Redline Home»: статика + API мониторинга.
// Node 20+, только встроенные модули.
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { photoList, photoFile } from './photos.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3010);
const HOST = process.env.HOST || '127.0.0.1';
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || HERE);
const UI_DIR = path.resolve(process.env.UI_DIR || path.join(HERE, '../../packages/redline-ui/src'));
const STATE_FILE = process.env.STATE_FILE || '/data/home-state.json';

const RELAY_IP = '193.233.248.142';
const BACKUP_DIR = '/var/lib/redline-backup';
// Каталог с метриками нагрузки (fornex.json, relay.json), которые пишут агенты на хостах
const STATS_DIR = process.env.STATS_DIR || '/var/lib/redline-stats';

const PC_CAM_PORT = Number(process.env.PC_CAM_PORT || 8791);
const CAM_VARIANT = new Map(); // id камеры -> папка варианта HLS у Уфанета
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

// ---------- Форматирование времени ----------
const pad = (n) => String(n).padStart(2, '0');
function fmtYek(date) {
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Yekaterinburg', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const g = (t) => parts.find((p) => p.type === t)?.value ?? '';
  const hh = g('hour') === '24' ? '00' : g('hour');
  return `${g('day')}.${g('month')} ${hh}:${g('minute')}`;
}
const fmtLocal = (d) => `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

// ---------- Проверки ----------
const HTTP_CHECKS = [
  { key: 'chat', title: 'Чат', url: 'https://chat.redline.surf/', group: 'sites' },
  { key: 'matrix', title: 'Matrix', url: 'https://matrix.redline.surf/_matrix/client/versions', group: 'sites' },
  { key: 'site', title: 'Сайт Minecraft', url: 'https://minecraft.redline.surf/', group: 'sites' },
  { key: 'cloud', title: 'Облако', url: 'https://cloud.home.redline.surf/status.php', group: 'sites' },
  { key: 'sync', title: 'Obsidian LiveSync', url: 'https://sync.home.redline.surf/', group: 'sites', also401: true },
  { key: 'cdn', title: 'Через CDN', url: 'https://ndc.redline.surf/', group: 'vpn' },
];

const TCP_CHECKS = [
  { key: 'relay443', title: 'RU relay :443', host: RELAY_IP, port: 443, group: 'relay' },
  { key: 'relay8443', title: 'Через RU relay (вход VPN :8443)', host: RELAY_IP, port: 8443, group: 'vpn' },
  { key: 'fornex22', title: 'Fornex', host: '130.17.12.42', port: 22, group: 'fornex' },
];

const CERT_HOSTS = [
  { host: 'chat.redline.surf', address: RELAY_IP },
  { host: 'matrix.redline.surf', address: RELAY_IP },
  { host: 'minecraft.redline.surf', address: RELAY_IP },
  { host: 'cloud.home.redline.surf', address: RELAY_IP },
  { host: 'ndc.redline.surf', address: null },
];

// Понятная причина сбоя вместо имени ошибки (fetch на любой сбой сети бросает TypeError)
function failText(e) {
  const code = e?.cause?.code || e?.code || '';
  if (e?.name === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(code)) return 'нет ответа';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'адрес не найден';
  if (code === 'ECONNREFUSED') return 'соединение отклонено';
  if (/CERT|SSL|TLS|SELF_SIGNED/.test(code)) return 'ошибка сертификата';
  return 'нет соединения';
}

// Один короткий сбой не краснит сервис: пока неудача одна, показываем прошлый удачный результат
const lastGood = new Map();
const shownStreak = new Map();
function settle(c) {
  if (c.ok) { lastGood.set(c.key, c); shownStreak.set(c.key, 0); return c; }
  const n = (shownStreak.get(c.key) || 0) + 1;
  shownStreak.set(c.key, n);
  return n < 2 && lastGood.has(c.key) ? lastGood.get(c.key) : c;
}

async function checkHttp(c) {
  const t0 = Date.now();
  try {
    const res = await fetch(c.url, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
    const ms = Date.now() - t0;
    const ok = (res.status >= 200 && res.status < 400) || (c.also401 && res.status === 401);
    try { await res.body?.cancel(); } catch {}
    return { key: c.key, title: c.title, group: c.group, ok, ms, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { key: c.key, title: c.title, group: c.group, ok: false, ms: null, detail: failText(e) };
  }
}

function checkVpnExit() {
  const base = { key: 'vpnexit', title: 'Выход через Fornex', group: 'vpn' };
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile('curl', ['-s', '-o', '/dev/null', '-m', '15', '-w', '%{http_code}',
      '--socks5-hostname', '127.0.0.1:10808', 'https://www.google.com/generate_204'],
    { timeout: 20000 }, (err, stdout) => {
      const out = String(stdout || '').trim();
      const ok = /^[23]/.test(out);
      resolve({ ...base, ok, ms: ok ? Date.now() - t0 : null,
        detail: out && out !== '000' ? `HTTP ${out}` : ('нет ответа') });
    });
  });
}

function checkTcp(c) {
  const base = { key: c.key, title: c.title, group: c.group };
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.connect({ host: c.host, port: c.port });
    let done = false;
    const fin = (r) => { if (done) return; done = true; sock.destroy(); resolve({ ...base, ...r }); };
    sock.setTimeout(8000);
    sock.once('connect', () => fin({ ok: true, ms: Date.now() - t0, detail: 'connect' }));
    sock.once('timeout', () => fin({ ok: false, ms: null, detail: 'нет ответа' }));
    sock.once('error', (e) => fin({ ok: false, ms: null, detail: failText(e) }));
  });
}

// Сертификаты: раз в 6 часов
let certCache = { at: 0, check: null };
function certExpiry(h) {
  return new Promise((resolve) => {
    let done = false;
    const sock = tls.connect({ host: h.address || h.host, port: 443, servername: h.host, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate();
      fin(cert && cert.valid_to ? new Date(cert.valid_to) : null);
    });
    const fin = (v) => { if (done) return; done = true; sock.destroy(); resolve(v); };
    sock.once('timeout', () => fin(null));
    sock.once('error', () => fin(null));
  });
}

async function checkCerts() {
  const base = { key: 'certs', title: 'Сертификаты', group: 'sites' };
  // Удачную проверку помним 6 ч, неудачную — 5 мин: после загрузки сети может ещё не быть,
  // и разовый сбой не должен висеть «проблемой» до вечера.
  const ttl = certCache.check && certCache.check.ok ? 6 * 3600 * 1000 : 5 * 60 * 1000;
  if (certCache.check && Date.now() - certCache.at < ttl) return certCache.check;
  const t0 = Date.now();
  const res = await Promise.all(CERT_HOSTS.map(async (h) => ({ h, exp: await certExpiry(h) })));
  const bad = [];
  let earliest = null;
  for (const { h, exp } of res) {
    if (!exp) { bad.push(h.host); continue; }
    if ((exp.getTime() - Date.now()) / 86400000 < 14) bad.push(h.host);
    if (!earliest || exp < earliest) earliest = exp;
  }
  const ok = bad.length === 0;
  const detail = ok ? `до ${pad(earliest.getDate())}.${pad(earliest.getMonth() + 1)}`
    : bad.join(', ');
  const check = { ...base, ok, ms: Date.now() - t0, detail };
  certCache = { at: Date.now(), check };
  return check;
}

async function checkBackup() {
  const base = { key: 'backup', title: 'Бэкапы', group: 'sites', ms: null };
  try {
    if (!fs.existsSync(BACKUP_DIR)) return { ...base, ok: true, detail: 'нет данных' };
    const times = [];
    for (const f of ['fornex.ok', 'relay.ok']) {
      try { times.push(fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs); } catch { times.push(0); }
    }
    const oldest = Math.min(...times);
    const ok = times.every((t) => t > 0 && Date.now() - t < 36 * 3600 * 1000);
    return { ...base, ok, detail: oldest > 0 ? `последний ${fmtLocal(new Date(oldest))}` : 'нет данных' };
  } catch {
    return { ...base, ok: true, detail: 'нет данных' };
  }
}

// ---------- Состояние и события ----------
let events = [];
let lastFail = {};     // key -> { since: ms } (начало подтверждённого сбоя)
let failStreak = {};   // key -> подряд неудачных запусков
let latest = { updated: null, checks: [] };

try {
  const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (Array.isArray(st.events)) events = st.events.slice(-50);
  if (st.lastFail && typeof st.lastFail === 'object') lastFail = st.lastFail;
} catch {}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ events, lastFail }));
  } catch {}
}

function processEvents(checks) {
  let changed = false;
  const now = Date.now();
  for (const c of checks) {
    if (!c.ok) {
      failStreak[c.key] = (failStreak[c.key] || 0) + 1;
      if (failStreak[c.key] >= 2 && !lastFail[c.key]) {
        lastFail[c.key] = { since: now };
        events.push({ ts: now, key: c.key, title: c.title, ok: false, detail: c.detail });
        changed = true;
      }
    } else {
      failStreak[c.key] = 0;
      if (lastFail[c.key]) {
        const mins = Math.max(1, Math.round((now - lastFail[c.key].since) / 60000));
        events.push({ ts: now, key: c.key, title: c.title, ok: true, detail: `восстановлено, простой ${mins} мин` });
        delete lastFail[c.key];
        changed = true;
      }
    }
  }
  if (events.length > 50) events = events.slice(-50);
  if (changed) saveState();
}

let running = false;
async function runChecks() {
  if (running) return;
  running = true;
  try {
    const network = [
      ...HTTP_CHECKS.map(checkHttp),
      checkVpnExit(),
      ...TCP_CHECKS.map(checkTcp),
    ];
    const checks = await Promise.all([...network, checkCerts(), checkBackup()]);
    processEvents(checks); // журнал сам ждёт двух неудач подряд
    const shown = checks.map((c, i) => (i < network.length ? settle(c) : c));
    latest = { updated: new Date().toISOString(), checks: shown };
    const up = checks.filter((c) => c.ok).length;
    console.log(`${new Date().toISOString()} checks ok ${up}/${checks.length}`);
  } catch (e) {
    console.log(`${new Date().toISOString()} run error: ${e?.message}`);
  } finally {
    running = false;
  }
}

// Читает метрики хоста из STATS_DIR/<name>.json; age — секунды с момента изменения файла
function readStats(name) {
  try {
    const f = path.join(STATS_DIR, name + '.json');
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    return { ...data, age: Math.max(0, Math.round((Date.now() - fs.statSync(f).mtimeMs) / 1000)) };
  } catch {
    return null;
  }
}

function buildMonitor() {
  const checks = latest.checks;
  const by = (k) => checks.find((c) => c.key === k);
  const grp = (g) => checks.filter((c) => c.group === g);
  const fornex = by('fornex22');
  const relay = by('relay443');
  const vpn = grp('vpn');
  const sites = grp('sites');
  return {
    updated: latest.updated,
    checks,
    summary: {
      fornex: { ok: !!fornex?.ok, ms: fornex?.ms ?? null, stats: readStats('fornex') },
      relay: { ok: !!relay?.ok, ms: relay?.ms ?? null, stats: readStats('relay') },
      vpn: { ok: vpn.length > 0 && vpn.every((c) => c.ok), total: vpn.length, up: vpn.filter((c) => c.ok).length },
      sites: { total: sites.length, up: sites.filter((c) => c.ok).length },
      // диски хоума (deploy/home-disks): SMART и место, только числа и модели
      disks: readStats('disks'),
    },
    events: events.slice(-10).reverse().map((e) => ({ ...e, time: fmtYek(new Date(e.ts)) })),
  };
}

// ---------- HTTP ----------
// Погода: Home сам ходит в Open-Meteo и кэширует ответ на 10 мин — браузеру не нужен доступ к api.open-meteo.com
// (у владельца из браузера он не открывался, и в карточке оставались заглушки)
const WEATHER_API = 'https://api.open-meteo.com/v1/forecast?latitude=60.7585,59.9386,54.4815&longitude=72.8364,30.3141,53.4710'
  + '&current=temperature_2m,weather_code,wind_speed_10m&hourly=temperature_2m,weather_code,is_day'
  + '&wind_speed_unit=ms&timezone=auto&forecast_days=2';
let weatherCache = { at: 0, body: null };
async function serveWeather(res) {
  if (!weatherCache.body || Date.now() - weatherCache.at > 10 * 60 * 1000) {
    try {
      const r = await fetch(WEATHER_API, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const body = await r.text();
      JSON.parse(body);
      weatherCache = { at: Date.now(), body };
    } catch (e) {
      console.error('weather:', e && e.message);
      if (!weatherCache.body) { sendJson(res, 502, { error: 'прогноз недоступен' }); return; }
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(weatherCache.body);
}

// ---------- Быстрая загрузка Главной на телефоне ----------
// Все файлы страницы отдаются по адресу с отпечатком сборки /b/<BUILD>/…: он меняется при каждой выкладке,
// поэтому браузер может держать их у себя год и не спрашивать сервер. Сама страница — no-cache: после выкладки
// сразу приходит новая, а с ней и новый отпечаток. Семь файлов стилей склеены в один /b/<BUILD>/all.css.
const BUILD = (() => {
  const h = crypto.createHash('sha1');
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === 'node_modules' || name.startsWith('.') || name.startsWith('src.old')) continue;
      const f = path.join(dir, name); const st = fs.statSync(f);
      if (st.isDirectory()) walk(f); else if (MIME[path.extname(name).toLowerCase()]) { h.update(f.slice(dir.length)); h.update(fs.readFileSync(f)); }
    }
  };
  try { walk(STATIC_DIR); walk(UI_DIR); } catch (e) { console.error('build hash:', e && e.message); h.update(String(Date.now())); }
  return h.digest('hex').slice(0, 10);
})();
const BP = '/b/' + BUILD;
// Склейка стилей: @import раскрываем по месту, относительные url() делаем абсолютными под /b/<BUILD>/
function cssBundle(files) {
  const seen = new Set();
  const one = (file, urlDir) => {
    let css = fs.readFileSync(file, 'utf8');
    css = css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => /^(data:|https?:|\/|#)/.test(u) ? m : 'url(' + q + BP + path.posix.join(urlDir, u) + q + ')');
    return css.replace(/@import\s+url\(\s*['"]?([^'")]+)['"]?\s*\)\s*;/g, (m, u) => {
      // после замены выше u уже абсолютный: /b/<BUILD>/ui/x.css
      const rel = u.startsWith(BP + '/ui/') ? u.slice((BP + '/ui/').length) : null;
      if (!rel) return m;
      const f = path.join(UI_DIR, rel);
      return '/* ' + rel + ' */\n' + one(f, '/ui/' + path.posix.dirname(rel)) + '\n';
    });
  };
  return files.map(([f, d]) => { if (seen.has(f)) return ''; seen.add(f); return '/* ' + path.basename(f) + ' */\n' + one(f, d); }).join('\n');
}
let fastIndex = null; // { html, css }
function buildFastIndex() {
  let html = fs.readFileSync(path.join(STATIC_DIR, 'index.html'), 'utf8');
  const links = [];
  html = html.replace(/[ \t]*<link rel="stylesheet" href="([^"]+)">\r?\n?/g, (m, href) => {
    const u = href.split('?')[0];
    if (u.startsWith('/ui/')) links.push([path.join(UI_DIR, u.slice(4)), '/ui/' + path.posix.dirname(u.slice(4))]);
    else if (u.startsWith('./')) links.push([path.join(STATIC_DIR, u.slice(2)), '/' + path.posix.dirname(u.slice(2))]);
    else return m;
    return links.length === 1 ? '  <link rel="stylesheet" href="' + BP + '/all.css">\n' : '';
  });
  const css = cssBundle(links.map(([f, d]) => [f, d.replace(/\/\.$/, '') || '/']));
  html = html.replace(/(["'])\/ui\//g, '$1' + BP + '/ui/').replace(/(["'])\.\/home\.js/g, '$1' + BP + '/home.js').replace(/(["'])\/icons\//g, '$1' + BP + '/icons/');
  // Все модули страницы — заранее и параллельно, а не цепочкой «скачал index.js — узнал про red-lines.js — скачал…»
  const mods = new Set();
  const fileOf = (u) => { const p = u.slice(BP.length).split('?')[0]; return p.startsWith('/ui/') ? path.join(UI_DIR, p.slice(4)) : path.join(STATIC_DIR, p.slice(1)); };
  const visit = (u) => {
    if (mods.has(u)) return; mods.add(u);
    let src = ''; try { src = fs.readFileSync(fileOf(u), 'utf8'); } catch { return; }
    for (const m of src.matchAll(/(?:from|import)\s*['"]([^'"]+\.js[^'"]*)['"]/g)) {
      const d = m[1];
      if (d.startsWith('./')) visit(u.split('?')[0].replace(/[^/]+$/, '') + d.slice(2));
      else if (d.startsWith('/ui/')) visit(BP + d);
    }
  };
  for (const m of html.matchAll(new RegExp('(?:src=|from |import )["\']?(' + BP.replace(/\//g, '\\/') + '/[^"\' >]+\\.js[^"\' >]*)', 'g'))) visit(m[1]);
  const pre = [...mods].map((u) => '  <link rel="modulepreload" href="' + u + '">').join('\n')
    + '\n  <link rel="preload" as="script" href="' + BP + '/hls.light.min.js?v=1.7.5" fetchpriority="low">\n';
  html = html.replace('</title>\n', '</title>\n' + pre);
  return { html, css };
}
function serveFast(res, kind) {
  try { if (!fastIndex) fastIndex = buildFastIndex(); } catch (e) { console.error('fast index:', e && e.message); return false; }
  const body = kind === 'css' ? fastIndex.css : fastIndex.html;
  res.writeHead(200, {
    'Content-Type': kind === 'css' ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': kind === 'css' ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(body);
  return true;
}

function serveFile(res, root, rel, immutable) {
  let target;
  try { target = path.resolve(root, '.' + path.sep + decodeURIComponent(rel)); } catch { target = null; }
  if (!target || (target !== root && !target.startsWith(root + path.sep))) {
    res.writeHead(404); res.end('Not found'); return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const type = MIME[path.extname(target).toLowerCase()];
    if (!type) { res.writeHead(404); res.end('Not found'); return; }
    // no-cache: браузер (особенно на телефоне) каждый раз сверяется с сервером и не держит старый home.js
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', 'Last-Modified': st.mtime.toUTCString() });
    fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
  });
}

// ---------- Прокси к RedHead ----------
const REDHEAD_URL = (process.env.REDHEAD_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
// Семья видит камеру подъезда, погоду и комнату; личное и серверное — только владельцу
const OWNER_USER = 'admin';
const notOwner = (req) => {
  const user = String(req.headers['remote-user'] || '').trim();
  return Boolean(user) && user !== OWNER_USER;
};
const REDHEAD_USER_HEADER = process.env.REDHEAD_USER_HEADER || 'Remote-User';

const UFANET_CAM_URL = (process.env.UFANET_CAM_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');

const TVCAST_URL = (process.env.TVCAST_URL || 'http://127.0.0.1:8796').replace(/\/+$/, '');

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function proxyRedhead(req, res, pathname) {
  const isDash = pathname === '/api/redhead/dashboard';
  const isFood = pathname === '/api/redhead/food';
  // Кнопки активного напоминания («Выпил 250 мл», «Пропустить», «Тише до конца дня») — только эти действия
  const isAction = pathname === '/api/redhead/action';
  const method = isDash ? 'GET' : 'POST';
  if (req.method !== method && !(isDash && req.method === 'HEAD')) {
    res.writeHead(405, { Allow: method }); res.end(); return;
  }
  const user = String(req.headers['remote-user'] || '').trim();
  if (!user) { sendJson(res, 401, { error: 'нет входа' }); return; }
  if (notOwner(req)) { sendJson(res, 403, { error: 'только для владельца' }); return; }

  let body;
  if (!isDash) {
    // CSRF-защита: кросс-сайтовая форма не умеет ставить эти заголовки
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') {
      sendJson(res, 403, { error: 'запрещено' }); return;
    }
    let raw;
    try { raw = await readBody(req, 4096); } catch { sendJson(res, 413, { error: 'слишком большой запрос' }); return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'неверный JSON' }); return; }
    if (isAction) {
      const a = typeof (parsed && parsed.action) === 'string' ? parsed.action : '';
      if (!/^(vn:(drink|skip):\d{1,9}|mu:day)$/.test(a)) { sendJson(res, 400, { error: 'action: не из напоминания' }); return; }
      body = JSON.stringify({ item_id: 0, action: a });
    } else if (isFood) {
      // Еда с Главной — тем же путём, что сообщение в чате RedHead: она разбирает текст и считает калории
      const t = typeof (parsed && parsed.text) === 'string' ? parsed.text.trim() : '';
      if (t.length < 2 || t.length > 300) { sendJson(res, 400, { error: 'text: от 2 до 300 символов' }); return; }
      body = JSON.stringify({ text: /^(съел|съела|выпил|выпила)\s/i.test(t) ? t : 'съел ' + t });
    } else {
      const ml = parsed && parsed.ml;
      if (!Number.isInteger(ml) || ml < 50 || ml > 2000) { sendJson(res, 400, { error: 'ml: целое от 50 до 2000' }); return; }
      body = JSON.stringify({ ml });
    }
  }

  try {
    const r = await fetch(REDHEAD_URL + (isDash ? '/api/v1/redline/dashboard' : isAction ? '/api/v1/redline/action' : isFood ? '/api/v1/redline/message' : '/api/v1/redline/water'), {
      method: isDash ? 'GET' : 'POST',
      headers: isDash ? { [REDHEAD_USER_HEADER]: user } : { [REDHEAD_USER_HEADER]: user, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(isFood ? 90000 : 8000),
    });
    const text = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  } catch (e) {
    // Еду RedHead могла уже принять и просто долго считает: не говорим «не записалось», чтобы не вносили второй раз
    if (isFood && e && (e.name === 'TimeoutError' || e.name === 'AbortError')) { console.log('redhead food: slow answer, reported as pending'); sendJson(res, 202, { pending: true }); return; }
    sendJson(res, 502, { error: 'RedHead недоступна' });
  }
}

// ---------- Выключение домашнего сервера (deploy/home-power) ----------
// Только владелец и только одно действие: создать файл-запрос; выключает хост systemd-юнит redline-power.path.
const POWER_DIR = process.env.POWER_DIR || '/var/lib/redline-power';
async function handlePowerShutdown(req, res) {
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
  if (String(req.headers['remote-user'] || '').trim() !== OWNER_USER) { sendJson(res, 403, { error: 'только для владельца' }); return; }
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
  let parsed;
  try { parsed = JSON.parse(await readBody(req, 256)); } catch { sendJson(res, 400, { error: 'неверный запрос' }); return; }
  if (!parsed || parsed.confirm !== 'выключить') { sendJson(res, 400, { error: 'нужно подтверждение' }); return; }
  try {
    fs.accessSync(POWER_DIR, fs.constants.W_OK);
    fs.writeFileSync(path.join(POWER_DIR, 'shutdown'), new Date().toISOString() + '\n');
  } catch {
    sendJson(res, 503, { error: 'выключение не настроено на сервере' }); return;
  }
  console.log('[power] запрос на выключение от', OWNER_USER);
  sendJson(res, 202, { ok: true });
}

async function handleTvScreen(req, res, pathname) {
  // Экран ноутбука на телевизоре (redline-tvcast): только владелец
  const isSession = pathname === '/api/tvscreen/session';
  const method = isSession ? 'GET' : 'POST';
  if (req.method !== method) { res.writeHead(405, { Allow: method }); res.end(); return; }
  if (String(req.headers['remote-user'] || '').trim() !== 'admin') { sendJson(res, 403, { error: 'только для владельца' }); return; }
  let target = '/session?id=' + encodeURIComponent(new URL(req.url, 'http://x').searchParams.get('id') || '');
  let body;
  if (!isSession) {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    try { body = await readBody(req, 64 * 1024); } catch { sendJson(res, 413, { error: 'слишком большой запрос' }); return; }
    target = pathname.endsWith('/start') ? '/start' : '/stop';
  }
  try {
    const r = await fetch(TVCAST_URL + target, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(45000),
    });
    const text = await r.text();
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  } catch {
    sendJson(res, 502, { error: 'Сервис трансляции не отвечает' });
  }
}

const AUTH_URL = (process.env.AUTH_URL || 'http://127.0.0.1:9093').replace(/\/+$/, '');
// Одноразовое подтверждение Redline ID (число на телефоне владельца), то же, что у звонка домой
async function consumeStepup(req, id) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return false;
  try {
    const r = await fetch(AUTH_URL + '/auth/api/stepup/consume', {
      method: 'POST',
      headers: { Cookie: req.headers.cookie || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    return r.status === 200 && (await r.json()).ok === true;
  } catch {
    return false;
  }
}

// ----- Камера дома на старом iPad: покадрово, только для привязанного устройства -----
// Привязка — один раз подтвердить число на телефоне; дальше этот браузер узнаётся по своей куке (другие устройства аккаунта home — нет).
// Отвязать всё: удалить файл ключа рядом со STATE_FILE.
const PC_KEY_FILE = path.join(path.dirname(process.env.STATE_FILE || '/data/home-state.json'), 'pc-cam.key');
let pcKeyTemp = null;
function pcKey() {
  try { return fs.readFileSync(PC_KEY_FILE); } catch {}
  if (pcKeyTemp) return pcKeyTemp;
  const k = crypto.randomBytes(32);
  try { fs.writeFileSync(PC_KEY_FILE, k, { mode: 0o600 }); }
  catch (e) { console.error('pc-cam: ключ не сохранён, привязка до перезапуска:', e.code); pcKeyTemp = k; }
  return k;
}
const pcSign = (exp) => crypto.createHmac('sha256', pcKey()).update('pc-cam:home:' + exp).digest('hex');
function pcPaired(req) {
  const m = /(?:^|;\s*)rl_cam=(\d{10,16})\.([a-f0-9]{64})/.exec(String(req.headers.cookie || ''));
  if (!m || Number(m[1]) < Date.now()) return false;
  return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(pcSign(m[1])));
}

// Один общий поток с камеры, пока кадры кто-то просит; отдаём последний кадр
let pcFeed = null;
function pcClose(feed) {
  if (pcFeed === feed) pcFeed = null;
  clearInterval(feed.idle);
  feed.req.destroy();
  for (const w of feed.waiting.splice(0)) w(null, feed.status);
}
function pcFrame() {
  return new Promise((resolve) => {
    if (!pcFeed) {
      const feed = { frame: null, buf: Buffer.alloc(0), waiting: [], used: Date.now(), status: 502 };
      pcFeed = feed;
      feed.req = http.get({ host: '127.0.0.1', port: PC_CAM_PORT, path: '/stream.mjpg' }, (r) => {
        if (r.statusCode !== 200) { feed.status = r.statusCode === 409 ? 409 : 502; r.resume(); pcClose(feed); return; }
        r.on('data', (d) => {
          feed.buf = Buffer.concat([feed.buf, d]);
          for (;;) {
            const head = feed.buf.indexOf('\r\n\r\n');
            if (head < 0) break;
            const len = /Content-Length:\s*(\d+)/i.exec(feed.buf.subarray(0, head).toString('latin1'));
            if (!len) { feed.buf = feed.buf.subarray(head + 4); continue; }
            const end = head + 4 + Number(len[1]);
            if (feed.buf.length < end) break;
            feed.frame = Buffer.from(feed.buf.subarray(head + 4, end));
            feed.buf = feed.buf.subarray(end);
            for (const w of feed.waiting.splice(0)) w(feed.frame);
          }
          if (feed.buf.length > 4 * 1024 * 1024) feed.buf = Buffer.alloc(0);
        });
        r.on('close', () => pcClose(feed));
      });
      feed.req.on('error', () => pcClose(feed));
      feed.req.setTimeout(8000, () => pcClose(feed));
      feed.idle = setInterval(() => { if (Date.now() - feed.used > 4000) pcClose(feed); }, 1000);
    }
    pcFeed.used = Date.now();
    if (pcFeed.frame) resolve({ frame: pcFeed.frame });
    else pcFeed.waiting.push((frame, status) => resolve({ frame, status }));
  });
}

async function handlePhotos(req, res, pathname) {
  const user = String(req.headers['remote-user'] || '').trim();
  if (user !== 'admin' && !(user === 'home' && pcPaired(req))) { sendJson(res, 403, { error: 'это устройство не привязано' }); return; }
  if (req.method !== 'GET') { sendJson(res, 405, { error: 'только чтение' }); return; }
  if (pathname === '/api/camera/pc/photos') { sendJson(res, 200, photoList()); return; }
  const m = /^\/api\/camera\/pc\/photos\/(thumb|view)\/([a-f0-9]{20})\.jpg$/.exec(pathname);
  const file = m && await photoFile(m[1], m[2]);
  if (!file) { sendJson(res, 404, { error: 'нет такого фото' }); return; }
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

async function handlePcIpad(req, res, pathname) {
  const user = String(req.headers['remote-user'] || '').trim();
  if (user !== 'admin' && user !== 'home') { sendJson(res, 403, { error: 'нет доступа' }); return; }
  const paired = user === 'admin' || pcPaired(req);
  if (pathname === '/api/camera/pc/access') { sendJson(res, 200, { paired }); return; }
  if (pathname === '/api/camera/pc/pair') {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.method !== 'POST' || req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let id = '';
    try { id = String(JSON.parse(await readBody(req, 1024)).stepup || ''); } catch {}
    if (!await consumeStepup(req, id)) { sendJson(res, 403, { error: 'нужно подтверждение на телефоне' }); return; }
    const exp = String(Date.now() + 365 * 24 * 3600 * 1000);
    console.log('pc-cam: device paired for', user);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Set-Cookie': `rl_cam=${exp}.${pcSign(exp)}; Path=/api/camera/pc; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict` });
    res.end(JSON.stringify({ paired: true }));
    return;
  }
  if (!paired) { sendJson(res, 403, { error: 'это устройство не привязано' }); return; }
  const { frame, status } = await pcFrame();
  if (!frame) { sendJson(res, status, { error: status === 409 ? 'камера занята звонком' : 'камера дома недоступна' }); return; }
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': frame.length, 'Cache-Control': 'no-store' });
  res.end(frame);
}

// Виджет RedHead на старом iPad: семье — только добавить воду и еду и видеть итог за сегодня
async function redheadQuick(req, res, pathname) {
  const user = String(req.headers['remote-user'] || '').trim();
  if (user !== 'admin' && user !== 'home') { sendJson(res, 403, { error: 'нет доступа' }); return; }
  const kind = pathname.slice('/api/redhead/quick'.length);
  if (req.method !== (kind ? 'POST' : 'GET')) { res.writeHead(405); res.end(); return; }
  let body;
  if (kind) {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let parsed;
    try { parsed = JSON.parse(await readBody(req, 2048)); } catch { sendJson(res, 400, { error: 'неверный запрос' }); return; }
    if (kind === '/water') {
      const ml = parsed && parsed.ml;
      if (ml !== 100 && ml !== 250 && ml !== 500) { sendJson(res, 400, { error: 'ml: 100, 250 или 500' }); return; }
      body = JSON.stringify({ ml });
    } else {
      const t = String((parsed && parsed.text) || '').replace(/\s+/g, ' ').trim();
      if (t.length < 2 || t.length > 80) { sendJson(res, 400, { error: 'от 2 до 80 букв' }); return; }
      body = JSON.stringify({ text: 'съел ' + t.replace(/^(съел|съела)\s+/i, '') });
    }
  }
  try {
    const r = await fetch(REDHEAD_URL + '/api/v1/redline/' + (kind === '/water' ? 'water' : kind ? 'message' : 'dashboard'), {
      method: kind ? 'POST' : 'GET',
      headers: { [REDHEAD_USER_HEADER]: OWNER_USER, ...(kind ? { 'Content-Type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(kind === '/food' ? 90000 : 8000),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    // Наружу отдаём только цифры за сегодня: ни ленту, ни ответы RedHead
    if (kind === '/food') { sendJson(res, 200, { ok: true }); return; }
    const water = { ml: Number(d.water?.ml) || 0, goal: Number(d.water?.goal_ml) || 0 };
    if (kind) { sendJson(res, 200, { water }); return; }
    sendJson(res, 200, { water, food: { kcal: Number(d.food?.kcal) || 0, goal: Number(d.food?.kcal_goal) || 0 } });
  } catch (e) {
    // долго считает — скорее всего уже записала: не пугаем «не записалось»
    if (kind === '/food' && e && (e.name === 'TimeoutError' || e.name === 'AbortError')) { sendJson(res, 202, { pending: true }); return; }
    sendJson(res, 502, { error: 'RedHead не отвечает' });
  }
}

async function handleCamera(req, res, pathname) {
  // Фото: под /api/camera/pc, чтобы действовала та же привязка iPad (кука с этим Path)
  if (pathname.startsWith('/api/camera/pc/photos')) {
    await handlePhotos(req, res, pathname);
    return;
  }
  if (pathname === '/api/camera/pc/access' || pathname === '/api/camera/pc/pair' || pathname === '/api/camera/pc/frame.jpg') {
    await handlePcIpad(req, res, pathname);
    return;
  }
  // Веб-камера домашнего ПК (та, что для видеозвонков): только владелец, MJPEG через redline-pc-cam (127.0.0.1:8791)
  if (pathname === '/api/camera/pc/stream.mjpg' || pathname === '/api/camera/pc/status') {
    if (String(req.headers['remote-user'] || '').trim() !== 'admin') { sendJson(res, 403, { error: 'только для владельца' }); return; }
    const up = http.get({ host: '127.0.0.1', port: PC_CAM_PORT, path: pathname.endsWith('status') ? '/status' : '/stream.mjpg' }, (r) => {
      if (r.statusCode !== 200) { r.resume(); sendJson(res, r.statusCode === 409 ? 409 : 502, { error: r.statusCode === 409 ? 'камера занята звонком' : 'камера ПК недоступна' }); return; }
      res.writeHead(200, { 'Content-Type': r.headers['content-type'] || 'text/plain', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) sendJson(res, 502, { error: 'камера ПК недоступна' }); else res.end(); });
    res.on('close', () => up.destroy());
    return;
  }
  const phoneStep = pathname.match(/^\/api\/camera\/phone\/(init|check|apply)$/);
  if (phoneStep || pathname === '/api/camera/login') {
    // Вход в аккаунт Уфанет меняет только владелец
    if (notOwner(req)) { sendJson(res, 403, { error: 'только для владельца' }); return; }
  }
  if (phoneStep) {
    // Вход в Уфанет по звонку: телефон/номер заявки идут только в ufanet-cam, не логируются.
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    const user = String(req.headers['remote-user'] || '').trim();
    if (!user) { sendJson(res, 401, { error: 'нет входа' }); return; }
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let raw;
    try { raw = await readBody(req, 4096); } catch { sendJson(res, 413, { error: 'слишком большой запрос' }); return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'неверный JSON' }); return; }
    const body = {};
    if (phoneStep[1] === 'init') body.phone = String((parsed && parsed.phone) || '');
    else body.request_id = String((parsed && parsed.request_id) || '');
    if (phoneStep[1] === 'apply') body.contract_id = Number.parseInt(parsed && parsed.contract_id, 10);
    try {
      const r = await fetch(UFANET_CAM_URL + '/phone/' + phoneStep[1], {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Home': '1' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000),
      });
      let data = {};
      try { data = await r.json(); } catch {}
      console.log(`camera phone ${phoneStep[1]}: ${r.status}`);
      if (r.ok) sendJson(res, 200, data);
      else if (r.status === 400) sendJson(res, 400, { error: phoneStep[1] === 'init' ? 'Проверьте номер телефона' : 'Неверный запрос' });
      else if (r.status === 401) sendJson(res, 401, { error: phoneStep[1] === 'init' ? 'Уфанет не принял этот номер' : 'Уфанет не подтвердил вход, начните заново' });
      else sendJson(res, 502, { error: 'Уфанет не отвечает, попробуйте позже' });
    } catch (e) {
      console.log(`camera phone ${phoneStep[1]}: ufanet-cam unreachable (${e && e.name})`);
      sendJson(res, 502, { error: 'Сервис камеры на сервере не отвечает' });
    }
    return;
  }
  if (pathname === '/api/camera/login') {
    // Вход в Уфанет из карточки: договор и пароль идут только в ufanet-cam, не логируются.
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    const user = String(req.headers['remote-user'] || '').trim();
    if (!user) { sendJson(res, 401, { error: 'нет входа' }); return; }
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let raw;
    try { raw = await readBody(req, 4096); } catch { sendJson(res, 413, { error: 'слишком большой запрос' }); return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'неверный JSON' }); return; }
    const contract = String((parsed && parsed.contract) || '').trim();
    const password = String((parsed && parsed.password) || '');
    if (!contract || !password) { sendJson(res, 400, { error: 'нужны договор и пароль' }); return; }
    try {
      const r = await fetch(UFANET_CAM_URL + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Home': '1' },
        body: JSON.stringify({ contract, password }),
        signal: AbortSignal.timeout(25000),
      });
      if (r.ok) {
        let info = {};
        try { info = await r.json(); } catch {}
        const out = { ok: true };
        if (Number.isInteger(info.cameras)) out.cameras = info.cameras;
        if (info.cameras_error) out.cameras_error = String(info.cameras_error).slice(0, 80);
        console.log(`camera login: ok${out.cameras_error ? ', cameras error: ' + out.cameras_error : ''}`);
        sendJson(res, 200, out);
      }
      else if (r.status === 401) { console.log('camera login: rejected by Ufanet'); sendJson(res, 401, { error: 'Неверный договор или пароль' }); }
      else if (r.status === 400) sendJson(res, 400, { error: 'Проверьте договор и пароль' });
      else { console.log(`camera login: ufanet-cam answered ${r.status}`); sendJson(res, 502, { error: 'Уфанет не отвечает, попробуйте позже' }); }
    } catch (e) {
      console.log(`camera login: ufanet-cam unreachable (${e && e.name})`);
      sendJson(res, 502, { error: 'Сервис камеры на сервере не отвечает' });
    }
    return;
  }
  if (pathname === '/api/camera/door' || pathname === '/api/camera/pc/door') {
    // Открытие двери подъезда: только POST со своим заголовком.
    // /api/camera/door — владелец; /api/camera/pc/door — ещё и привязанный iPad под home
    // (та же кука привязки, что у камеры дома и «Фото»: Path=/api/camera/pc, другим устройствам аккаунта home нельзя)
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    const doorUser = String(req.headers['remote-user'] || '').trim();
    const ipadOk = pathname === '/api/camera/pc/door' && doorUser === 'home' && pcPaired(req);
    if (doorUser !== 'admin' && !ipadOk) { sendJson(res, 403, { error: pathname === '/api/camera/pc/door' && doorUser === 'home' ? 'это устройство не привязано' : 'только для владельца' }); return; }
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    const t0 = Date.now();
    try {
      const r = await fetch(UFANET_CAM_URL + '/door/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Home': '1' },
        body: '{}',
        signal: AbortSignal.timeout(25000),
      });
      console.log(`camera door: ${r.status} за ${Date.now() - t0} мс (${ipadOk ? 'iPad' : 'owner'})`);
      if (r.ok) sendJson(res, 200, { ok: true });
      else sendJson(res, 502, { error: 'Уфанет не открыл дверь' });
    } catch (e) {
      console.log(`camera door: ufanet-cam unreachable за ${Date.now() - t0} мс (${e && e.name})`);
      sendJson(res, 502, { error: 'Сервис камеры не отвечает' });
    }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET' }); res.end(); return;
  }
  const user = String(req.headers['remote-user'] || '').trim();
  if (!user) { sendJson(res, 401, { error: 'нет входа' }); return; }

  if (pathname === '/api/camera') {
    try {
      const r = await fetch(UFANET_CAM_URL + '/cameras', { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const arr = await r.json();
        const cameras = (Array.isArray(arr) ? arr : []).map((c) => ({
          id: String(c.id),
          title: String(c.title || ''),
        }));
        sendJson(res, 200, { cameras });
        return;
      }
      if (r.status === 503) { sendJson(res, 503, { cameras: [], error: 'not logged in' }); return; }
      sendJson(res, 502, { cameras: [], error: 'ufanet error' });
    } catch {
      sendJson(res, 502, { cameras: [], error: 'ufanet-cam недоступен' });
    }
    return;
  }

  // Живое видео: HLS Уфанета через Home — токен камеры в браузер не уходит, доступ только после Redline ID
  const live = pathname.match(/^\/api\/camera\/([A-Za-z0-9_.-]{1,64})\/(?:live\.m3u8|seg\/([A-Za-z0-9_.~-]{1,160}\.ts))$/);
  if (live) {
    try {
      const s = await fetch(UFANET_CAM_URL + '/cameras/' + encodeURIComponent(live[1]) + '/stream', { signal: AbortSignal.timeout(8000) });
      if (!s.ok) { sendJson(res, s.status === 503 || s.status === 404 ? s.status : 502, { error: 'нет потока' }); return; }
      const info = await s.json();
      const u = new URL(String(info.hls || ''));
      if (u.protocol !== 'https:' || !/\.ufanet\.ru$/.test(u.hostname)) { sendJson(res, 502, { error: 'нет потока' }); return; }
      const token = u.searchParams.get('token') || '';
      const base = u.origin + u.pathname.replace(/\/index\.m3u8$/, '');
      const withToken = (p) => base + '/' + p + '?token=' + encodeURIComponent(token);
      const get = (p, ms) => fetch(withToken(p), { signal: AbortSignal.timeout(ms), headers: { 'User-Agent': 'okhttp/4.9.0' } });
      if (live[2]) {
        const dir = CAM_VARIANT.get(live[1]) || '0';
        const r = await get(dir + '/' + live[2], 20000);
        if (!r.ok) { sendJson(res, 502, { error: 'нет сегмента' }); return; }
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'private, max-age=120' });
        res.end(buf);
        return;
      }
      // Мастер-плейлист -> первый вариант (у Уфанета один; запоминаем, чтобы не спрашивать каждые 6 с)
      let vpath = CAM_VARIANT.has(live[1]) ? CAM_VARIANT.get(live[1]) + '/index.m3u8' : '';
      if (!vpath) {
        const mr = await get('index.m3u8', 8000);
        if (!mr.ok) { sendJson(res, 502, { error: 'нет потока' }); return; }
        const variant = (await mr.text()).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '0/index.m3u8';
        vpath = variant.split('?')[0];
      }
      if (!/^[A-Za-z0-9_-]{1,16}\/index\.m3u8$/.test(vpath)) { sendJson(res, 502, { error: 'нет потока' }); return; }
      const dir = vpath.split('/')[0];
      CAM_VARIANT.set(live[1], dir);
      const vr = await get(vpath, 8000);
      if (!vr.ok) { sendJson(res, 502, { error: 'нет потока' }); return; }
      const out = (await vr.text()).split('\n').map((l) => {
        const t = l.trim();
        if (!t || t.startsWith('#')) return t;
        const name = t.split('?')[0];
        return /^[A-Za-z0-9_.~-]{1,160}\.ts$/.test(name) ? 'seg/' + name : '';
      }).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(out);
    } catch (e) {
      console.log(`camera live: ${e && e.name}`);
      sendJson(res, 502, { error: 'нет потока' });
    }
    return;
  }

  // Архив камеры (DVR Уфанета, ключ token_r — только на сервере): диапазон, VOD-плейлист на час, сегменты
  const arc = pathname.match(/^\/api\/camera\/([A-Za-z0-9_.-]{1,64})\/(?:archive\/range|archive\.m3u8|aseg\/(\d{4}\/\d{2}\/\d{2}\/\d{2}\/[A-Za-z0-9_.~-]{1,120}\.ts))$/);
  if (arc) {
    try {
      const s = await fetch(UFANET_CAM_URL + '/cameras/' + encodeURIComponent(arc[1]) + '/stream', { signal: AbortSignal.timeout(8000) });
      if (!s.ok) { sendJson(res, s.status === 503 || s.status === 404 ? s.status : 502, { error: 'нет архива' }); return; }
      const info = await s.json();
      if (!info.dvr) { sendJson(res, 404, { error: 'архив недоступен' }); return; }
      const u = new URL(String(info.dvr));
      if (u.protocol !== 'https:' || !/\.ufanet\.ru$/.test(u.hostname)) { sendJson(res, 502, { error: 'нет архива' }); return; }
      const token = u.searchParams.get('token') || '';
      const base = u.origin + u.pathname.replace(/\/index\.m3u8$/, '');
      const get = (p, ms) => fetch(base + '/' + p + '?token=' + encodeURIComponent(token), { signal: AbortSignal.timeout(ms), headers: { 'User-Agent': 'okhttp/4.9.0' } });
      if (arc[2]) {
        const dir = CAM_VARIANT.get(arc[1]) || '0';
        const r = await get(dir + '/' + arc[2], 20000);
        if (!r.ok) { sendJson(res, 502, { error: 'нет сегмента' }); return; }
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'private, max-age=3600' });
        res.end(buf);
        return;
      }
      if (pathname.endsWith('/range')) {
        const r = await get('recording_status.json', 8000);
        const j = r.ok ? await r.json().catch(() => null) : null;
        const rec = j && (j[arc[1]] || Object.values(j)[0]);
        if (!rec || !Number.isFinite(rec.from) || !Number.isFinite(rec.to)) { sendJson(res, 404, { error: 'архив недоступен' }); return; }
        sendJson(res, 200, { from: rec.from, to: rec.to });
        return;
      }
      const q = new URL(req.url, 'http://x').searchParams;
      const from = Math.floor(Number(q.get('from')));
      const dur = Math.min(3600, Math.max(60, Math.floor(Number(q.get('dur')) || 3600)));
      if (!Number.isFinite(from) || from < 1e9) { sendJson(res, 400, { error: 'нужно время from' }); return; }
      const mr = await get('index-' + from + '-' + dur + '.m3u8', 10000);
      if (!mr.ok) { sendJson(res, mr.status === 404 ? 404 : 502, { error: 'нет записи на это время' }); return; }
      const variant = (await mr.text()).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '';
      const vpath = variant.split('?')[0];
      const vm = vpath.match(/^([A-Za-z0-9_-]{1,16})\/index-\d+-\d+\.m3u8$/);
      if (!vm) { sendJson(res, 502, { error: 'нет записи на это время' }); return; }
      CAM_VARIANT.set(arc[1], vm[1]);
      const vr = await get(vpath, 15000);
      if (!vr.ok) { sendJson(res, 502, { error: 'нет записи на это время' }); return; }
      const out = (await vr.text()).split('\n').map((l) => {
        const t = l.trim();
        if (!t || t.startsWith('#')) return t;
        const name = t.split('?')[0];
        return /^\d{4}\/\d{2}\/\d{2}\/\d{2}\/[A-Za-z0-9_.~-]{1,120}\.ts$/.test(name) ? 'aseg/' + name : '';
      }).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(out);
    } catch (e) {
      console.log(`camera archive: ${e && e.name}`);
      sendJson(res, 502, { error: 'нет архива' });
    }
    return;
  }

  const m = pathname.match(/^\/api\/camera\/([A-Za-z0-9_.-]{1,64})\/snapshot\.jpg$/);
  if (m) {
    try {
      const r = await fetch(UFANET_CAM_URL + '/cameras/' + encodeURIComponent(m[1]) + '/snapshot.jpg', {
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': r.headers.get('content-type') || 'image/jpeg',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }
      if (r.status === 404 || r.status === 503) {
        sendJson(res, r.status, { error: 'нет снимка' });
        return;
      }
      sendJson(res, 502, { error: 'нет снимка' });
    } catch {
      sendJson(res, 502, { error: 'нет снимка' });
    }
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

// ---------- Home Assistant (умный дом) ----------
const HA_URL = (process.env.HA_URL || 'http://127.0.0.1:8123').replace(/\/+$/, '');
const HA_TOKEN_FILE = process.env.HA_TOKEN_FILE || '/run/secrets/ha_token';
const SMART_DOMAINS = new Set(['light', 'switch', 'fan', 'humidifier', 'climate', 'media_player', 'vacuum', 'cover', 'select', 'number']);
// «Источник сигнала» у приборов Polaris — служебные «один…четыре», на странице не показываем
const SMART_HIDDEN_RE = /istochnik_signala$/;
const TV_KEYS = new Set(['DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'DPAD_CENTER', 'BACK', 'HOME', 'MEDIA_PLAY_PAUSE']);

// Что у устройства можно регулировать — только то, что само устройство сообщает в Home Assistant
function smartControls(domain, a, on) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  if (domain === 'light') {
    const modes = list(a.supported_color_modes);
    const color = modes.some((x) => ['hs', 'rgb', 'xy', 'rgbw', 'rgbww'].includes(x));
    const brightness = num(a.brightness);
    return {
      brightness: modes.some((x) => x !== 'onoff') ? (brightness === null ? null : Math.max(1, Math.round(brightness / 2.55))) : undefined,
      kelvin: modes.includes('color_temp') ? { value: num(a.color_temp_kelvin), min: num(a.min_color_temp_kelvin), max: num(a.max_color_temp_kelvin) } : undefined,
      color: color ? (Array.isArray(a.hs_color) ? a.hs_color : null) : undefined,
      effects: list(a.effect_list),
      effect: on && typeof a.effect === 'string' ? a.effect : '',
    };
  }
  if (domain === 'fan') {
    return {
      speed: num(a.percentage_step) ? { value: num(a.percentage), step: a.percentage_step } : undefined,
      oscillating: typeof a.oscillating === 'boolean' ? a.oscillating : undefined,
    };
  }
  if (domain === 'humidifier') {
    return {
      humidity: { value: num(a.humidity), min: num(a.min_humidity), max: num(a.max_humidity) },
      modes: list(a.available_modes),
      mode: typeof a.mode === 'string' ? a.mode : '',
    };
  }
  if (domain === 'climate') {
    return {
      temperature: num(a.temperature) === null ? undefined : { value: a.temperature, min: num(a.min_temp), max: num(a.max_temp), step: num(a.target_temp_step) || 1 },
      modes: list(a.hvac_modes),
    };
  }
  if (domain === 'cover') return num(a.current_position) === null ? undefined : { position: a.current_position };
  if (domain === 'number') return { min: num(a.min), max: num(a.max), step: num(a.step) || 1, unit: typeof a.unit_of_measurement === 'string' ? a.unit_of_measurement : '' };
  if (domain === 'media_player' && a.device_class === 'tv') {
    return { volume: num(a.volume_level) === null ? null : Math.round(a.volume_level * 100), muted: a.is_volume_muted === true };
  }
  return undefined;
}

const withoutColor = (c, white) => (white && c ? { ...c, color: undefined } : c);

// Одно действие регулировки -> вызов сервиса HA; всё проверяется по текущему состоянию устройства
function smartAction(state, action, value, whiteOnly = false) {
  const id = state.entity_id;
  const domain = id.split('.')[0];
  const a = state.attributes || {};
  const c = withoutColor(smartControls(domain, a, true), whiteOnly) || {};
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
  const inRange = (min, max) => n !== null && n >= min && n <= max;
  const has = (arr) => typeof value === 'string' && Array.isArray(arr) && arr.includes(value);
  const call = (service, data) => ({ service, data: { entity_id: id, ...data } });
  if (domain === 'light') {
    if (action === 'brightness' && c.brightness !== undefined && inRange(1, 100)) return call('light/turn_on', { brightness_pct: n });
    if (action === 'kelvin' && c.kelvin && inRange(c.kelvin.min, c.kelvin.max)) return call('light/turn_on', { color_temp_kelvin: n });
    if (action === 'hue' && c.color !== undefined && inRange(0, 360)) return call('light/turn_on', { hs_color: [n, 100] });
    if (action === 'effect' && has(c.effects)) return call('light/turn_on', { effect: value });
  }
  if (domain === 'fan') {
    if (action === 'speed' && c.speed && inRange(1, 100)) return call('fan/set_percentage', { percentage: n });
    if (action === 'oscillate' && c.oscillating !== undefined && typeof value === 'boolean') return call('fan/oscillate', { oscillating: value });
  }
  if (domain === 'humidifier') {
    if (action === 'humidity' && inRange(c.humidity.min, c.humidity.max)) return call('humidifier/set_humidity', { humidity: n });
    if (action === 'mode' && has(c.modes)) return call('humidifier/set_mode', { mode: value });
  }
  if (domain === 'climate') {
    if (action === 'temperature' && c.temperature && typeof value === 'number' && value >= c.temperature.min && value <= c.temperature.max) return call('climate/set_temperature', { temperature: value });
    if (action === 'mode' && has(c.modes)) return call('climate/set_hvac_mode', { hvac_mode: value });
  }
  if (domain === 'cover' && action === 'position' && c.position !== undefined && inRange(0, 100)) return call('cover/set_cover_position', { position: n });
  if (domain === 'number' && action === 'value' && typeof value === 'number' && value >= c.min && value <= c.max) return call('number/set_value', { value });
  if (domain === 'select' && action === 'option' && !SMART_HIDDEN_RE.test(id) && has(a.options)) return call('select/select_option', { option: value });
  if (domain === 'media_player' && a.device_class === 'tv') {
    if (action === 'volume' && inRange(0, 100)) return call('media_player/volume_set', { volume_level: n / 100 });
    if (action === 'mute' && typeof value === 'boolean') return call('media_player/volume_mute', { is_volume_muted: value });
  }
  return null;
}
const SMART_ON = new Set(['on', 'playing', 'heat', 'cool', 'auto', 'cleaning', 'open']);
const SMART_ID_RE = /^(light|switch|fan|humidifier|climate|media_player|vacuum|cover)\.[a-z0-9_]+$/;

function readHaToken() {
  try {
    const t = fs.readFileSync(HA_TOKEN_FILE, 'utf8').trim();
    return t || null;
  } catch {
    return null;
  }
}

// Команда устройству: Яндекс выполняет её примерно за секунду, но интеграция HA потом ещё ждёт 1 с и перечитывает
// прибор (всего 2,5–3 с). Ждём ответ HA не дольше SMART_ACK_MS: если ошибки к этому времени нет — отвечаем сразу,
// команда доходит в фоне, а настоящее состояние браузер перечитает через пару секунд (и увидит, если не вышло).
const SMART_ACK_MS = Number(process.env.SMART_ACK_MS || 1200);
async function haCommand(token, p, init) {
  const t0 = Date.now();
  const call = haFetch(token, p, init);
  // сколько Home Assistant (и облако Яндекса за ним) отвечает на команду — для разбора задержек
  call.then((r) => console.log(`${new Date().toISOString()} [smart] ${p} ${r.status} за ${Date.now() - t0} мс`), () => {});
  const late = await Promise.race([call, new Promise((r) => setTimeout(() => r(null), SMART_ACK_MS))]);
  if (late) return late;
  call.then((r) => { if (r.status >= 300) console.log(`${new Date().toISOString()} [smart] команда не прошла: ${p} ${r.status}`); })
    .catch((e) => console.log(`${new Date().toISOString()} [smart] команда не прошла: ${p} ${e?.message}`));
  return { status: 202, text: '' };
}

async function haFetch(token, p, init = {}) {
  const headers = { Authorization: `Bearer ${token}`, ...(init.headers || {}) };
  const res = await fetch(HA_URL + p, { ...init, headers, signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  return { status: res.status, text };
}

// Из диагностики интеграции Яндекса берём то, чего нет в состояниях HA: комнату и дом прибора
// и лампы, у которых в палитре только белое (HA всё равно объявляет им «цвет»)
let yandexCache = { at: 0, whiteOnly: new Set(), places: new Map() };
async function yandexEntry(token) {
  const entries = JSON.parse((await haFetch(token, '/api/config/config_entries/entry')).text);
  return entries.find((e) => e.domain === 'yandex_station');
}
async function yandexInfo(token) {
  if (Date.now() - yandexCache.at < 10 * 60 * 1000) return yandexCache;
  try {
    const entry = await yandexEntry(token);
    if (!entry) return yandexCache;
    const r = await haFetch(token, '/api/diagnostics/config_entry/' + entry.entry_id);
    if (r.status !== 200) return yandexCache;
    const found = new Map();
    const whiteOnly = new Set();
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (typeof o.type === 'string' && o.type.startsWith('devices.types') && typeof o.name === 'string') {
        if (o.house_name) found.set(o.name, { house: o.house_name, room: o.room_name || '' });
        const palette = Array.isArray(o.capabilities) ? o.capabilities.find((c) => c.type === 'devices.capabilities.color_setting')?.parameters?.palette : null;
        if (o.type === 'devices.types.light' && Array.isArray(palette) && palette.length && palette.every((p) => p.type === 'white')) whiteOnly.add(o.name);
      }
      Object.values(o).forEach(walk);
    };
    walk(JSON.parse(r.text).data);
    // основной дом — где больше приборов; прибор из другого дома показываем под названием того дома
    const count = new Map();
    for (const v of found.values()) count.set(v.house, (count.get(v.house) || 0) + 1);
    const home = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const places = new Map([...found].map(([name, v]) => [name, v.house === home ? v.room : v.house]));
    yandexCache = { at: Date.now(), whiteOnly, places };
  } catch {
    // нет диагностики — оставляем прошлый ответ
  }
  return yandexCache;
}
// Названия комнат интеграция читает только при запуске: перезапускаем её, чтобы подтянуть переименования
async function reloadYandex(token) {
  const entry = await yandexEntry(token);
  if (!entry) return false;
  const r = await haFetch(token, `/api/config/config_entries/entry/${entry.entry_id}/reload`, { method: 'POST' });
  yandexCache = { ...yandexCache, at: 0 };
  scenarioCache = { ...scenarioCache, at: 0 };
  return r.status === 200;
}
setInterval(() => {
  const token = readHaToken();
  if (token) reloadYandex(token).catch(() => {});
}, 30 * 60 * 1000).unref();

// Сценарии из Яндекса (компонент ha/redline_scenarios); названия и список только оттуда
let scenarioCache = { at: 0, list: [] };
async function yandexScenarios(token) {
  if (Date.now() - scenarioCache.at < 10 * 60 * 1000) return scenarioCache.list;
  try {
    const r = await haFetch(token, '/api/redline_scenarios');
    if (r.status === 200) {
      scenarioCache = { at: Date.now(), list: JSON.parse(r.text).map((x) => ({ id: String(x.id), name: String(x.name), off: x.active === false })) };
    }
  } catch {
    // нет компонента или Яндекс не ответил — оставляем прошлый список
  }
  return scenarioCache.list;
}

// имя прибора для сущности: само имя или самое длинное имя, с которого она начинается
function placeOf(places, name) {
  const own = [...places.keys()].filter((n) => name === n || String(name || '').startsWith(n + ' ')).sort((a, b) => b.length - a.length)[0];
  return own ? places.get(own) : '';
}

function buildSmart(states, { whiteOnly, places } = { whiteOnly: new Set(), places: new Map() }) {
  const list = Array.isArray(states) ? states : [];
  const devices = [];
  let climate = {};
  const north = {};
  let tempSet = false;
  let humSet = false;
  for (const e of list) {
    if (!e || typeof e.entity_id !== 'string') continue;
    const domain = e.entity_id.split('.')[0];
    const attrs = e.attributes && typeof e.attributes === 'object' ? e.attributes : {};
    if (domain === 'sensor') {
      const dc = attrs.device_class;
      // «Север» — другой дом: его датчики идут отдельно и домашнюю «Комнату» не подменяют
      if (placeOf(places, attrs.friendly_name) === 'Север') {
        const v = Number(e.state);
        if (Number.isFinite(v) && (dc === 'temperature' || dc === 'humidity')) north[dc === 'temperature' ? 'temp' : 'hum'] = v;
        continue;
      }
      if (!tempSet && dc === 'temperature') {
        const v = Number(e.state);
        if (Number.isFinite(v)) {
          climate = { ...climate, temp: v, tempName: attrs.friendly_name || e.entity_id, room: placeOf(places, attrs.friendly_name) || undefined };
          tempSet = true;
        }
      }
      if (!humSet && dc === 'humidity') {
        const v = Number(e.state);
        if (Number.isFinite(v)) {
          climate = { ...climate, hum: v, humName: attrs.friendly_name || e.entity_id };
          humSet = true;
        }
      }
      continue;
    }
    if (!SMART_DOMAINS.has(domain) || SMART_HIDDEN_RE.test(e.entity_id)) continue;
    devices.push({
      id: e.entity_id,
      name: attrs.friendly_name || e.entity_id,
      domain,
      on: SMART_ON.has(e.state),
      state: String(e.state ?? ''),
      place: placeOf(places, attrs.friendly_name) || undefined,
      tv: attrs.device_class === 'tv',
      controls: withoutColor(smartControls(domain, attrs, SMART_ON.has(e.state)), whiteOnly.has(attrs.friendly_name)),
      options: domain === 'select' && Array.isArray(attrs.options) ? attrs.options : undefined,
      // пульт телевизора: сущность remote того же устройства (имя совпадает)
      remote: domain === 'media_player' && attrs.device_class === 'tv'
        ? list.find((r) => r.entity_id?.startsWith('remote.') && r.attributes?.friendly_name === attrs.friendly_name)?.entity_id
        : undefined,
    });
  }
  devices.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return { configured: true, devices, climate: { ...climate, north } };
}

const HOMESCREEN_PORT = Number(process.env.HOMESCREEN_PORT || 8799);
async function handleHomeScreen(req, res, pathname) {
  if (!['admin', 'home'].includes(String(req.headers['remote-user'] || '').trim())) { sendJson(res, 403, { error: 'нет доступа' }); return; }
  let body = '';
  if (pathname !== '/api/homescreen') {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.method !== 'POST' || req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let tv = '';
    try { tv = JSON.parse(await readBody(req, 1024)).tv; } catch {}
    if (tv !== 'kitchen' && tv !== 'bedroom') { sendJson(res, 400, { error: 'неизвестный телевизор' }); return; }
    body = JSON.stringify({ tv });
  } else if (req.method !== 'GET') { sendJson(res, 405, { error: 'только чтение' }); return; }
  const fail = () => { if (!res.headersSent) sendJson(res, 502, { error: 'Служба трансляции не отвечает' }); };
  const out = http.request({
    host: '127.0.0.1', port: HOMESCREEN_PORT, method: body ? 'POST' : 'GET', path: body ? pathname.slice('/api/homescreen'.length) : '/state',
    headers: body ? { 'x-home': '1', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
  }, (r) => {
    res.writeHead(r.statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    r.pipe(res);
  });
  out.setTimeout(8000, () => out.destroy(new Error('timeout')));
  out.on('error', fail);
  out.end(body);
}

// Розетка сервера мощность не отдаёт, поэтому ватт здесь нет
let cpuPrev = null;
function serverStats() {
  const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  let temp = null;
  for (let i = 0; i < 8; i++) {
    if (read(`/sys/class/thermal/thermal_zone${i}/type`).trim() !== 'x86_pkg_temp') continue;
    const v = Number(read(`/sys/class/thermal/thermal_zone${i}/temp`));
    if (v > 0) temp = Math.round(v / 1000);
  }
  // загрузка — доля занятого времени с прошлого запроса (первый раз — с включения)
  const t = read('/proc/stat').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  let cpu = null;
  if (t.length >= 5) {
    const total = t.reduce((a, b) => a + b, 0), idle = t[3] + t[4];
    const d = total - (cpuPrev?.total || 0);
    if (d > 0) cpu = Math.round(100 * (1 - (idle - (cpuPrev?.idle || 0)) / d));
    cpuPrev = { total, idle };
  }
  const meminfo = read('/proc/meminfo');
  const kb = (k) => Number(new RegExp('^' + k + ':\\s+(\\d+)', 'm').exec(meminfo)?.[1] || 0);
  const mem = kb('MemTotal') ? Math.round(100 * (1 - kb('MemAvailable') / kb('MemTotal'))) : null;
  let diskFree = null, diskTotal = null;
  try {
    const s = fs.statfsSync(path.dirname(process.env.STATE_FILE || '/data/home-state.json'));
    diskFree = Math.round(s.bavail * s.bsize / 1e9);
    diskTotal = Math.round(s.blocks * s.bsize / 1e9);
  } catch {}
  const uptime = Math.round(Number(read('/proc/uptime').split(' ')[0])) || null;
  // потребление — оценка с хоста (deploy/home-energy), розетка сервера мощность не сообщает
  return { temp, cpu, mem, diskFree, diskTotal, uptime, energy: readStats('energy') };
}

async function handleSmart(req, res, pathname) {
  // Доступ только для вошедшего пользователя (как RedHead)
  const user = String(req.headers['remote-user'] || '').trim();
  if (!user) { sendJson(res, 401, { error: 'нет входа' }); return; }

  const token = readHaToken();
  const isToggle = pathname === '/api/smart/toggle';

  if (isToggle) {
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    // CSRF-защита как у /api/redhead/water
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') {
      sendJson(res, 403, { error: 'запрещено' }); return;
    }
    let raw;
    try { raw = await readBody(req, 4096); } catch { sendJson(res, 413, { error: 'слишком большой запрос' }); return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { sendJson(res, 400, { error: 'неверный JSON' }); return; }
    const id = parsed && typeof parsed.id === 'string' ? parsed.id : '';
    if (!SMART_ID_RE.test(id)) { sendJson(res, 400, { error: 'неверный id устройства' }); return; }
    if (!token) { sendJson(res, 503, { error: 'Home Assistant не подключён' }); return; }
    try {
      const r = await haCommand(token, '/api/services/homeassistant/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: id }),
      });
      if (r.status >= 200 && r.status < 300) { sendJson(res, 200, { ok: true }); return; }
      // Пробрасываем статус ошибки HA, не раскрывая токен
      sendJson(res, r.status >= 400 && r.status < 600 ? r.status : 502, { error: 'ошибка Home Assistant' });
    } catch {
      sendJson(res, 502, { error: 'Home Assistant не отвечает' });
    }
    return;
  }

  // GET /api/smart
  if (pathname === '/api/smart/refresh') {
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    if (req.headers['x-home'] !== '1') { sendJson(res, 403, { error: 'запрещено' }); return; }
    if (!token) { sendJson(res, 503, { error: 'Home Assistant не подключён' }); return; }
    try {
      if (await reloadYandex(token)) sendJson(res, 200, { ok: true });
      else sendJson(res, 502, { error: 'не удалось обновить' });
    } catch {
      sendJson(res, 502, { error: 'Home Assistant не отвечает' });
    }
    return;
  }

  if (pathname === '/api/smart/scenario') {
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let body;
    try { body = JSON.parse(await readBody(req, 4096)); } catch { sendJson(res, 400, { error: 'неверный запрос' }); return; }
    const id = typeof body?.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(body.id) ? body.id : '';
    if (!id) { sendJson(res, 400, { error: 'неверный id сценария' }); return; }
    if (!token) { sendJson(res, 503, { error: 'Home Assistant не подключён' }); return; }
    try {
      const r = await haFetch(token, `/api/redline_scenarios/${id}/run`, { method: 'POST' });
      if (r.status === 200) sendJson(res, 200, { ok: true });
      else sendJson(res, 502, { error: 'Яндекс не запустил сценарий' });
    } catch {
      sendJson(res, 502, { error: 'Home Assistant не отвечает' });
    }
    return;
  }

  if (pathname === '/api/smart/set') {
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (req.headers['x-home'] !== '1' || ct !== 'application/json') { sendJson(res, 403, { error: 'запрещено' }); return; }
    let body;
    try { body = JSON.parse(await readBody(req, 4096)); } catch { sendJson(res, 400, { error: 'неверный запрос' }); return; }
    const id = typeof body?.id === 'string' ? body.id : '';
    const action = String(body?.action || '');
    const isKey = action === 'key' && /^remote\.[a-z0-9_]+$/.test(id) && TV_KEYS.has(body.value);
    if (!isKey && !/^(light|fan|humidifier|climate|cover|number|select|media_player)\.[a-z0-9_]+$/.test(id)) { sendJson(res, 400, { error: 'неверный id устройства' }); return; }
    if (!token) { sendJson(res, 503, { error: 'Home Assistant не подключён' }); return; }
    try {
      let call = isKey ? { service: 'remote/send_command', data: { entity_id: id, command: body.value } } : null;
      if (!call) {
        const s = await haFetch(token, '/api/states/' + id);
        if (s.status !== 200) { sendJson(res, 404, { error: 'нет такого устройства' }); return; }
        const current = JSON.parse(s.text);
        const white = (await yandexInfo(token)).whiteOnly.has(current.attributes?.friendly_name);
        call = smartAction(current, action, body.value, white);
      }
      if (!call) { sendJson(res, 400, { error: 'это устройство так не регулируется' }); return; }
      const r = await haCommand(token, '/api/services/' + call.service, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(call.data),
      });
      if (r.status >= 200 && r.status < 300) sendJson(res, 200, { ok: true });
      else sendJson(res, 502, { error: 'устройство не приняло команду' });
    } catch {
      sendJson(res, 502, { error: 'Home Assistant не отвечает' });
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
  if (!token) { sendJson(res, 200, { configured: false }); return; }
  try {
    const r = await haFetch(token, '/api/states');
    if (r.status < 200 || r.status >= 300) { sendJson(res, 502, { error: 'Home Assistant не отвечает' }); return; }
    let states;
    try { states = JSON.parse(r.text); } catch { sendJson(res, 502, { error: 'Home Assistant не отвечает' }); return; }
    sendJson(res, 200, { ...buildSmart(states, await yandexInfo(token)), scenarios: await yandexScenarios(token) });
  } catch {
    sendJson(res, 502, { error: 'Home Assistant не отвечает' });
  }
}

// ===== «Экран сервера»: вход в Guacamole (RDP к экрану дома) по Redline ID, без отдельных паролей =====
// Ключ JSON-входа Guacamole и учётка RDP лежат только на сервере (/run/secrets/screen.json, 0400) и в браузер не попадают:
// Home шифрует их одноразовым блоком (живёт 12 ч — чтобы вкладка могла переподключаться) и отправляет на /screen/?data=… (тот же сайт, тоже за Redline ID).
const SCREEN_SECRET_FILE = process.env.SCREEN_SECRET_FILE || '/run/secrets/screen.json';
const SCREEN_ALLOWED_USER = process.env.SCREEN_ALLOWED_USER || 'admin';
function screenData(user) {
  const cfg = JSON.parse(fs.readFileSync(SCREEN_SECRET_FILE, 'utf8'));
  const key = Buffer.from(cfg.jsonSecretKey, 'hex');
  const json = Buffer.from(JSON.stringify({
    username: user,
    // Срок жизни входа = сколько вкладка может переподключаться. При 60 с любой обрыв (телефон уснул, сменилась сеть)
    // заканчивался «Соединение не существует»: Guacamole отдаёт соединения из входа JSON только до его срока.
    // Ссылка по-прежнему открывается только на /screen/* за Redline ID и только для владельца.
    expires: Date.now() + 12 * 60 * 60 * 1000,
    connections: {
      // vnc: мост FreeRDP -> VNC (redline-screen-bridge); rdp: напрямую в GNOME Remote Desktop
      'home-screen': cfg.protocol === 'vnc' ? {
        protocol: 'vnc',
        parameters: {
          hostname: cfg.vncHost, port: String(cfg.vncPort || 5900), password: cfg.vncPass,
          ...(cfg.extraParams || {}),
        },
      } : {
        protocol: 'rdp',
        parameters: {
          hostname: cfg.rdpHost, port: String(cfg.rdpPort || 3389),
          username: cfg.rdpUser, password: cfg.rdpPass,
          security: 'any', 'ignore-cert': 'true', 'resize-method': 'display-update',
          ...(cfg.extraParams || {}),
        },
      },
    },
  }), 'utf8');
  const sig = crypto.createHmac('sha256', key).update(json).digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0));
  return Buffer.concat([cipher.update(Buffer.concat([sig, json])), cipher.final()]).toString('base64');
}
function handleScreen(req, res) {
  const user = String(req.headers['remote-user'] || '').trim();
  if (!user || user !== SCREEN_ALLOWED_USER) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Экран сервера доступен только владельцу'); return; }
  let data;
  try { data = screenData(user); } catch (e) { console.error('screen: config error', e && e.code); res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Экран сервера не настроен'); return; }
  console.log('screen: open by', user);
  res.writeHead(302, { Location: '/screen/?data=' + encodeURIComponent(data) + '#/client/aG9tZS1zY3JlZW4AYwBqc29u', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
}

function isOldIos(ua) {
  const s = String(ua || '');
  const m = s.match(/OS (\d+)[_](\d+)(?:[_](\d+))?/);
  if (!m) return false;
  // iPad/iPhone/iPod iOS < 13.4 (no ?. / ?? / modern CSS used by main page)
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < 13) return true;
  if (major === 13 && minor < 4) return true;
  return false;
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  // Ошибки страницы со старого iPad — в журнал контейнера (консоли там не открыть)
  if (req.method === 'POST' && pathname === '/api/client-error') {
    let body = '';
    req.on('data', (d) => { if (body.length < 2000) body += d; });
    req.on('end', () => { console.log('client-error', JSON.stringify(body.slice(0, 600))); res.writeHead(204); res.end(); });
    return;
  }
  if (req.method === 'GET' && pathname === '/lite') {
    res.writeHead(302, { Location: '/lite/', 'Cache-Control': 'no-store' }); res.end(); return;
  }
  // Старому iPad (iOS < 13.4) обычная страница не по силам — отдаём лёгкую
  if (req.method === 'GET' && (pathname === '/lite/' || ((pathname === '/' || pathname === '/index.html') && isOldIos(req.headers['user-agent'])))) {
    serveFile(res, STATIC_DIR, 'lite/index.html'); return;
  }
  if (pathname === '/api/redhead/quick' || pathname === '/api/redhead/quick/water' || pathname === '/api/redhead/quick/food') {
    redheadQuick(req, res, pathname);
    return;
  }
  if (pathname === '/api/redhead/dashboard' || pathname === '/api/redhead/water' || pathname === '/api/redhead/food' || pathname === '/api/redhead/action') {
    proxyRedhead(req, res, pathname);
    return;
  }
  if (pathname === '/api/me') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ user: String(req.headers['remote-user'] || '').trim() }));
    return;
  }
  if (pathname === '/api/screen/open') {
    handleScreen(req, res);
    return;
  }
  if (pathname === '/api/smart' || pathname === '/api/smart/toggle' || pathname === '/api/smart/set' || pathname === '/api/smart/refresh' || pathname === '/api/smart/scenario') {
    handleSmart(req, res, pathname);
    return;
  }
  if (pathname === '/api/camera' || pathname.startsWith('/api/camera/')) {
    handleCamera(req, res, pathname);
    return;
  }
  if (pathname === '/api/power/shutdown') {
    handlePowerShutdown(req, res);
    return;
  }
  // Экран домашнего компьютера на телевизоре: служба redline-tvscreen на этом же хосте, только 127.0.0.1
  if (pathname === '/api/homescreen' || pathname === '/api/homescreen/start' || pathname === '/api/homescreen/stop') {
    handleHomeScreen(req, res, pathname);
    return;
  }
  if (pathname === '/api/tvscreen/start' || pathname === '/api/tvscreen/session' || pathname === '/api/tvscreen/stop') {
    handleTvScreen(req, res, pathname);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  if (pathname === '/api/weather') { serveWeather(res); return; }
  // Показатели домашнего сервера для плитки: только числа, без процессов и адресов
  if (pathname === '/api/server-stats') {
    if (!['admin', 'home'].includes(String(req.headers['remote-user'] || '').trim())) { sendJson(res, 403, { error: 'нет доступа' }); return; }
    sendJson(res, 200, serverStats());
    return;
  }
  // Короткое состояние для лёгкой страницы: любому вошедшему, без адресов, журналов и кнопок
  if (pathname === '/api/monitor/summary') {
    if (!String(req.headers['remote-user'] || '').trim()) { sendJson(res, 401, { error: 'нет входа' }); return; }
    const { fornex, relay, vpn, sites } = buildMonitor().summary;
    const node = (n) => ({ ok: n.ok, ms: n.ms, cpu: n.stats?.cpu ?? null, mem: n.stats?.mem ?? null, disk: n.stats?.disk ?? null, uptime: n.stats?.uptime ?? null });
    // Понятные имена без адресов; Hysteria2 идёт по UDP — отдельной проверки нет, так и пишем (ok: null)
    const by = (k) => latest.checks.find((c) => c.key === k);
    const way = (name, k) => { const c = by(k); return { name, ok: c ? c.ok : null, ms: c?.ms ?? null }; };
    const ways = [
      way('Выход в интернет через VPN', 'vpnexit'),
      way('Через CDN Яндекса', 'cdn'),
      way('Через СПб (REALITY)', 'relay8443'),
      { name: 'Через СПб (Hysteria2)', ok: null, ms: null },
    ];
    const siteList = latest.checks.filter((c) => c.group === 'sites').map((c) => ({ name: c.title, ok: c.ok, ms: c.ms ?? null }));
    sendJson(res, 200, { fornex: node(fornex), relay: node(relay), vpn, sites, ways, siteList });
    return;
  }
  if (pathname === '/api/monitor') {
    if (notOwner(req)) { sendJson(res, 403, { error: 'только для владельца' }); return; }
    const body = JSON.stringify(buildMonitor());
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  } else if (pathname.startsWith('/b/')) {
    // /b/<отпечаток>/…: файлы текущей сборки — навсегда в кеш; со старым отпечатком — как обычно, со сверкой
    const m = /^\/b\/([a-f0-9]{10})(\/.*)$/.exec(pathname);
    if (!m) { res.writeHead(404); res.end('Not found'); return; }
    const cur = m[1] === BUILD, rest = m[2];
    if (rest === '/all.css' && cur && serveFast(res, 'css')) return;
    if (rest.startsWith('/ui/')) serveFile(res, UI_DIR, rest.slice(4), cur);
    else serveFile(res, STATIC_DIR, rest.slice(1), cur);
  } else if (pathname.startsWith('/ui/')) {
    serveFile(res, UI_DIR, pathname.slice(4));
  } else if ((pathname === '/' || pathname === '/index.html') && req.method === 'GET' && serveFast(res, 'html')) {
    return;
  } else {
    serveFile(res, STATIC_DIR, pathname === '/' ? 'index.html' : pathname.slice(1));
  }
});

server.listen(PORT, HOST, () => console.log(`redline-home on http://${HOST}:${PORT}`));

runChecks();
const timer = setInterval(runChecks, 60000);

function shutdown() {
  clearInterval(timer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
