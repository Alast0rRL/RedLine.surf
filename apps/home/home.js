/**
 * Redline Home — логика дашборда.
 * Данные: мониторинг, RedHead и умный дом с локального API.
 */

const TABS = document.querySelectorAll('.home-tab[role="tab"]');
const PANELS = document.querySelectorAll('.home-panel[role="tabpanel"]');
const CLOCK_TIME = document.getElementById('clockTime');
const CLOCK_DATE = document.getElementById('clockDate');
const STATUS_CARD = document.querySelector('[data-switch-tab="monitor"]');

// Телефон и узкое окно: переключатель вкладок — панель внизу экрана. В шапке он не может быть
// position: fixed (у шапки backdrop-filter, fixed прилипает к ней), поэтому переносим узел в body.
function initTabsDock() {
  const nav = document.querySelector('.home-tabs');
  if (!nav) return;
  const home = nav.parentElement, next = nav.nextSibling;
  const mq = matchMedia('(max-width: 1099px)');
  const place = () => {
    if (mq.matches) { if (nav.parentElement !== document.body) document.body.append(nav); nav.classList.add('home-tabs--dock'); }
    else { if (nav.parentElement !== home) home.insertBefore(nav, next); nav.classList.remove('home-tabs--dock'); }
    window.dispatchEvent(new Event('resize'));
  };
  place();
  mq.addEventListener('change', place);
}

function initTabs() {
  const saved = localStorage.getItem('home-tab') || 'main';
  activateTab(saved);

  TABS.forEach(tab => {
    tab.addEventListener('click', () => activateTab(tab.dataset.panel));
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateTab(tab.dataset.panel);
      }
    });
  });
}

function activateTab(panelId) {
  TABS.forEach(tab => {
    const selected = tab.dataset.panel === panelId;
    tab.setAttribute('aria-selected', selected);
    tab.tabIndex = selected ? 0 : -1;
  });
  PANELS.forEach(panel => {
    panel.hidden = panel.dataset.panel !== panelId;
  });
  localStorage.setItem('home-tab', panelId);
  // При открытии вкладки умного дома подгружаем устройства
  if (panelId === 'smart') loadSmart();
}

function updateClock() {
  const now = new Date();
  CLOCK_TIME.textContent = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', hour12: false });
  CLOCK_DATE.textContent = now.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' }).replace(/^\w/, c => c.toUpperCase());
}

function initClock() {
  updateClock();
  setInterval(updateClock, 10000);
}

function initStatusCard() {
  // Карточки-ссылки на вкладки: «Мониторинг» → monitor, «В комнате» → smart (мышь, Enter, пробел)
  for (const card of document.querySelectorAll('[data-switch-tab]')) {
    const go = () => activateTab(card.dataset.switchTab);
    card.addEventListener('click', go);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    card.style.cursor = 'pointer';
  }
}

// ===== Погода: Open-Meteo, 3 города одним запросом, без ключа =====
function fmtTemp(t) {
  const r = Math.round(t);
  return (r < 0 ? '\u2212' : r > 0 ? '+' : '') + Math.abs(r) + '\u00B0';
}

function weatherText(code) {
  if (code === 0) return 'Ясно';
  if (code >= 1 && code <= 3) return 'Облачно';
  if (code === 45 || code === 48) return 'Туман';
  if (code >= 51 && code <= 57) return 'Морось';
  if (code >= 61 && code <= 67) return 'Дождь';
  if (code >= 71 && code <= 77) return 'Снег';
  if (code >= 80 && code <= 82) return 'Ливень';
  if (code === 85 || code === 86) return 'Снегопад';
  if (code >= 95 && code <= 99) return 'Гроза';
  return 'Облачно';
}

function weatherIcon(code) {
  if (code === 0) return '\u2600';
  if (code >= 1 && code <= 3) return '\u2601';
  if (code === 45 || code === 48) return '\uD83C\uDF2B';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return '\uD83C\uDF27';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '\u2744';
  if (code >= 95 && code <= 99) return '\u26C8';
  return '\u2601';
}

// Значки погоды одного стиля (линии 2px, 18×18) вместо эмодзи
const WX_SVG = {
  sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  cloud: '<path d="M7 18h10a4 4 0 0 0 .4-8 5.5 5.5 0 0 0-10.6 1.2A3.5 3.5 0 0 0 7 18z"/>',
  rain: '<path d="M7 15h10a4 4 0 0 0 .4-8 5.5 5.5 0 0 0-10.6 1.2A3.5 3.5 0 0 0 7 15z"/><path d="M9 18l-1 3M13 18l-1 3M17 18l-1 3"/>',
  snow: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/><path d="M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5"/>',
  fog: '<path d="M4 9h16M3 13h18M5 17h14"/>',
  storm: '<path d="M7 14h10a4 4 0 0 0 .4-8 5.5 5.5 0 0 0-10.6 1.2A3.5 3.5 0 0 0 7 14z"/><path d="M12.5 15 10 19h4l-2.5 4"/>',
};
function weatherKind(code, night) {
  if (code === 0) return night ? 'moon' : 'sun';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'storm';
  return 'cloud';
}
function weatherSvg(code, night) {
  return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + WX_SVG[weatherKind(code, night)] + '</svg>';
}

function renderCity(box, d) {
  const cur = d.current;
  box.querySelector('.home-weather__temp').textContent = fmtTemp(cur.temperature_2m);
  box.querySelector('.home-weather__desc').textContent =
    weatherText(cur.weather_code) + ', ' + Math.round(cur.wind_speed_10m) + ' м/с';
  // День и ночь: ближайший светлый отрезок (макс. температура) и ближайшая ночь (мин.) — без почасовой росписи
  const H = d.hourly;
  const times = H.time;
  let start = times.findIndex(t => t >= cur.time.slice(0, 13));
  if (start < 0) start = 0;
  const span = (day) => {
    let i = start;
    while (i < times.length && !!H.is_day[i] !== day) i++;
    const idx = [];
    while (i < times.length && !!H.is_day[i] === day) idx.push(i++);
    return idx;
  };
  const parts = [span(true), span(false)];
  const hours = box.querySelectorAll('.home-weather__hour');
  parts.forEach((idx, k) => {
    const el = hours[k];
    if (!el) return;
    el.classList.toggle('is-empty', !idx.length);
    if (!idx.length) { el.querySelector('.home-weather__hour-temp').textContent = 'нет данных'; el.querySelector('.home-weather__hour-icon').innerHTML = ''; return; }
    const temps = idx.map(i => H.temperature_2m[i]);
    const t = k === 0 ? Math.max(...temps) : Math.min(...temps);
    const codes = idx.map(i => H.weather_code[i]);
    const code = codes.sort((x, y) => codes.filter(c => c === y).length - codes.filter(c => c === x).length)[0];
    el.querySelector('.home-weather__hour-temp').textContent = fmtTemp(t);
    const ic = el.querySelector('.home-weather__hour-icon');
    ic.innerHTML = weatherSvg(code, k === 1);
    ic.title = weatherText(code);
  });
}

async function updateWeather() {
  try {
    const res = await fetch('/api/weather');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const list = Array.isArray(data) ? data : [data];
    document.querySelectorAll('.home-weather__city').forEach((box, i) => {
      try { if (list[i]) renderCity(box, list[i]); } catch (e) { console.error('Погода: город', i, e); }
    });
  } catch (err) {
    console.error('Погода: не удалось загрузить', err);
  }
  // Где прогноз так и не пришёл — понятная подпись вместо «…» и пустых значков
  document.querySelectorAll('.home-weather__hour').forEach((el) => {
    const t = el.querySelector('.home-weather__hour-temp');
    if (t.textContent === '…') { t.textContent = 'нет данных'; el.classList.add('is-empty'); }
  });
  document.querySelectorAll('.home-weather__city').forEach((box) => {
    const t = box.querySelector('.home-weather__temp');
    if (t.textContent === '…') { t.textContent = '—'; box.querySelector('.home-weather__desc').textContent = 'прогноз недоступен'; }
  });
}

function initWeather() {
  updateWeather();
  setInterval(updateWeather, 15 * 60 * 1000);
}

// ===== Мониторинг: реальные данные с /api/monitor =====
const OK_COLOR = '#22c55e';
const BAD_COLOR = '#ef4444';

function mkEl(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

function mkDot(ok) {
  const d = mkEl('span', null, 'home-status__dot');
  d.style.background = ok ? OK_COLOR : BAD_COLOR;
  return d;
}

// Строка таблицы «Мониторинг» на главной: точка и название | состояние | число (пинг или «N из M»).
// Сбой — строка выделена и поднимается наверх (CSS order).
function setSummary(key, ok, state, value) {
  const li = document.querySelector('[data-sum="' + key + '"]');
  if (!li) return;
  li.querySelector('.home-status__dot').style.background = ok ? OK_COLOR : BAD_COLOR;
  li.querySelector('.home-status__state').textContent = state;
  li.querySelector('.home-status__value').textContent = value || '—';
  li.classList.toggle('is-bad', !ok);
}

function renderList(ul, rows) {
  ul.replaceChildren(...rows);
}

// Формат скорости: байты/с -> «N Б/с», «N КБ/с» или «N МБ/с»
function fmtRate(b) {
  const v = Math.max(0, Number(b) || 0);
  if (v >= 1048576) return (v / 1048576).toFixed(1) + ' МБ/с';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' КБ/с';
  return Math.round(v) + ' Б/с';
}

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return 'работает ' + d + ' дн' + (h > 0 ? ' ' + h + ' ч' : '');
  if (h > 0) return 'работает ' + h + ' ч' + (m > 0 ? ' ' + m + ' мин' : '');
  return 'работает ' + m + ' мин';
}

function monBarColor(pct) {
  const n = Math.max(0, Math.min(100, Number(pct) || 0));
  if (n >= 90) return '#ef4444';
  if (n >= 70) return '#f5b942';
  return 'var(--home-ok, #22c55e)';
}

function monSetServer(k, summary) {
  const x = (summary && summary[k]) || {};
  const ok = !!x.ok;
  const b = document.querySelector('[data-badge="' + k + '"]');
  if (b) {
    b.textContent = ok ? 'в сети' : 'нет связи';
    b.classList.toggle('is-ok', ok);
    b.classList.toggle('is-bad', !ok);
  }
  const p = document.querySelector('[data-ping="' + k + '"]');
  if (p) p.textContent = 'Пинг ' + (x.ms != null ? x.ms + ' мс' : '—');

  const card = document.getElementById('monServer-' + k);
  if (!card) return;
  const note = card.querySelector('[data-note="' + k + '"]');
  const traffic = card.querySelector('[data-traffic="' + k + '"]');
  const extra = card.querySelector('[data-extra="' + k + '"]');
  const metrics = card.querySelectorAll('.home-mon-metric');
  const stats = x.stats;
  const fresh = stats && typeof stats.age === 'number' && stats.age < 300;
  const clamp = (n) => Math.max(0, Math.min(100, Number(n) || 0));

  const setMetric = (name, pct) => {
    const row = card.querySelector('[data-metric="' + name + '"]');
    if (!row) return;
    const val = row.querySelector('.home-mon-metric__value');
    const fill = row.querySelector('.home-mon-bar__fill');
    const v = clamp(pct);
    if (val) val.textContent = Math.round(v) + ' %';
    if (fill) { fill.style.width = v + '%'; fill.style.background = monBarColor(v); }
  };

  if (fresh) {
    metrics.forEach((r) => { r.hidden = false; });
    setMetric('cpu', stats.cpu);
    setMetric('mem', stats.mem);
    setMetric('disk', stats.disk);
    if (traffic) traffic.textContent = '↓ ' + fmtRate(stats.rx) + ' ↑ ' + fmtRate(stats.tx);
    const parts = [];
    if (stats.uptime != null) parts.push(fmtUptime(stats.uptime));
    if (stats.load != null && stats.load !== '') parts.push('нагрузка ' + stats.load);
    if (extra) extra.textContent = parts.join(' · ');
    if (note) { note.hidden = true; note.textContent = ''; }
  } else {
    metrics.forEach((r) => {
      r.hidden = true;
      const val = r.querySelector('.home-mon-metric__value');
      const fill = r.querySelector('.home-mon-bar__fill');
      if (val) val.textContent = '—';
      if (fill) { fill.style.width = '0%'; fill.style.background = monBarColor(0); }
    });
    if (traffic) traffic.textContent = '';
    if (extra) extra.textContent = '';
    if (note) { note.hidden = false; note.textContent = 'нет данных о нагрузке'; }
  }
}

// ---------- Диски хоума (deploy/home-disks) ----------
const DISK_NAMES = [[/SA400/i, 'Kingston A400'], [/SSDSC2KW/i, 'Intel 545s'], [/^KINGSTON\s*/i, 'Kingston '], [/^INTEL\s*/i, 'Intel ']];
function diskName(model) {
  for (const [re, name] of DISK_NAMES) if (re.test(model)) return name.endsWith(' ') ? name + model.replace(re, '') : name;
  return model;
}
const gb = (b) => Math.round(b / 1e9);
const VERDICT = { ok: 'здоров', watch: 'следить', bad: 'менять' };
const fmtBytes = (b) => (b >= 1e12 ? (b / 1e12).toFixed(1).replace('.', ',') + ' ТБ' : Math.round(b / 1e9) + ' ГБ');
const fmtDay = (t) => new Date(t * 1000).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
// Возвращает плохие подключённые диски для сводки ({ title, detail }); диск без разделов («можно вынимать») аварией не считается
function renderDisks(data) {
  const list = document.getElementById('disksList');
  const badge = document.getElementById('monDisksBadge');
  const disks = (data && Array.isArray(data.disks)) ? data.disks : null;
  const stale = !disks || (data.age != null && data.age > 7200);
  const bad = [];
  if (!list) return bad;
  if (!disks) {
    renderList(list, [mkEl('li', 'Нет данных о дисках', 'home-mon-empty')]);
    if (badge) { badge.textContent = '—'; badge.className = 'home-mon-badge home-mon-badge--muted'; }
    return bad;
  }
  let okCount = 0, used = 0;
  renderList(list, disks.map((d) => {
    const inUse = Array.isArray(d.parts) && d.parts.length > 0;
    const v = VERDICT[d.verdict] ? d.verdict : 'ok';
    if (inUse) { used++; if (v === 'ok') okCount++; if (v === 'bad') bad.push({ title: 'Диск ' + diskName(d.model || d.dev), detail: d.reason || 'менять' }); }

    const li = mkEl('li', null, 'home-disk is-' + v + (inUse ? '' : ' is-spare'));
    const head = mkEl('div', null, 'home-disk__head');
    head.append(mkEl('span', diskName(d.model || d.dev) + ' · ' + gb(d.size) + ' ГБ', 'home-disk__name'), mkEl('span', VERDICT[v], 'home-disk__verdict'));
    li.append(head, mkEl('div', d.reason || '', 'home-disk__reason'));
    // Главные числа крупно: ресурс записи и скорость по последнему замеру
    const bn = d.bench || {};
    const big = mkEl('div', null, 'home-disk__big');
    const stat = (label, value, unit) => {
      const b = mkEl('div', null, 'home-disk__stat');
      const v = mkEl('div', value == null ? '—' : String(value), 'home-disk__stat-value');
      if (value != null && unit) v.append(mkEl('span', unit, 'home-disk__stat-unit'));
      b.append(v, mkEl('div', label, 'home-disk__stat-label'));
      return b;
    };
    big.append(stat('ресурс записи', d.life, '%'), stat('чтение', bn.read_mbs, ' МБ/с'),
      bn.write_mbs ? stat('запись', bn.write_mbs, ' МБ/с') : stat('запись', null));
    if (!bn.write_mbs && bn.write_skip) big.lastChild.querySelector('.home-disk__stat-label').textContent = 'запись: не проверяем, ' + bn.write_skip;
    li.append(big);

    const rows = [];
    if (d.written != null) rows.push(['Всего записано', fmtBytes(d.written)]);
    rows.push(['Переназначенные сектора', String(d.reallocated ?? '—')]);
    rows.push(['Нечитаемые сектора', String((d.pending ?? 0) + (d.uncorrect ?? 0))]);
    rows.push(['Ошибки связи', String(d.crc ?? '—')]);
    const st = d.selftest;
    rows.push(['Самопроверка SMART', st ? (st.passed === false ? 'не пройдена' : (/progress/i.test(st.text) ? 'идёт' : 'пройдена')) + ', ' + fmtDay(st.at) : 'ещё не было']);
    rows.push(['Замер скорости', bn.tested_at ? fmtDay(bn.tested_at) + ', раз в неделю' : 'ещё не было']);
    if (d.temp != null && d.temp >= 55) rows.push(['Температура', d.temp + '°']);
    if (inUse) d.parts.forEach((p) => rows.push([p.mount === '/' ? 'Место (система)' : 'Место ' + p.mount, 'свободно ' + gb(p.size - p.used) + ' из ' + gb(p.size) + ' ГБ']));
    else rows.push(['Место', 'не используется, можно вынимать']);
    if (d.hours != null) rows.push(['Наработка', Math.round(d.hours / 24) + ' дн']);

    const dl = mkEl('dl', null, 'home-disk__facts');
    rows.forEach(([k, val]) => dl.append(mkEl('dt', k), mkEl('dd', val)));
    li.append(dl);
    return li;
  }));
  if (badge) {
    badge.textContent = stale ? 'устарело' : (okCount + '/' + used);
    badge.className = 'home-mon-badge' + (stale ? ' home-mon-badge--muted' : (bad.length ? ' is-bad' : (okCount < used ? ' is-warn' : ' is-ok')));
  }
  return stale ? [] : bad;
}

function renderMonitor(d) {
  const s = d.summary || {};
  const checks = d.checks || [];

  // Главная вкладка: сводка (не менять формат)
  const srvSummary = (k) => {
    const x = s[k] || {};
    const ok = !!x.ok;
    setSummary(k, ok, ok ? 'онлайн' : 'недоступен', x.ms != null ? x.ms + ' мс' : '—');
  };
  srvSummary('fornex');
  srvSummary('relay');
  const v = s.vpn || {};
  setSummary('vpn', v.up === v.total, v.up === v.total ? 'работает' : 'сбой', v.up + ' из ' + v.total);
  const st = s.sites || {};
  setSummary('sites', st.up === st.total, st.up === st.total ? 'работают' : 'сбой', st.up + ' из ' + st.total);
  // сбойные строки — наверх, остальные в обычном порядке
  const sumList = document.querySelector('.home-status--table');
  if (sumList) {
    const ORDER = ['fornex', 'relay', 'vpn', 'sites'];
    const rows = [...sumList.children].sort((a, b) =>
      (b.classList.contains('is-bad') - a.classList.contains('is-bad')) || (ORDER.indexOf(a.dataset.sum) - ORDER.indexOf(b.dataset.sum)));
    if (rows.some((r, i) => sumList.children[i] !== r)) sumList.replaceChildren(...rows);
  }

  // Диски хоума — до сводки: плохой диск тоже считается проблемой
  const diskBad = renderDisks(s.disks);

  // Сводка мониторинга
  const failed = checks.filter((c) => !c.ok).concat(diskBad);
  const overallDot = document.getElementById('monOverallDot');
  const overallText = document.getElementById('monOverallText');
  const problems = document.getElementById('monProblems');
  if (overallDot) overallDot.className = 'home-mon-dot ' + (failed.length ? 'is-bad' : 'is-ok');
  if (overallText) overallText.textContent = failed.length ? 'Проблем: ' + failed.length : 'Всё работает';
  if (problems) {
    problems.replaceChildren();
    failed.forEach((c) => {
      const line = mkEl('div', null, 'home-mon-problem');
      line.append(mkEl('span', c.title + (c.detail ? ':' : ''), 'home-mon-problem__title'));
      if (c.detail) line.append(mkEl('span', ' ' + c.detail, 'home-mon-problem__detail'));
      problems.append(line);
    });
  }
  const counts = document.getElementById('monCounts');
  if (counts) counts.textContent = 'Сайты ' + (st.up ?? '—') + '/' + (st.total ?? '—') + ' · VPN ' + (v.up ?? '—') + '/' + (v.total ?? '—');

  // Серверы
  monSetServer('fornex', s);
  monSetServer('relay', s);

  // VPN
  const vpnBadge = document.getElementById('monVpnBadge');
  if (vpnBadge) {
    const vpnOk = v.total > 0 && v.up === v.total;
    vpnBadge.textContent = (v.up ?? '—') + '/' + (v.total ?? '—');
    vpnBadge.classList.toggle('is-ok', vpnOk);
    vpnBadge.classList.toggle('is-bad', !vpnOk && v.total > 0);
  }
  renderList(document.getElementById('vpnList'), checks.filter(c => c.group === 'vpn').map((c) => {
    const li = mkEl('li', null, 'home-mon-row' + (c.ok ? '' : ' is-bad'));
    const top = mkEl('div', null, 'home-mon-row__top');
    top.append(mkEl('span', null, 'home-mon-dot ' + (c.ok ? 'is-ok' : 'is-bad')), mkEl('span', c.title, 'home-mon-row__title'));
    top.append(mkEl('span', c.ms != null ? c.ms + ' мс' : (c.ok ? '' : '—'), 'home-mon-row__meta'));
    li.append(top);
    if (!c.ok && c.detail) li.append(mkEl('div', c.detail, 'home-mon-row__detail'));
    return li;
  }));

  // Сайты и сервисы (сначала проблемные)
  const siteChecks = checks.filter(c => c.group === 'sites').slice().sort((a, b) => Number(a.ok) - Number(b.ok));
  renderList(document.getElementById('sitesList'), siteChecks.map((c) => {
    const li = mkEl('li', null, 'home-mon-site' + (c.ok ? '' : ' is-bad'));
    const dot = mkEl('span', null, 'home-mon-dot ' + (c.ok ? 'is-ok' : 'is-bad'));
    const body = mkEl('div', null, 'home-mon-site__body');
    body.append(mkEl('div', c.title, 'home-mon-site__title'));
    if (!c.ok && c.detail) body.append(mkEl('div', c.detail, 'home-mon-site__detail'));
    const right = c.ms != null ? c.ms + ' мс' : (!c.ok && c.detail ? '' : (c.detail || ''));
    const meta = mkEl('div', right, 'home-mon-site__meta');
    li.append(dot, body, meta);
    return li;
  }));

  // События
  const ev = d.events || [];
  renderList(document.getElementById('eventsList'), ev.length ? ev.map((e) => {
    const li = mkEl('li', null, 'home-mon-event');
    li.append(mkEl('span', null, 'home-mon-dot ' + (e.ok ? 'is-ok' : 'is-bad')));
    li.append(mkEl('time', e.time || '', 'home-mon-event__time'));
    const text = e.title + (e.ok ? ' восстановлено' : ' упало') + (e.detail ? ' · ' + e.detail : '');
    li.append(mkEl('span', text, 'home-mon-event__text'));
    return li;
  }) : [mkEl('li', 'Событий нет', 'home-mon-empty')]);

  if (d.updated) {
    const t = new Date(d.updated);
    if (!isNaN(t)) {
      const stamp = 'обновлено ' + t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', hour12: false });
      const el = document.getElementById('monUpdated');
      if (el) el.textContent = stamp;
    }
  }
}

// Мониторинг на главной, как на iPad: пинг Fornex и Relay в заголовке, ниже две колонки — сайты и VPN.
// Сбои сверху; что не влезло по высоте — «ещё N».
const MON_SHORT = {
  'Сайт Minecraft': 'Minecraft', 'Obsidian LiveSync': 'Obsidian', 'Выход в интернет через VPN': 'Выход VPN',
  'Через CDN Яндекса': 'CDN Яндекса', 'Через СПб (REALITY)': 'СПб REALITY', 'Через СПб (Hysteria2)': 'СПб Hysteria',
};
let monMiniData = null;
function renderMonMini() {
  const d = monMiniData;
  const nodes = document.getElementById('monNodes');
  if (!d || !nodes) return;
  nodes.replaceChildren(...[['Fornex', d.fornex], ['Relay', d.relay]].map(([name, n]) => {
    const s = mkEl('span', name + ' ' + (n && n.ok ? (n.ms == null ? '' : n.ms + ' мс') : 'нет связи'), 'home-mon2__node' + (n && n.ok ? '' : ' is-bad'));
    return s;
  }));
  const fill = (ul, items) => {
    const rank = (x) => (x.ok === false ? 0 : x.ok === null ? 2 : 1);
    const sorted = items.map((x, i) => [x, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((a) => a[0]);
    const row = (x) => {
      const li = mkEl('li', null, 'home-mon2__row' + (x.ok === false ? ' is-bad' : x.ok === null ? ' is-off' : ''));
      li.append(mkEl('span', MON_SHORT[x.name] || x.name, 'home-mon2__name'),
        mkEl('span', x.ok === null ? 'UDP' : !x.ok ? 'сбой' : x.ms == null ? 'есть' : x.ms + ' мс', 'home-mon2__val'));
      return li;
    };
    ul.replaceChildren(...sorted.map(row));
    let hidden = 0;
    if (!ul.clientHeight) return; // вкладка скрыта — обрежем, когда её откроют
    while (ul.children.length > 1 && ul.scrollHeight > ul.clientHeight + 1) {
      if (ul.lastElementChild.classList.contains('home-mon2__more')) ul.lastElementChild.remove();
      ul.lastElementChild.remove();
      hidden += 1;
      ul.append(mkEl('li', 'ещё ' + hidden, 'home-mon2__more'));
    }
  };
  fill(document.getElementById('monMiniSites'), d.siteList || []);
  fill(document.getElementById('monMiniVpn'), d.ways || []);
}
async function updateMonMini() {
  try {
    const res = await fetch('/api/monitor/summary', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    monMiniData = await res.json();
    renderMonMini();
  } catch { /* остаётся прошлое */ }
}
window.addEventListener('resize', () => renderMonMini());
// высота блока меняется после загрузки соседей — перерисовываем, чтобы «ещё N» считалось по настоящей высоте
let monMiniH = 0;
if (window.ResizeObserver && document.getElementById('monMini')) new ResizeObserver(([e]) => {
  const h = Math.round(e.contentRect.height);
  if (h !== monMiniH) { monMiniH = h; renderMonMini(); }
}).observe(document.getElementById('monMini'));
document.addEventListener('click', (e) => { if (e.target.closest('.home-tab')) setTimeout(renderMonMini, 60); });

async function updateMonitor() {
  updateMonMini();
  const err = document.getElementById('statusErr');
  try {
    const res = await fetch('/api/monitor', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    renderMonitor(await res.json());
    if (err) err.hidden = true;
  } catch (e) {
    // Оставляем последние данные, показываем пометку
    if (err) err.hidden = false;
  }
}

function initMonitor() {
  updateMonitor();
  setInterval(updateMonitor, 30000);
}

// ===== Умный дом: устройства из Home Assistant =====
let smartTimer = null;
let smartLoading = false;
// ошибка команды показывается на плитке своего прибора, остальные не трогает
const smartErrors = new Map();
function failSmart(id, text) {
  smartErrors.set(id, { text: text || 'Не ответил', until: Date.now() + 30000 });
  setTimeout(() => loadSmart(true), 1500);
}

function smartStateText(dev) {
  if (dev && smartErrors.has(dev.id) && smartErrors.get(dev.id).until > Date.now()) return smartErrors.get(dev.id).text;
  // телевизор в режиме ожидания отключает сеть: это не поломка, но разбудить его по сети нечем
  if (dev && dev.state === 'unavailable') return dev.tv ? 'Выключен · включите пультом' : 'Не в сети';
  if (dev && dev.on) return 'Включено';
  return 'Выключено';
}

function smartRoomKey(id) {
  const raw = String(id || '').split('.')[1] || '';
  return raw.split('_')[0] || 'other';
}

function smartRoomName(key) {
  const map = { komnata: 'Комната', kukhnia: 'Кухня', spalnia: 'Спальня', gostinaia: 'Гостиная', vannaya: 'Ванная', koridor: 'Коридор' };
  if (map[key]) return map[key];
  const s = String(key || 'Другое').replace(/[_-]+/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Другое';
}

function smartDeviceIcon(dev) {
  const domain = dev && dev.domain;
  const name = String((dev && dev.name) || '').toLowerCase();
  const ico = (d) => '<svg class="home-smart-tile__svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  if (domain === 'media_player') return ico('<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>');
  if (domain === 'fan') return ico('<circle cx="12" cy="12" r="2"/><path d="M12 10c0-4 1-7 4-7s2 5-2 7.5M14 12c4 0 7 1 7 4s-5 2-7.5-2M12 14c0 4-1 7-4 7s-2-5 2-7.5M10 12c-4 0-7-1-7-4s5-2 7.5 2"/>');
  if (domain === 'light') return ico('<path d="M9 21h6"/><path d="M10 17h4v4h-4z"/><path d="M12 3a7 7 0 0 0-4 12.7V17h8v-1.3A7 7 0 0 0 12 3z"/>');
  if (domain === 'humidifier') return ico('<path d="M12 3s-6 6.4-6 10a6 6 0 0 0 12 0c0-3.6-6-10-6-10z"/><path d="M9 14c.4 1.6 1.6 2.6 3 3"/>');
  if (name.includes('сервер')) return ico('<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01M12 7h5M12 17h5"/>');
  if (name.includes('кофевар') || name.includes('кофе')) return ico('<path d="M18 8h1a3 3 0 0 1 0 6h-1"/><path d="M3 8h15v5a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5V8z"/><path d="M7 3v2M11 3v2M15 3v2"/>');
  return ico('<path d="M12 2v6"/><path d="M8 7l4 4 4-4"/><rect x="7" y="11" width="10" height="10" rx="2"/><path d="M10 15h4"/>');
}

function setSmartMessage(text, opts) {
  const box = document.getElementById('smartStatus');
  if (!box) return;
  box.replaceChildren();
  box.hidden = false;
  box.className = 'home-smart__status' + (opts && opts.error ? ' is-error' : '');
  const p = mkEl('p', text, 'home-smart__status-text');
  box.append(p);
  if (opts && opts.linkHref) {
    const a = mkEl('a', opts.linkText || opts.linkHref, 'home-smart__link');
    a.href = opts.linkHref;
    a.target = '_blank';
    a.rel = 'noopener';
    box.append(a);
  }
}

function clearSmartMessage() {
  const box = document.getElementById('smartStatus');
  if (!box) return;
  box.hidden = true;
  box.replaceChildren();
}

function smartHumWord(h) {
  const n = Number(h);
  if (!Number.isFinite(n)) return '';
  if (n < 30) return 'сухо';
  if (n > 60) return 'влажно';
  return 'норма';
}

function smartTempWord(t) {
  const n = Number(t);
  if (!Number.isFinite(n)) return '';
  if (n < 19) return 'прохладно';
  if (n > 26) return 'жарко';
  return 'норма';
}

function renderSmartClimate(climate) {
  const tempEl = document.getElementById('smartTemp');
  const humEl = document.getElementById('smartHum');
  const noteEl = document.getElementById('smartHumNote');
  if (!tempEl || !humEl) return;
  const hasTemp = climate && Number.isFinite(Number(climate.temp));
  const hasHum = climate && Number.isFinite(Number(climate.hum));
  tempEl.textContent = hasTemp ? (Math.round(Number(climate.temp)) + '°') : 'нет данных';
  humEl.textContent = hasHum ? (Math.round(Number(climate.hum)) + '%') : 'нет данных';
  tempEl.classList.toggle('is-muted', !hasTemp);
  humEl.classList.toggle('is-muted', !hasHum);
  // у обоих показателей одинаково: число, подпись и оценка
  const setNote = (el, has, word) => {
    if (!el) return;
    el.textContent = has ? word : 'нет данных';
    el.dataset.level = has ? (word === 'норма' ? 'ok' : 'warn') : 'none';
  };
  setNote(noteEl, hasHum, hasHum ? smartHumWord(climate.hum) : '');
  setNote(document.getElementById('smartTempNote'), hasTemp, hasTemp ? smartTempWord(climate.temp) : '');
  // Север — второй дом: тот же вид, датчика пока может не быть
  const n = (climate && climate.north) || {};
  const nt = Number.isFinite(Number(n.temp)), nh = Number.isFinite(Number(n.hum));
  const ntEl = document.getElementById('smartNorthTemp'), nhEl = document.getElementById('smartNorthHum');
  if (ntEl) { ntEl.textContent = nt ? Math.round(Number(n.temp)) + '°' : '—'; ntEl.classList.toggle('is-muted', !nt); }
  if (nhEl) { nhEl.textContent = nh ? Math.round(Number(n.hum)) + '%' : '—'; nhEl.classList.toggle('is-muted', !nh); }
  setNote(document.getElementById('smartNorthTempNote'), nt, nt ? smartTempWord(n.temp) : '');
  setNote(document.getElementById('smartNorthHumNote'), nh, nh ? smartHumWord(n.hum) : '');
  for (const id of ['smartNorthTempNote', 'smartNorthHumNote']) { const el = document.getElementById(id); if (el && el.dataset.level === 'none') el.textContent = 'нет датчика'; }
}

function groupSmartDevices(devices) {
  const byName = new Map();
  devices.forEach((d) => byName.set(d.name || d.id, d));
  const childIds = new Set();
  const childrenByParent = new Map();
  devices.forEach((d) => {
    const name = d.name || '';
    let best = null;
    devices.forEach((p) => {
      if (p === d) return;
      const pn = p.name || '';
      if (pn && name.startsWith(pn + ' ') && (!best || pn.length > (best.name || '').length)) best = p;
    });
    if (best) {
      childIds.add(d.id);
      const list = childrenByParent.get(best.id) || [];
      list.push(d);
      childrenByParent.set(best.id, list);
    }
  });
  const rooms = new Map();
  devices.forEach((d) => {
    if (childIds.has(d.id)) return;
    // комната из названия («Телевизор на кухне»), иначе из id сущности
    const key = d.place ? d.place : /кухн/i.test(d.name || '') ? 'kukhnia' : /спальн/i.test(d.name || '') ? 'spalnia' : smartRoomKey(d.id);
    const title = smartRoomName(key);
    if (!rooms.has(title)) rooms.set(title, { key, name: title, items: [] });
    rooms.get(title).items.push({ dev: d, children: childrenByParent.get(d.id) || [] });
  });
  return Array.from(rooms.values());
}

async function toggleSmartDevice(dev, control, onDone) {
  if (!dev || dev.state === 'unavailable') return;
  if (control.getAttribute('aria-busy') === 'true') return;
  const prevOn = !!dev.on;
  const prevState = dev.state;
  control.setAttribute('aria-busy', 'true');
  control.classList.add('is-busy');
  dev.on = !prevOn;
  dev.state = dev.on ? 'on' : 'off';
  if (onDone) onDone();
  try {
    const res = await fetch('/api/smart/toggle', {
      method: 'POST',
      headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: dev.id }),
    });
    if (!res.ok) {
      let msg = 'Не удалось переключить устройство';
      try { const data = await res.json(); if (data && data.error) msg = data.error; } catch {}
      throw new Error(msg);
    }
    // Яндекс подтверждает новое состояние через 2–3 с: до этого не перерисовываем, чтобы плитка не прыгала назад
    holdSmart();
  } catch (e) {
    dev.on = prevOn;
    dev.state = prevState;
    failSmart(dev.id);
    if (onDone) onDone();
  } finally {
    control.removeAttribute('aria-busy');
    control.classList.remove('is-busy');
  }
}

const SMART_WORDS = {
  auto: 'Авто', low: 'Низкая', medium: 'Средняя', high: 'Высокая',
  americano: 'Американо', double_espresso: 'Двойной эспрессо', cappuccino: 'Капучино', espresso: 'Эспрессо',
};
const smartWord = (v) => SMART_WORDS[v] || v;

async function setSmart(id, action, value, tileId = id) {
  try {
    const res = await fetch('/api/smart/set', {
      method: 'POST',
      headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action, value }),
    });
    if (!res.ok) {
      throw new Error('HTTP ' + res.status);
    }
    smartErrors.delete(tileId);
    // Яндекс подтверждает новое значение не сразу
    if (action !== 'key') holdSmart();
  } catch {
    failSmart(tileId);
    loadSmart(true);
  }
}

function smartSlider(label, opts) {
  const row = mkEl('label', null, 'home-smart-ctl' + (opts.cls ? ' ' + opts.cls : ''));
  const head = mkEl('span', null, 'home-smart-ctl__head');
  const out = mkEl('span', null, 'home-smart-ctl__value');
  head.append(mkEl('span', label, null), out);
  const input = mkEl('input', null, 'home-smart-range');
  input.type = 'range';
  input.min = opts.min; input.max = opts.max; input.step = opts.step || 1;
  const known = Number.isFinite(opts.value);
  input.value = known ? opts.value : opts.min;
  const show = () => { out.textContent = opts.format(Number(input.value)); };
  if (known) show(); else out.textContent = '—';
  input.addEventListener('input', show);
  input.addEventListener('change', () => { opts.send(Number(input.value)); input.blur(); });
  row.append(head, input);
  return row;
}

function smartChoice(label, options, current, send) {
  const row = mkEl('div', null, 'home-smart-ctl');
  row.append(mkEl('span', label, 'home-smart-ctl__head'));
  const box = mkEl('div', null, 'home-smart-ctl__chips');
  options.forEach((v) => {
    const b = mkEl('button', smartWord(v), 'home-smart-chip' + (v === current ? ' is-on' : ''));
    b.type = 'button';
    b.setAttribute('aria-pressed', v === current ? 'true' : 'false');
    b.addEventListener('click', () => {
      for (const x of box.children) { x.classList.toggle('is-on', x === b); x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); }
      send(v);
    });
    box.append(b);
  });
  row.append(box);
  return row;
}

function smartControlRows(dev, children) {
  const c = dev.controls || {};
  const set = (action) => (v) => setSmart(dev.id, action, v);
  const rows = [];
  const pct = (v) => v + '%';
  if (dev.domain === 'light') {
    if (c.brightness !== undefined) rows.push(smartSlider('Яркость', { min: 1, max: 100, value: c.brightness, format: pct, send: set('brightness') }));
    if (c.kelvin) rows.push(smartSlider('Теплота света', { min: c.kelvin.min, max: c.kelvin.max, step: 100, value: c.kelvin.value, format: (v) => v + ' K', send: set('kelvin'), cls: 'home-smart-ctl--kelvin' }));
    if (c.color !== undefined) rows.push(smartSlider('Цвет', { min: 0, max: 360, value: c.color ? Math.round(c.color[0]) : null, format: (v) => v + '°', send: set('hue'), cls: 'home-smart-ctl--hue' }));
    if (c.effects && c.effects.length) {
      const row = mkEl('label', null, 'home-smart-ctl');
      const sel = mkEl('select', null, 'rl-input');
      sel.append(new Option('выбрать…', ''));
      c.effects.forEach((v) => sel.append(new Option(v, v)));
      sel.value = c.effect || '';
      sel.addEventListener('change', () => { if (sel.value) setSmart(dev.id, 'effect', sel.value); });
      row.append(mkEl('span', 'Оттенок или сцена', 'home-smart-ctl__head'), sel);
      rows.push(row);
    }
  }
  if (dev.domain === 'fan') {
    if (c.speed) rows.push(smartSlider('Сила', { min: c.speed.step, max: 100, step: c.speed.step, value: c.speed.value || null, format: pct, send: set('speed') }));
    if (c.oscillating !== undefined) rows.push(smartChoice('Поворот', ['Вкл', 'Выкл'], c.oscillating ? 'Вкл' : 'Выкл', (v) => setSmart(dev.id, 'oscillate', v === 'Вкл')));
  }
  if (dev.domain === 'humidifier' && c.humidity) {
    rows.push(smartSlider('Держать влажность', { min: c.humidity.min, max: c.humidity.max, step: 5, value: c.humidity.value, format: pct, send: set('humidity') }));
    if (c.modes && c.modes.length) rows.push(smartChoice('Режим', c.modes, c.mode, set('mode')));
  }
  if (dev.domain === 'climate') {
    if (c.temperature) rows.push(smartSlider('Температура', { min: c.temperature.min, max: c.temperature.max, step: c.temperature.step, value: c.temperature.value, format: (v) => v + '°', send: set('temperature') }));
    if (c.modes && c.modes.length) rows.push(smartChoice('Режим', c.modes, dev.state, set('mode')));
  }
  if (dev.domain === 'cover' && c.position !== undefined) rows.push(smartSlider('Открыто', { min: 0, max: 100, value: c.position, format: pct, send: set('position') }));
  // списки и числовые настройки прибора подписываем так, как назвал их сам прибор
  [dev, ...children].forEach((x) => {
    const own = x === dev ? '' : String(x.name || '').slice(String(dev.name || '').length).trim();
    const label = own ? own.charAt(0).toUpperCase() + own.slice(1) : 'Значение';
    if (x.domain === 'select' && x.options) rows.push(smartChoice(label, x.options, x.state, (v) => setSmart(x.id, 'option', v, dev.id)));
    if (x.domain === 'number' && x.controls) rows.push(smartSlider(label, { ...x.controls, value: Number(x.state), format: (v) => v + ' ' + x.controls.unit, send: (v) => setSmart(x.id, 'value', v, dev.id) }));
  });
  if (dev.domain === 'media_player' && dev.controls && dev.on) {
    rows.push(smartSlider('Громкость', { min: 0, max: 100, value: c.volume, format: pct, send: set('volume') }));
  }
  return rows;
}

// ===== Экран ноутбука на телевизоре (/api/tvscreen, redline-tvcast) =====
// Плитки пересоздаются при каждом опросе, поэтому состояние трансляции живёт здесь.
let tvCast = null; // { tv, stream, pc, id, timer }
const tvCastStatus = { kitchen: '', bedroom: '' };

function tvCastRow(dev) {
  if (dev.domain !== 'media_player' || !navigator.mediaDevices?.getDisplayMedia) return null;
  const name = String(dev.name || '').toLowerCase();
  const tv = name.includes('кухн') ? 'kitchen' : name.includes('спальн') ? 'bedroom' : '';
  if (!tv) return null;
  const row = mkEl('div', null, 'home-smart-cast');
  row.dataset.tvcast = tv;
  const btn = mkEl('button', null, 'rl-btn home-smart-chip home-smart-cast__btn');
  btn.type = 'button';
  btn.addEventListener('click', () => tvCastClick(tv));
  row.append(btn, mkEl('div', null, 'home-smart-cast__status'));
  tvCastPaint(row);
  return row;
}

function tvCastPaint(row) {
  const tv = row.dataset.tvcast;
  row.querySelector('button').textContent = tvCast && tvCast.tv === tv ? 'Остановить' : 'Транслировать экран';
  row.querySelector('.home-smart-cast__status').textContent = tvCastStatus[tv];
}

function tvCastSay(tv, text) {
  tvCastStatus[tv] = text;
  document.querySelectorAll('[data-tvcast]').forEach(tvCastPaint);
}

function tvCastPost(path, body, keepalive) {
  return fetch('/api/tvscreen/' + path, {
    method: 'POST',
    headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: !!keepalive,
  });
}

function tvCastStop(text = '', keepalive = false) {
  const s = tvCast;
  if (!s) return Promise.resolve();
  tvCast = null;
  clearTimeout(s.timer);
  s.stream.getTracks().forEach((t) => t.stop());
  if (s.pc) s.pc.close();
  tvCastSay(s.tv, text);
  return s.id ? tvCastPost('stop', { id: s.id }, keepalive).catch(() => {}) : Promise.resolve();
}

async function tvCastClick(tv) {
  if (tvCast && tvCast.tv === tv) { tvCastStop(); return; }
  let stream;
  try {
    // первым делом: окно выбора экрана открывается только по нажатию
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'monitor', frameRate: { ideal: 60, max: 60 }, width: { max: 1920 }, height: { max: 1080 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
    });
  } catch (e) {
    if (e && e.name !== 'NotAllowedError' && e.name !== 'AbortError') tvCastSay(tv, 'Не удалось захватить экран');
    return;
  }
  const stopping = tvCastStop();
  const s = { tv, stream, pc: null, id: '', timer: 0 };
  tvCast = s;
  tvCastSay(tv, 'Подключаюсь к телевизору…');
  try {
    await stopping;
    if (tvCast !== s) return;
    await tvCastConnect(s);
  } catch (e) {
    if (tvCast === s) tvCastStop(e && e.tvText ? e.tvText : 'Не удалось начать трансляцию');
  }
}

function tvCastTune(sender) {
  const p = sender.getParameters();
  if (!p.encodings || !p.encodings.length) return;
  p.encodings[0].maxBitrate = 16e6;
  p.encodings[0].maxFramerate = 60;
  p.degradationPreference = 'maintain-framerate';
  sender.setParameters(p).catch(() => {});
}

async function tvCastConnect(s) {
  const [video] = s.stream.getVideoTracks();
  const [audio] = s.stream.getAudioTracks();
  video.contentHint = 'motion';
  video.addEventListener('ended', () => { if (tvCast === s) tvCastStop(); });
  const pc = new RTCPeerConnection({ iceServers: [] });
  s.pc = pc;
  pc.addEventListener('connectionstatechange', () => {
    if (tvCast === s && pc.connectionState === 'failed') tvCastStop('Связь с телевизором потеряна');
  });
  const transceiver = pc.addTransceiver(video, { direction: 'sendonly', streams: [s.stream] });
  try {
    const codecs = RTCRtpReceiver.getCapabilities('video').codecs;
    const first = (c) => c.mimeType.toLowerCase() === 'video/h264' && /packetization-mode=1/.test(c.sdpFmtpLine || '');
    transceiver.setCodecPreferences([...codecs.filter(first), ...codecs.filter((c) => !first(c))]);
  } catch {}
  if (audio) pc.addTransceiver(audio, { direction: 'sendonly', streams: [s.stream] });
  tvCastTune(transceiver.sender);

  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') resolve(); });
    setTimeout(resolve, 3000);
  });
  if (tvCast !== s) return;

  const res = await tvCastPost('start', { tv: s.tv, offer: { type: 'offer', sdp: pc.localDescription.sdp } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw Object.assign(new Error('start'), { tvText: data.error });
  if (tvCast !== s) { tvCastPost('stop', { id: data.id }).catch(() => {}); return; }
  s.id = data.id;

  const deadline = Date.now() + 30000;
  let answered = false;
  const poll = async () => {
    let answer = null;
    try {
      const r = await fetch('/api/tvscreen/session?id=' + encodeURIComponent(s.id), { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (tvCast !== s) return;
      if (r.status === 404) { tvCastStop('Трансляция закончена'); return; }
      if (r.ok) answer = (await r.json()).answer;
    } catch {}
    if (tvCast !== s) return;
    if (!answered && answer) {
      try {
        await pc.setRemoteDescription(answer);
      } catch {
        if (tvCast === s) tvCastStop('Не удалось начать трансляцию');
        return;
      }
      if (tvCast !== s) return;
      answered = true;
      tvCastTune(transceiver.sender);
      tvCastSay(s.tv, audio ? 'Идёт трансляция' : 'Без звука: в окне выбора включи „Поделиться звуком системы“');
    }
    if (!answered && Date.now() > deadline) { tvCastStop('Телевизор не ответил'); return; }
    s.timer = setTimeout(poll, answered ? 5000 : 1000);
  };
  s.timer = setTimeout(poll, 1000);
}

window.addEventListener('pagehide', () => { tvCastStop('', true); });

// ===== Умный дом: макет как на iPad — комнаты, крупные плитки, на плитке только главные действия, остальное в «Ещё» =====
const SMART_ROOM_RANK = { 'Комната': 0, 'Кухня': 1, 'Спальня': 2, 'Север': 9 };
let smartServer = null; // показатели хоума с /api/server-stats (только admin и home)
let smartSheetFill = null; // открытое окно «Ещё»: перерисовать после опроса

const smartIsCoffee = (dev) => /кофе/i.test(dev.name || '');
const smartCoffeeSelect = (children) => children.find((x) => x.domain === 'select' && x.options && /кофе$/i.test(x.name || ''));
const SMART_COFFEE = { cappuccino: 'Капучино', espresso: 'Эспрессо', double_espresso: 'Двойной эспрессо', americano: 'Американо', latte: 'Латте' };

function smartBtn(text, cls, onClick) {
  const b = mkEl('button', text, 'home-smart-chip' + (cls ? ' ' + cls : ''));
  b.type = 'button';
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
  return b;
}
function smartActs(...nodes) { const r = mkEl('div', null, 'home-smart-acts'); r.append(...nodes); return r; }

// −/+ с задержкой отправки: несколько нажатий подряд уходят одной командой
function smartNudge(dev, action, current, step, min, max, unit = '%') {
  let value = Number.isFinite(Number(current)) && current !== null ? Number(current) : null;
  const out = mkEl('span', value === null ? '—' : value + unit, 'home-smart-acts__value');
  let timer = 0;
  const move = (dir) => {
    value = Math.min(max, Math.max(min, value === null ? (dir > 0 ? 50 : min) : value + dir * step));
    out.textContent = value + unit;
    smartHoldUntil = Date.now() + 3000;
    clearTimeout(timer);
    timer = setTimeout(() => setSmart(dev.id, action, value), 700);
  };
  return smartActs(smartBtn('−', 'home-smart-chip--sq', () => move(-1)), out, smartBtn('+', 'home-smart-chip--sq', () => move(1)));
}

// Окно «Ещё» и подтверждения — общий rl-modal (с его анимацией)
function smartSheet(title, fill) {
  let dlg = document.getElementById('smartSheet');
  if (!dlg) {
    dlg = mkEl('dialog', null, 'rl-modal home-smart-sheet');
    dlg.id = 'smartSheet';
    dlg.innerHTML = '<h2 class="rl-modal__title"></h2><div class="rl-modal__body home-smart-sheet__body"></div>'
      + '<div class="rl-modal__actions"><button type="button" class="rl-btn rl-btn--ghost" data-close>Закрыть</button></div>';
    dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', () => { smartSheetFill = null; });
    document.body.append(dlg);
  }
  dlg.querySelector('.rl-modal__title').textContent = title;
  smartSheetFill = () => { const body = dlg.querySelector('.home-smart-sheet__body'); body.replaceChildren(); fill(body, () => dlg.close()); };
  smartSheetFill();
  if (!dlg.open) dlg.showModal();
}

function smartAsk(title, text, yes, action) {
  smartSheet(title, (body, close) => {
    body.append(mkEl('p', text, 'home-smart-sheet__text'));
    const go = mkEl('button', yes, 'rl-btn rl-btn--primary');
    go.type = 'button';
    go.addEventListener('click', () => { close(); action(); });
    body.append(go);
  });
}

// кофе: сначала напиток, потом включение; уже включённую не трогаем
function smartBrew(dev, sel, drink) {
  smartAsk('Чашка стоит?', 'Кофеварка начнёт готовить: ' + (SMART_COFFEE[drink] || drink).toLowerCase() + '.', 'Сделать', async () => {
    await setSmart(sel.id, 'option', drink, dev.id);
    if (!dev.on) setTimeout(() => { const t = document.querySelector('[data-smart-id="' + CSS.escape(dev.id) + '"] .home-smart-tile__icon'); if (t) t.click(); }, 1200);
  });
}

function smartMoreRows(dev, children, body) {
  const rows = smartControlRows(dev, children);
  const cast = tvCastRow(dev);
  if (cast) rows.push(cast);
  if (rows.length) { const ctls = mkEl('div', null, 'home-smart-tile__controls'); ctls.append(...rows); body.append(ctls); }
  const sw = children.filter((x) => x.domain !== 'select' && x.domain !== 'number');
  if (sw.length) {
    const chips = mkEl('div', null, 'home-smart-tile__chips');
    sw.forEach((child) => {
      const label = String(child.name || '').startsWith((dev.name || '') + ' ') ? String(child.name).slice(String(dev.name).length + 1) : (child.name || child.id);
      const chip = smartBtn(label, child.on ? 'is-on' : '', () => toggleSmartDevice(child, chip, () => chip.classList.toggle('is-on', !!child.on)));
      if (child.state === 'unavailable') chip.disabled = true;
      chips.append(chip);
    });
    body.append(chips);
  }
}

function smartQuick(dev, children) {
  const c = dev.controls || {};
  const out = [];
  if (dev.domain === 'media_player') {
    if (dev.on && c.volume !== undefined) out.push(smartNudge(dev, 'volume', c.volume, 5, 0, 100));
    const cast = tvCastRow(dev);
    if (cast) out.push(cast);
    return out;
  }
  if (dev.state === 'unavailable') return out;
  if (smartIsCoffee(dev)) {
    const sel = smartCoffeeSelect(children);
    if (!sel) return out;
    const row = [];
    // двойного капучино кофеварка не умеет — закреплён обычный капучино
    if (sel.options.includes('cappuccino')) row.push(smartBtn('Капучино', 'is-on', () => smartBrew(dev, sel, 'cappuccino')));
    row.push(smartBtn('Выбрать', '', () => smartSheet('Выберите напиток', (body, close) => {
      const list = mkEl('div', null, 'home-smart-acts home-smart-acts--wrap');
      sel.options.forEach((o) => list.append(smartBtn(SMART_COFFEE[o] || smartWord(o), '', () => { close(); smartBrew(dev, sel, o); })));
      body.append(list);
    })));
    out.push(smartActs(...row));
  } else if (dev.domain === 'light') {
    if (c.brightness !== undefined) out.push(smartNudge(dev, 'brightness', c.brightness, 10, 1, 100));
    if (c.kelvin) {
      const k = Number(c.kelvin.value) || 0;
      const tone = (label, v, lo, hi) => smartBtn(label, dev.on && k >= lo && k < hi ? 'is-on' : '',
        () => setSmart(dev.id, 'kelvin', Math.min(c.kelvin.max, Math.max(c.kelvin.min, v))));
      out.push(smartActs(tone('Тёплый', 2700, 1, 3500), tone('Белый', 4500, 3500, 5500), tone('Холод', 6500, 5500, 1e9)));
    }
  } else if (dev.domain === 'fan') {
    if (c.speed) {
      const step = c.speed.step || 25;
      const range = mkEl('input', null, 'home-smart-range');
      range.type = 'range'; range.min = step; range.max = 100; range.step = step;
      range.value = dev.on && c.speed.value ? c.speed.value : step;
      const shown = mkEl('span', range.value + '%', 'home-smart-acts__value');
      range.addEventListener('input', () => { shown.textContent = range.value + '%'; smartHoldUntil = Date.now() + 3000; });
      range.addEventListener('change', () => { setSmart(dev.id, 'speed', Number(range.value)); range.blur(); });
      out.push(smartActs(range, shown));
    }
    if (c.oscillating !== undefined) out.push(smartActs(smartBtn('Поворот', c.oscillating ? 'is-on' : '', () => setSmart(dev.id, 'oscillate', !c.oscillating))));
  } else if (dev.domain === 'humidifier' && c.modes && c.modes.length) {
    const names = { auto: 'Авто', low: 'Тихо', medium: 'Средне', high: 'Сильно' };
    out.push(smartActs(...c.modes.map((m) => smartBtn(names[m] || smartWord(m), c.mode === m ? 'is-on' : '', () => setSmart(dev.id, 'mode', m)))));
  }
  return out;
}

function smartStateLine(dev) {
  const base = smartStateText(dev);
  const c = dev.controls || {};
  if (dev.on && dev.domain === 'light' && c.brightness) return base + ' · ' + c.brightness + '%';
  if (dev.domain === 'humidifier' && c.humidity && c.humidity.value) return base + ' · держит ' + c.humidity.value + '%';
  return base;
}

function smartDeviceTile(dev, children) {
  const off = dev.state === 'unavailable';
  const tile = mkEl('article', null, 'home-smart-tile rl-card' + (dev.on ? ' is-on' : '') + (off ? ' is-unavailable' : ''));
  tile.dataset.smartId = dev.id;
  const main = mkEl('div', null, 'home-smart-tile__main');
  const power = mkEl('button', null, 'home-smart-tile__icon');
  power.type = 'button';
  power.disabled = off;
  power.innerHTML = smartDeviceIcon(dev);
  const name = mkEl('div', String(dev.name || dev.id).replace('Телевизор', 'ТВ'), 'home-smart-tile__name');
  const state = mkEl('div', smartStateLine(dev), 'home-smart-tile__state');
  const sync = () => {
    tile.classList.toggle('is-on', !!dev.on);
    tile.classList.toggle('is-unavailable', dev.state === 'unavailable');
    power.setAttribute('aria-pressed', dev.on ? 'true' : 'false');
    power.title = off ? 'Нет связи' : (dev.on ? 'Выключить' : 'Включить');
    power.setAttribute('aria-label', power.title + ': ' + (dev.name || dev.id));
    state.textContent = smartStateLine(dev);
    state.dataset.state = dev.state === 'unavailable' ? 'unavailable' : (dev.on ? 'on' : 'off');
  };
  sync();
  // розетка с именем «Сервер…» обесточивает то, что в неё включено, — только с подтверждением
  power.addEventListener('click', () => {
    if (dev.on && /сервер|розетк/i.test(dev.name || '')) {
      smartAsk('Выключить «' + dev.name + '»?', 'Это розетка: она просто отключит питание того, что в неё включено.', 'Выключить', () => toggleSmartDevice(dev, power, sync));
      return;
    }
    toggleSmartDevice(dev, power, sync);
  });
  main.append(power, name, state);
  const more = !off && (smartControlRows(dev, children).length || children.some((x) => x.domain !== 'select' && x.domain !== 'number'));
  if (more) {
    const b = smartBtn('⋯', 'home-smart-tile__more', () => smartSheet(dev.name || dev.id, (body) => smartMoreRows(dev, children, body)));
    b.title = 'Ещё настройки'; b.setAttribute('aria-label', 'Ещё настройки: ' + (dev.name || dev.id));
    main.append(b);
  }
  tile.append(main);
  const acts = smartQuick(dev, children);
  if (acts.length) { const area = mkEl('div', null, 'home-smart-tile__quick'); area.append(...acts); tile.append(area); }
  return tile;
}

// Сервер одной карточкой, как на iPad: розетка «Сервер» + показатели самого хоума.
// Значок: работает — штатное выключение (окно как в «Мониторинге»), выключен — включить розетку.
// Обесточить розетку на работающем сервере можно только из «⋯» и с подтверждением.
function smartServerTile(sock) {
  const s = smartServer || {};
  const show = (v, u) => (v === null || v === undefined ? '—' : v + u);
  const e = s.energy || null;
  const alive = !!smartServer;
  const owner = document.getElementById('powerBtn');
  const canStop = owner && !owner.closest('.home-family');
  const tile = mkEl('article', null, 'home-smart-tile rl-card home-smart-tile--server' + (alive || (sock && sock.on) ? ' is-on' : ''));
  if (sock) tile.dataset.smartId = sock.id;
  const main = mkEl('div', null, 'home-smart-tile__main');
  const icon = mkEl('button', null, 'home-smart-tile__icon');
  icon.type = 'button';
  icon.innerHTML = smartDeviceIcon({ name: 'сервер' });
  const stateText = alive ? (e && e.w ? 'работает · ≈ ' + e.w + ' Вт' : 'работает') : (sock ? smartStateLine(sock) : 'нет связи');
  const state = mkEl('div', stateText, 'home-smart-tile__state');
  state.dataset.state = alive ? 'on' : 'off';
  if (alive && canStop) {
    icon.title = 'Выключить сервер'; icon.addEventListener('click', () => owner.click());
  } else if (!alive && sock && !sock.on && sock.state !== 'unavailable') {
    icon.title = 'Включить розетку сервера';
    icon.addEventListener('click', () => toggleSmartDevice(sock, icon, () => { state.textContent = smartStateLine(sock); tile.classList.toggle('is-on', !!sock.on); }));
  } else icon.disabled = true;
  icon.setAttribute('aria-label', icon.title || 'Сервер');
  main.append(icon, mkEl('div', 'Сервер', 'home-smart-tile__name'), state);
  if (sock && sock.on && sock.state !== 'unavailable') {
    const b = smartBtn('⋯', 'home-smart-tile__more', () => smartSheet('Сервер', (body) => {
      body.append(mkEl('p', 'Безопасно выключить — кнопка «Выключить» на карточке. Здесь — отключить питание розетки: сервер погаснет сразу, как при выдернутой вилке.', 'home-smart-sheet__note'),
        smartBtn('Обесточить розетку', 'home-smart-danger', () => smartAsk('Обесточить сервер?', 'Розетка просто отключит питание. Несохранённое на сервере пропадёт.', 'Обесточить',
          () => toggleSmartDevice(sock, icon, () => renderSmartDevices(smartLastDevices)))));
    }));
    b.title = 'Ещё'; b.setAttribute('aria-label', 'Ещё: сервер');
    main.append(b);
  }
  tile.append(main);
  const quick = mkEl('div', null, 'home-smart-tile__quick home-smart-tile__quick--server');
  const stats = mkEl('dl', null, 'home-smart-server');
  const add = (k, v) => stats.append(mkEl('dt', k), mkEl('dd', v));
  add('Процессор', show(s.cpu, '%') + ' · ' + show(s.temp, '°'));
  add('Память', show(s.mem, '%'));
  add('Свободно', show(s.diskFree, ' ГБ'));
  if (e) add('За сегодня', '≈ ' + String(e.today_kwh).replace('.', ',') + ' кВт·ч');
  stats.title = e ? 'Потребление — оценка: процессор ' + e.cpu_w + ' Вт и видеокарта ' + e.gpu_w + ' Вт по датчикам, остальное ≈' + e.rest_w + ' Вт, КПД блока питания ' + Math.round(e.psu_eff * 100) + '%' : '';
  quick.append(stats);
  if (alive && canStop) quick.append(smartBtn('Выключить', 'home-smart-server__off', () => owner.click()));
  tile.append(quick);
  return tile;
}

let smartLastDevices = [];
function renderSmartDevices(devices) {
  const root = document.getElementById('smartRooms');
  if (!root) return;
  // пока человек двигает ползунок или открыл список, не перерисовываем под рукой
  const held = document.activeElement;
  if (held && root.contains(held) && held.matches('input, select')) return;
  smartLastDevices = devices;
  root.replaceChildren();
  if (!devices || devices.length === 0) {
    setSmartMessage('Устройства не найдены.');
    return;
  }
  clearSmartMessage();
  const groups = groupSmartDevices(devices).sort((a, b) => ((SMART_ROOM_RANK[a.name] ?? 5) - (SMART_ROOM_RANK[b.name] ?? 5)) || a.name.localeCompare(b.name));
  const weight = ({ dev }) => (dev.domain === 'humidifier' ? 0 : dev.domain === 'fan' ? 1 : dev.domain === 'light' ? 2 : dev.domain === 'media_player' ? 5 : /сервер|розетк/i.test(dev.name || '') ? 4 : 3);
  const rowFirst = mkEl('div', null, 'home-smart-row');
  const rowRest = mkEl('div', null, 'home-smart-row');
  groups.forEach((group, i) => {
    const section = mkEl('section', null, 'home-smart-room');
    section.append(mkEl('h3', group.name, 'home-smart-room__title'));
    const grid = mkEl('div', null, 'home-smart-room__grid');
    const isSock = ({ dev }) => /сервер/i.test(dev.name || '') && !/^media_player|^light|^fan|^humidifier/.test(dev.domain || '');
    const sock = group.items.find(isSock);
    group.items.sort((a, b) => weight(a) - weight(b)).forEach((it) => grid.append(it === sock ? smartServerTile(it.dev) : smartDeviceTile(it.dev, it.children)));
    if (i === 0 && smartServer && !devices.some((d) => /сервер/i.test(d.name || '') && !/^media_player|^light|^fan|^humidifier/.test(d.domain || ''))) grid.append(smartServerTile(null));
    const count = grid.children.length;
    section.style.setProperty('--tiles', count);
    section.style.flexGrow = count;
    section.append(grid);
    (i === 0 ? rowFirst : rowRest).append(section);
  });
  root.append(rowFirst);
  if (rowRest.children.length) root.append(rowRest);
  if (smartSheetFill) smartSheetFill();
}

// Сценарии Яндекса — отдельный блок с плитками-кнопками; пустой список — блока нет
const SCEN_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5Z"/></svg>';
function renderSmartScenarios(list) {
  const box = document.getElementById('smartScenarios');
  const block = document.getElementById('smartScenBlock');
  if (!box || box.querySelector('.is-busy')) return;
  // как на iPad: аварийные и служебные сценарии здесь не показываем
  const HIDDEN = new Set(['авария', 'баланс влажности', 'очистка']);
  list = list.filter((sc) => !HIDDEN.has(String(sc.name || '').toLowerCase().replace(/ё/g, 'е').trim()))
    .map((sc) => (/^световой будильник$/i.test(sc.name) ? { ...sc, name: 'Будильник' } : sc));
  if (block) block.hidden = !list.length;
  box.replaceChildren(...list.map((sc) => {
    const b = mkEl('button', null, 'home-scen');
    b.type = 'button';
    const icon = mkEl('span', null, 'home-scen__icon');
    icon.innerHTML = SCEN_ICON;
    const text = mkEl('span', null, 'home-scen__text');
    const name = mkEl('span', sc.name, 'home-scen__name');
    // выключенный в Яндексе сам не срабатывает, но вручную запустить можно
    const idle = sc.off ? 'автозапуск выключен' : 'запустить';
    const state = mkEl('span', idle, 'home-scen__state');
    text.append(name, state);
    b.append(icon, text);
    if (sc.off) b.classList.add('is-off');
    b.title = 'Запустить сценарий «' + sc.name + '»';
    const say = (t, cls) => {
      state.textContent = t;
      b.classList.remove('is-done', 'is-fail');
      if (cls) b.classList.add(cls);
    };
    b.addEventListener('click', async () => {
      if (b.classList.contains('is-busy')) return;
      b.classList.add('is-busy');
      b.disabled = true;
      say('запускаю…');
      try {
        const res = await fetch('/api/smart/scenario', {
          method: 'POST',
          headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: sc.id }),
        });
        say(res.ok ? 'запущен' : 'не получилось', res.ok ? 'is-done' : 'is-fail');
        if (res.ok) setTimeout(() => loadSmart(true), 3000);
      } catch {
        say('нет связи', 'is-fail');
      }
      setTimeout(() => { say(idle); b.disabled = false; b.classList.remove('is-busy'); }, 2500);
    });
    return b;
  }));
}

// После команды 3,5 с не перерисовываем умный дом по таймеру, потом перечитываем настоящее состояние
let smartHoldUntil = 0, smartHoldTimer = 0;
function holdSmart(ms = 3500) {
  smartHoldUntil = Date.now() + ms;
  clearTimeout(smartHoldTimer);
  smartHoldTimer = setTimeout(() => loadSmart(true), ms + 100);
}

let smartSeenAt = 0, smartRetryTimer = 0;
// Нет связи или умный дом ещё запускается: показываем последние данные с пометкой, без ложного «не найдены»
function smartNotReady() {
  if (smartSeenAt) {
    const t = new Date(smartSeenAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    setSmartMessage('Нет связи с умным домом — показаны данные на ' + t + ', пробую снова…');
  } else {
    setSmartMessage('Загружаю умный дом…');
  }
  clearTimeout(smartRetryTimer);
  smartRetryTimer = setTimeout(() => loadSmart(true), 5000);
}

async function loadSmart(force) {
  if (!force && Date.now() < smartHoldUntil) return;
  if (smartLoading) return;
  smartLoading = true;
  try {
    const res = await fetch('/api/smart', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const climateCard = document.getElementById('smartClimate');
    if (!data.configured) {
      const root = document.getElementById('smartRooms');
      if (root) root.replaceChildren();
      if (climateCard) climateCard.hidden = true;
      setSmartMessage('Home Assistant ещё не подключён — зайди на ha.home.redline.surf, создай пользователя и добавь интеграцию Яндекса', {
        linkHref: 'https://ha.home.redline.surf',
        linkText: 'Открыть Home Assistant',
      });
      return;
    }
    if (climateCard) climateCard.hidden = false;
    // Пустой список приборов = Home Assistant ещё поднимается (например, после перезагрузки хоума):
    // не пишем «не найдены» и не затираем показанное — оставляем прежние данные и тихо пробуем снова
    if (!(data.devices || []).length) { smartNotReady(); return; }
    smartSeenAt = Date.now();
    renderSmartClimate(data.climate || null);
    // название комнаты с датчиком — из Яндекса
    if (data.climate && data.climate.room) {
      for (const el of document.querySelectorAll('#smartClimate .home-smart-climate__title, #roomWhere')) el.textContent = data.climate.room;
    }
    renderSmartScenarios(data.scenarios || []);
    const srv = await fetch('/api/server-stats', { cache: 'no-store' }).catch(() => null);
    smartServer = srv && srv.ok ? await srv.json().catch(() => null) : null;
    renderSmartDevices(data.devices || []);
  } catch (e) {
    console.warn('Умный дом:', e);
    smartNotReady();
  } finally {
    smartLoading = false;
  }
}

// «Обновить из Яндекса»: перечитать комнаты и названия приборов
(function initSmartRefresh() {
  const btn = document.getElementById('smartRefresh');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Обновляем…';
    try {
      const res = await fetch('/api/smart/refresh', { method: 'POST', headers: { 'X-Home': '1' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      await new Promise((done) => setTimeout(done, 8000));
      await loadSmart(true);
      btn.textContent = 'Обновлено';
    } catch {
      btn.textContent = 'Не получилось';
    }
    setTimeout(() => { btn.textContent = 'Обновить из Яндекса'; btn.disabled = false; }, 3000);
  });
})();

function startSmartPolling() {
  loadSmart();
  if (smartTimer) clearInterval(smartTimer);
  smartTimer = setInterval(() => {
    const active = document.querySelector('.home-tab[role="tab"][aria-selected="true"]');
    if (active && active.dataset.panel === 'smart') loadSmart();
  }, 30000);
}

// ===== Климат в комнате (с /api/smart) =====
function fmtRoomTemp(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const rounded = Math.round(n * 10) / 10;
  const sign = rounded > 0 ? '+' : rounded < 0 ? '\u2212' : '';
  const abs = Math.abs(rounded);
  const text = Number.isInteger(abs) ? String(abs) : String(abs).replace('.', ',');
  return sign + text + '\u00B0';
}

function fmtRoomHum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return Math.round(n) + '%';
}

function renderRoomClimate(climate) {
  const tempEl = document.getElementById('roomTemp');
  const humEl = document.getElementById('roomHum');
  const noteEl = document.getElementById('roomNote');
  const barEl = document.getElementById('roomHumBar');
  if (!tempEl || !humEl) return;

  const hasTemp = climate && Number.isFinite(Number(climate.temp));
  const hasHum = climate && Number.isFinite(Number(climate.hum));
  tempEl.textContent = hasTemp ? fmtRoomTemp(climate.temp) : '—';
  humEl.textContent = hasHum ? fmtRoomHum(climate.hum) : '—';

  if (barEl) {
    const pct = hasHum ? Math.max(0, Math.min(100, Math.round(Number(climate.hum)))) : 0;
    barEl.style.setProperty('--fill', pct + '%');
  }
  const north = (climate && climate.north) || {};
  const nT = document.getElementById('roomNorthTemp'), nH = document.getElementById('roomNorthHum');
  if (nT) nT.textContent = Number.isFinite(Number(north.temp)) ? fmtRoomTemp(north.temp) : '—';
  if (nH) nH.textContent = Number.isFinite(Number(north.hum)) ? fmtRoomHum(north.hum) : '—';
  const nNote = document.getElementById('roomNorthNote');
  if (nNote) nNote.hidden = Number.isFinite(Number(north.temp)) || Number.isFinite(Number(north.hum));
  if (noteEl) {
    noteEl.hidden = hasTemp || hasHum;
    if (!hasTemp && !hasHum) {
      noteEl.textContent = 'датчик не отвечает';
      noteEl.classList.add('is-muted');
    } else {
      noteEl.textContent = '';
      noteEl.classList.remove('is-muted');
    }
  }
}

async function updateRoomClimate() {
  try {
    const res = await fetch('/api/smart', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data.configured || !data.climate) {
      renderRoomClimate(null);
      return;
    }
    renderRoomClimate(data.climate);
    // название комнаты с датчиком — из Яндекса (карточка на главной)
    const title = document.getElementById('roomWhere');
    if (title && data.climate && data.climate.room) title.textContent = data.climate.room;
  } catch (e) {
    // Если датчика/связи нет — показываем прочерки, не ломая остальное
    renderRoomClimate(null);
  }
}

function initRoomClimate() {
  updateRoomClimate();
  setInterval(updateRoomClimate, 5 * 60 * 1000);
}

// ===== RedHead: данные через /api/redhead/* =====
const RH_ERR_AUTH = 'RedHead доступна только владельцу';
const RH_ERR_DOWN = 'RedHead не отвечает';

function rhLiters(ml) {
  const l = Math.round(ml / 100) / 10;
  return String(l).replace('.', ',');
}

function rhShowError(text) {
  const err = document.getElementById('rhErr');
  err.textContent = text || '';
  err.hidden = !text;
  if (text) {
    document.getElementById('rhBody').hidden = true;
    document.getElementById('rhAlert').hidden = true;
  }
}

let rhAlertActive = false;
let rhLastNext = null;

function rhSetNext() {
  // время следующего напоминания — только когда сейчас ничего не горит
  const next = document.getElementById('rhWaterNext');
  const t = rhLastNext ? new Date(rhLastNext) : null;
  if (!rhAlertActive && t && !isNaN(t)) {
    next.textContent = 'напомню в ' + t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', hour12: false });
    next.hidden = false;
  } else {
    next.textContent = '';
    next.hidden = true;
  }
}

// Прогресс к норме: полоска, подпись «осталось …»
function rhSetProgress(key, value, goal, leftText) {
  const pct = goal > 0 ? Math.min(100, Math.round((value / goal) * 100)) : 0;
  const done = goal > 0 && value >= goal;
  document.getElementById('rh' + key + 'Bar').style.width = pct + '%';
  const stat = document.getElementById('rh' + key + 'Bar').closest('.home-rh-stat');
  stat.classList.toggle('is-done', done);
  stat.classList.toggle('no-goal', !(goal > 0));
  document.getElementById('rh' + key + 'Left').textContent = leftText;
}

function rhRenderWater(w) {
  if (!w) return;
  const goal = w.goal_ml || 0;
  document.getElementById('rhWaterNum').textContent = rhLiters(w.ml);
  document.getElementById('rhWaterGoal').textContent = goal > 0 ? ' из ' + rhLiters(goal) + ' л' : ' л';
  const left = goal - w.ml;
  rhSetProgress('Water', w.ml, goal, !(goal > 0) ? '' : left > 0 ? 'осталось ' + (left < 1000 ? left + ' мл' : rhLiters(left) + ' л') : 'норма выпита');
  rhLastNext = w.next_at || null;
  rhSetNext();
}

function rhRenderFood(f) {
  const num = document.getElementById('rhFoodNum');
  const goalEl = document.getElementById('rhFoodGoal');
  if (!f) { num.textContent = '—'; goalEl.textContent = ''; rhSetProgress('Food', 0, 0, ''); return; }
  const kcal = Math.round(f.kcal || 0);
  const goal = f.kcal_goal || 0;
  num.textContent = String(kcal);
  goalEl.textContent = goal ? ' из ' + goal + ' ккал' : ' ккал';
  const left = goal - kcal;
  rhSetProgress('Food', kcal, goal, !goal ? '' : left > 0 ? 'осталось ' + left + ' ккал' : left === 0 ? 'норма съедена' : 'больше нормы на ' + (-left) + ' ккал');
}

// Активное напоминание RedHead (vahta_due): текст и его же кнопки. Home пропускает только эти действия.
const RH_ALLOWED = /^(vn:(drink|skip):\d{1,9}|mu:day)$/;
function rhRenderAlert(due) {
  const box = document.getElementById('rhAlert');
  const acts = (due && Array.isArray(due.actions) ? due.actions : []).filter((x) => x && RH_ALLOWED.test(x.action || ''));
  rhAlertActive = !!(due && due.text);
  box.hidden = !rhAlertActive;
  box.classList.toggle('is-water', !!due && due.kind === 'water');
  document.getElementById('rhAlertText').textContent = rhAlertActive ? String(due.text).replace(/^\p{Extended_Pictographic}\s*/u, '') : '';
  const holder = document.getElementById('rhAlertActions');
  holder.replaceChildren(...acts.map((x, i) => {
    const b = mkEl('button', String(x.label || '').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, ''), 'rl-btn rl-btn--sm ' + (i === 0 ? 'rl-btn--primary' : 'rl-btn--ghost'));
    b.type = 'button';
    b.addEventListener('click', () => rhDoAction(x.action, b));
    return b;
  }));
  rhSetNext();
}

async function rhDoAction(action, btn) {
  const all = [...document.querySelectorAll('#rhAlertActions button')];
  all.forEach((x) => { x.disabled = true; });
  btn.classList.add('is-busy');
  try {
    const res = await fetch('/api/redhead/action', {
      method: 'POST',
      headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (res.status === 401) { rhShowError(RH_ERR_AUTH); return; }
    // 409 — напоминание уже закрыто в чате: просто обновляем
  } catch {
    // сеть: обновим ниже, кнопки вернутся
  }
  await updateRedhead();
  all.forEach((x) => { x.disabled = false; });
}

function rhRender(d) {
  rhShowError('');
  const c = document.getElementById('rhCounter');
  // Даты нет (в календаре нет следующей вахты или он недоступен) — строку не показываем, без «null дн.»
  if (d.counter && d.counter.label && Number.isFinite(d.counter.days)) {
    c.textContent = d.counter.label + ' ' + d.counter.days + ' дн.';
    c.hidden = false;
  } else {
    c.hidden = true;
  }
  rhRenderAlert(d.vahta_due || null);
  rhRenderWater(d.water);
  rhRenderFood(d.food);
  document.getElementById('rhBody').hidden = false;
}

async function updateRedhead() {
  try {
    const res = await fetch('/api/redhead/dashboard', { cache: 'no-store' });
    if (res.status === 401) { rhShowError(RH_ERR_AUTH); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    rhRender(await res.json());
  } catch (e) {
    rhShowError(RH_ERR_DOWN);
  }
}

async function addWater(ml) {
  const btns = [...document.querySelectorAll('[data-rh-ml]')];
  btns.forEach((b) => { b.disabled = true; });
  try {
    const res = await fetch('/api/redhead/water', {
      method: 'POST',
      headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ml }),
    });
    if (res.status === 401) { rhShowError(RH_ERR_AUTH); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    rhRenderWater(data.water);
  } catch (e) {
    rhShowError(RH_ERR_DOWN);
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

// Еда с Главной: текст уходит в RedHead как сообщение «съел …» — тот же разбор и учёт калорий, что в чате RedHead
async function addFood(ev) {
  ev.preventDefault();
  const input = document.getElementById('rhFoodInput');
  const msg = document.getElementById('rhFoodMsg');
  const btn = document.querySelector('.home-food__btn');
  const text = input.value.trim();
  if (text.length < 2) { input.focus(); return; }
  btn.disabled = true; input.disabled = true;
  msg.className = 'home-food__msg'; msg.textContent = 'Отправляю…'; msg.title = '';
  try {
    const res = await fetch('/api/redhead/food', {
      method: 'POST',
      headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (res.status === 401) throw new Error('нет входа в RedHead');
    const data = await res.json().catch(() => ({}));
    if (res.status === 202 && data.pending) {
      // RedHead приняла и ещё считает калории — запись есть, повторять не нужно
      msg.classList.add('is-ok'); msg.textContent = 'Отправила, RedHead ещё считает — итог скоро обновится';
      msg.title = msg.textContent; input.value = '';
      setTimeout(updateRedhead, 20000); setTimeout(updateRedhead, 60000);
      return;
    }
    if (!res.ok) throw new Error(data.error || 'ошибка ' + res.status);
    const items = data.items || [];
    const out = items[items.length - 1] || {};
    let reply = String(out.text || 'Записала').split('\n').filter(Boolean).slice(0, 2).join(' · ');
    if (out.actions && out.actions.length) reply += ' — уточни в RedHead';
    msg.classList.add('is-ok'); msg.textContent = reply; msg.title = reply;
    input.value = '';
    updateRedhead();
  } catch (e) {
    msg.classList.add('is-err'); msg.textContent = 'Не записалось: ' + (e.message || 'RedHead недоступна'); msg.title = msg.textContent;
  } finally {
    btn.disabled = false; input.disabled = false;
  }
}

function initRedhead() {
  document.querySelectorAll('[data-rh-ml]').forEach((b) => b.addEventListener('click', () => addWater(Number(b.dataset.rhMl))));
  document.getElementById('rhFoodForm').addEventListener('submit', addFood);
  updateRedhead();
  setInterval(updateRedhead, 60000);
}

// ===== Камера Уфанет =====
// Открытая давно вкладка сама подтягивает новую версию Home (иначе на телефоне остаётся старый код)
function initAutoReload() {
  const mine = (document.querySelector('script[src*="home.js"]') || {}).src || '';
  const cur = (mine.match(/[?&]v=([^&]+)/) || [])[1];
  if (!cur) return;
  const check = async () => {
    if (document.hidden) return;
    try {
      const html = await (await fetch('/', { cache: 'no-store', credentials: 'same-origin' })).text();
      const v = (html.match(/home\.js\?v=([^"'&]+)/) || [])[1];
      if (v && v !== cur) location.reload();
    } catch {}
  };
  setInterval(check, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
}
initAutoReload();

function initCamera() {
  try {
    const box = document.querySelector('.home-camera');
    if (!box) return;
    const placeholder = box.querySelector('.home-camera__placeholder');
    const originalText = placeholder ? placeholder.textContent : '';
    let img = null;
    let form = null;
    // Бейдж в шапке карточки: LIVE только когда реально есть кадр
    const badge = box.closest('.home-card') && box.closest('.home-card').querySelector('.home-live-badge');
    const badgeText = badge && badge.querySelector('.home-live-badge__text');
    // Значок состояния по реальному плееру: LIVE — время идёт; IMG — кадр стоит; АРХИВ; иначе — ошибка/ожидание
    const setBadge = (live, text) => {
      if (!badge) return;
      const t = live ? 'LIVE' : String(text || '');
      const kind = live ? 'live' : t === 'IMG' ? 'img' : t === 'Архив' ? 'arc' : /нет|ошиб|занят/i.test(t) ? 'err' : 'wait';
      badge.classList.toggle('is-off', !live);
      for (const k of ['live', 'img', 'arc', 'err', 'wait']) badge.classList.toggle('is-' + k, k === kind);
      if (badgeText) badgeText.textContent = t;
    };

    // Форма входа в Уфанет (пароль не хранится — только токены в ufanet-cam)
    function buildForm() {
      const f = document.createElement('form');
      f.className = 'home-camera__login';
      f.autocomplete = 'off';
      let msg = null;
      const fail = (text) => { msg.classList.add('is-error'); msg.textContent = text; };
      const title = document.createElement('p');
      title.className = 'home-camera__login-title';
      title.textContent = 'Вход в Уфанет';
      const contract = document.createElement('input');
      contract.name = 'contract';
      contract.className = 'rl-input';
      contract.inputMode = 'numeric';
      contract.placeholder = 'Номер договора';
      const pass = document.createElement('input');
      pass.name = 'password';
      pass.type = 'password';
      pass.className = 'rl-input';
      pass.placeholder = 'Пароль';
      pass.autocomplete = 'current-password';
      const btn = document.createElement('button');
      btn.type = 'submit';
      btn.className = 'rl-btn rl-btn--sm rl-btn--primary';
      btn.textContent = 'Войти по паролю';
      const note = document.createElement('p');
      note.className = 'home-camera__login-note';
      note.textContent = 'Пароль не сохраняется — хранятся только токены Уфанета.';
      msg = document.createElement('p');
      msg.className = 'home-camera__login-msg';
      msg.setAttribute('aria-live', 'polite');
      // Вход по звонку — как в приложении «Уфанет» (если пароля от договора нет)
      const sep = document.createElement('p');
      sep.className = 'home-camera__login-note';
      sep.textContent = 'Укажите телефон из договора: Уфанет покажет номер, на него нужно позвонить — звонок бесплатный и сбросится сам.';
      const phone = document.createElement('input');
      phone.className = 'rl-input';
      phone.type = 'tel';
      phone.inputMode = 'tel';
      phone.placeholder = '+7 900 000-00-00';
      const callBtn = document.createElement('button');
      callBtn.type = 'button';
      callBtn.className = 'rl-btn rl-btn--sm rl-btn--primary';
      callBtn.textContent = 'Войти по звонку';
      const phoneBox = document.createElement('div');
      phoneBox.className = 'home-camera__login-phone';
      let requestId = null;
      const post = async (url, body) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Home': '1' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
          redirect: 'manual',
        });
        let data = null;
        if ((res.headers.get('content-type') || '').includes('application/json')) { try { data = await res.json(); } catch {} }
        if (res.type === 'opaqueredirect' || (res.ok && !data)) throw new Error('Вход в Redline ID истёк — обновите страницу и войдите снова.');
        if (!res.ok) throw new Error((data && data.error) || ('Ошибка ' + res.status));
        return data;
      };
      const busy = (b, on, text) => { b.disabled = on; if (on) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy'); if (text) b.textContent = text; };
      const finish = (data) => {
        if (data.cameras_error) fail('Вход в Уфанет выполнен, но камеры не загрузились (' + data.cameras_error + ').');
        else if (data.cameras === 0) fail('Вход в Уфанет выполнен, но камер на этом договоре нет.');
        else { msg.classList.remove('is-error'); msg.textContent = 'Готово, загружаем камеру…'; }
        phoneBox.replaceChildren();
        refreshCamera();
      };
      const apply = async (contractId) => {
        msg.classList.remove('is-error');
        msg.textContent = 'Входим…';
        try { finish(await post('/api/camera/phone/apply', { request_id: requestId, contract_id: contractId })); }
        catch (err) { fail(err.message); }
      };
      const check = async (checkBtn) => {
        busy(checkBtn, true, 'Проверяем звонок…');
        msg.classList.remove('is-error');
        msg.textContent = 'Ждём, пока Уфанет увидит звонок…';
        try {
          let contracts = [];
          for (let i = 0; i < 6 && !contracts.length; i++) {
            const data = await post('/api/camera/phone/check', { request_id: requestId });
            contracts = (data && data.contracts) || [];
            if (!contracts.length) await new Promise((r) => setTimeout(r, 2500));
          }
          if (!contracts.length) { fail('Звонок не найден. Позвоните на номер выше и нажмите ещё раз (номер действует около минуты).'); return; }
          if (contracts.length === 1) { await apply(contracts[0].id); return; }
          msg.textContent = 'Выберите договор:';
          phoneBox.replaceChildren();
          for (const c of contracts) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'rl-btn rl-btn--sm';
            b.textContent = (c.title || 'Договор') + (c.address ? ' — ' + c.address : '');
            b.addEventListener('click', () => apply(c.id));
            phoneBox.append(b);
          }
        } catch (err) {
          fail(err.message);
        } finally {
          busy(checkBtn, false, 'Я позвонил');
        }
      };
      callBtn.addEventListener('click', async () => {
        if (callBtn.disabled) return;
        busy(callBtn, true, 'Запрашиваем номер…');
        msg.classList.remove('is-error');
        msg.textContent = '';
        try {
          if (!phone.value.trim()) { fail('Введите номер телефона из договора.'); return; }
        const data = await post('/api/camera/phone/init', { phone: phone.value });
          requestId = data.request_id;
          const hint = document.createElement('p');
          hint.className = 'home-camera__login-title';
          const link = document.createElement('a');
          link.href = 'tel:' + String(data.phone_to_call).replace(/[^+\d]/g, '');
          link.textContent = data.phone_to_call;
          link.className = 'home-camera__login-call';
          hint.append('Позвоните на ', link, ' — звонок сбросится сам, это бесплатно');
          const checkBtn = document.createElement('button');
          checkBtn.type = 'button';
          checkBtn.className = 'rl-btn rl-btn--sm rl-btn--primary';
          checkBtn.textContent = 'Я позвонил';
          checkBtn.addEventListener('click', () => check(checkBtn));
          phoneBox.replaceChildren(hint, checkBtn);
        } catch (err) {
          fail(err.message);
        } finally {
          busy(callBtn, false, 'Войти по звонку');
        }
      });

      // Две вкладки: «По звонку» (основной способ) и «По паролю»
      const tabs = document.createElement('div');
      tabs.className = 'rl-tabs home-camera__login-tabs';
      tabs.setAttribute('role', 'tablist');
      const panelCall = document.createElement('div');
      panelCall.className = 'home-camera__login-panel';
      panelCall.append(sep, phone, callBtn, phoneBox);
      const panelPass = document.createElement('div');
      panelPass.className = 'home-camera__login-panel';
      panelPass.append(contract, pass, btn, note);
      let mode = 'call';
      const tabBtns = [['call', 'По звонку', panelCall], ['pass', 'По паролю', panelPass]].map(([key, label, panel]) => {
        const t = document.createElement('button');
        t.type = 'button';
        t.className = 'rl-tab';
        t.setAttribute('role', 'tab');
        t.textContent = label;
        t.addEventListener('click', () => {
          mode = key;
          for (const [b, pn] of tabBtns) { const on = b === t; b.setAttribute('aria-selected', String(on)); pn.hidden = !on; }
          msg.classList.remove('is-error');
          msg.textContent = '';
        });
        tabs.append(t);
        return [t, panel];
      });
      tabBtns[0][0].setAttribute('aria-selected', 'true');
      tabBtns[1][0].setAttribute('aria-selected', 'false');
      panelPass.hidden = true;

      f.append(title, tabs, panelCall, panelPass, msg);
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (mode === 'call') { callBtn.click(); return; }
        if (btn.disabled) return;
        if (!contract.value.trim() || !pass.value) { fail('Введите номер договора и пароль.'); return; }
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        btn.textContent = 'Входим…';
        msg.classList.remove('is-error');
        msg.textContent = 'Проверяем договор в Уфанете, до 30 секунд…';
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 40000);
        try {
          const res = await fetch('/api/camera/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Home': '1' },
            body: JSON.stringify({ contract: contract.value.trim(), password: pass.value }),
            credentials: 'same-origin',
            redirect: 'manual',
            signal: ctrl.signal,
          });
          let data = null;
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) { try { data = await res.json(); } catch {} }
          if (res.type === 'opaqueredirect' || (res.ok && !data) || res.status === 401 && data && data.error === 'нет входа') {
            fail('Вход в Redline ID истёк — обновите страницу и войдите снова.');
          } else if (res.ok && data && data.ok) {
            if (data.cameras_error) fail('Вход в Уфанет выполнен, но камеры не загрузились (' + data.cameras_error + '). Попробуйте позже.');
            else if (data.cameras === 0) fail('Вход в Уфанет выполнен, но камер на этом договоре нет.');
            else msg.textContent = 'Готово, загружаем камеру…';
            if (document.activeElement) document.activeElement.blur();
            refreshCamera();
          } else if (res.status === 401) {
            fail('Неверный номер договора или пароль.');
          } else if (res.status === 400) {
            fail((data && data.error) || 'Проверьте номер договора и пароль.');
          } else if (res.status === 403) {
            fail('Запрос отклонён сервером (403). Обновите страницу.');
          } else if (res.status === 502 || res.status === 504) {
            fail((data && data.error) || 'Уфанет не отвечает, попробуйте позже.');
          } else {
            fail('Внутренняя ошибка Home (' + res.status + ').');
          }
        } catch (err) {
          fail(err && err.name === 'AbortError' ? 'Уфанет не ответил за 40 секунд, попробуйте ещё раз.' : 'Нет связи с сервером Home. Проверьте интернет.');
        } finally {
          clearTimeout(timer);
          pass.value = '';
          btn.disabled = false;
          btn.removeAttribute('aria-busy');
          btn.textContent = 'Войти по паролю';
        }
      });
      return f;
    }

    function showForm(on) {
      box.classList.toggle('is-login', on);
      if (!on) { if (form) form.hidden = true; return; }
      if (!form) { form = buildForm(); box.append(form); }
      form.hidden = false;
      if (placeholder) placeholder.hidden = true;
    }

    // ---- Живое видео (HLS через Home). Снимок остаётся подложкой, пока видео не пошло ----
    let video = null, hls = null, liveId = null, videoOk = false, retryAt = 0, ctl = null;
    const loadHls = () => window.Hls ? Promise.resolve(window.Hls) : new Promise((ok, no) => {
      const sc = document.createElement('script');
      sc.src = new URL('./hls.light.min.js?v=1.7.5', import.meta.url).href; // рядом с home.js: при /b/<сборка>/ — из кеша телефона
      sc.onload = () => ok(window.Hls);
      sc.onerror = no;
      document.head.append(sc);
    });
    const icon = (d) => '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
    const ICON_MUTED = icon('<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6M16 9l6 6"/>');
    const ICON_SOUND = icon('<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>');
    const ICON_FULL = icon('<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>');
    function buildControls() {
      if (ctl) return;
      ctl = document.createElement('div');
      ctl.className = 'home-camera__ctl';
      const snd = document.createElement('button');
      snd.type = 'button';
      snd.className = 'home-camera__btn';
      const setSnd = () => { const m = !video || video.muted; snd.innerHTML = m ? ICON_MUTED : ICON_SOUND; snd.title = m ? 'Включить звук' : 'Выключить звук'; snd.setAttribute('aria-label', snd.title); };
      snd.addEventListener('click', () => { if (!video) return; video.muted = !video.muted; video.play().catch(() => {}); setSnd(); });
      const full = document.createElement('button');
      full.type = 'button';
      full.className = 'home-camera__btn';
      full.innerHTML = ICON_FULL;
      full.title = 'На весь экран';
      full.setAttribute('aria-label', full.title);
      full.addEventListener('click', () => {
        if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
        if (box.requestFullscreen) box.requestFullscreen({ navigationUI: 'hide' }).then(() => { try { screen.orientation.lock('landscape').catch(() => {}); } catch {} }).catch(() => { if (video && video.webkitEnterFullscreen) video.webkitEnterFullscreen(); });
        else if (video && video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      });
      // В полном экране — крупная кнопка «Свернуть» в углу (системная «назад» на Android тоже выходит)
      const exitFs = document.createElement('button');
      exitFs.type = 'button';
      exitFs.className = 'home-camera__exitfs';
      exitFs.innerHTML = icon('<path d="M18 6 6 18M6 6l12 12"/>') + '<span>Свернуть</span>';
      exitFs.setAttribute('aria-label', 'Свернуть видео');
      exitFs.addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen(); });
      box.append(exitFs);
      const onFs = () => { const on = (document.fullscreenElement || document.webkitFullscreenElement) === box; box.classList.toggle('is-fs', on); full.title = on ? 'Свернуть' : 'На весь экран'; full.setAttribute('aria-label', full.title); };
      document.addEventListener('fullscreenchange', onFs);
      document.addEventListener('webkitfullscreenchange', onFs);
      ctl.append(snd, full);
      ctl.setSnd = setSnd;
      box.append(ctl);
      setSnd();
    }
    let pcImg = null;
    let pcSig = '';
    let pcSame = 0;
    let pcSince = 0;
    // Камера ПК отдаёт MJPEG не дольше 5 мин за раз (redline-pc-cam MAX_SEC), а конец потока картинка <img>
    // не сообщает — последний кадр просто застывает. Поэтому: LIVE только пока кадры реально меняются,
    // застыл кадр — «IMG» и переподключение; заранее, до 5 мин, подменяем поток новым без мигания.
    function pcSwap() {
      const old = pcImg;
      if (!old) return;
      const im = document.createElement('img');
      im.className = old.className;
      im.alt = old.alt;
      im.style.cssText = 'position:absolute;opacity:0;pointer-events:none';
      im.onload = () => {
        if (pcImg !== old) { im.src = ''; im.remove(); return; }
        im.style.cssText = '';
        im.onload = null;
        im.onerror = old.onerror;
        old.onerror = null; old.src = ''; old.remove();
        pcImg = im; pcSince = Date.now(); pcSame = 0;
      };
      im.onerror = () => { im.remove(); };
      old.after(im);
      im.src = '/api/camera/pc/stream.mjpg?t=' + Date.now();
    }
    setInterval(() => {
      if (!pcImg || !videoOk || document.hidden) return;
      if (Date.now() - pcSince > 270000) pcSwap();
      let sig = '', dark = false;
      try {
        const c = document.createElement('canvas'); c.width = 32; c.height = 18;
        const x = c.getContext('2d'); x.drawImage(pcImg, 0, 0, 32, 18);
        const d = x.getImageData(0, 0, 32, 18).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
        dark = sum / (d.length / 4) < 28;
        sig = Array.from(d).join(',');
      } catch { sig = ''; }
      pcSame = sig && sig !== pcSig ? 0 : pcSame + 1;
      pcSig = sig;
      if (pcSame === 0) {
        setBadge(true);
        if (dark && badgeText) badgeText.textContent = 'LIVE · темно';
      } else {
        setBadge(false, 'IMG');
        if (pcSame >= 2) { pcSame = 0; videoFailed('Кадр застыл, переподключаемся…'); retryAt = Date.now() + 1500; }
      }
    }, 3000);
    let snapImg = null;
    function stopVideo() {
      if (snapImg) { snapImg.remove(); snapImg = null; }
      if (pcImg) { pcImg.src = ''; pcImg.remove(); pcImg = null; }
      if (hls) { try { hls.destroy(); } catch {} hls = null; }
      if (video) { try { video.pause(); video.removeAttribute('src'); video.load(); } catch {} video.remove(); video = null; }
      liveId = null;
      videoOk = false;
      box.classList.remove('is-video');
    }
    function videoFailed(text) {
      stopVideo();
      retryAt = Date.now() + 3000; // снимков вместо видео не показываем — переподключаемся через 3 с
      if (placeholder) { placeholder.hidden = false; placeholder.textContent = text || 'Видео прервалось, переподключаемся…'; }
      setBadge(false, text && /занят/i.test(text) ? 'Занята' : 'Нет сигнала');
    }
    // Веб-камера домашнего ПК: MJPEG через Home; камера уступается видеозвонку
    async function startPc() {
      if (liveId === 'pc' || Date.now() < retryAt || document.hidden) return;
      liveId = 'pc';
      box.classList.remove('is-archive');
      if (placeholder) { placeholder.hidden = false; placeholder.textContent = 'Подключаем камеру дома…'; }
      try {
        const st = await fetch('/api/camera/pc/status', { cache: 'no-store' });
        const t = st.ok ? await st.text() : '';
        if (liveId !== 'pc') return;
        if (st.status === 403) { videoFailed('Камера дома — только для владельца'); retryAt = Date.now() + 60000; return; }
        if (t === 'busy') { videoFailed('Камера дома занята видеозвонком'); retryAt = Date.now() + 10000; return; }
      } catch {}
      const im = document.createElement('img');
      im.className = 'home-camera__video home-camera__pc';
      im.alt = 'Камера дома, живое видео';
      im.onload = () => {
        if (pcImg !== im) return;
        videoOk = true;
        pcSince = Date.now(); pcSame = 0; pcSig = '';
        box.style.setProperty('--cam-hw', String(im.naturalHeight / im.naturalWidth || 0.5625));
        box.classList.add('is-video', 'is-pc');
        setBadge(true);
        if (placeholder) placeholder.hidden = true;
        showForm(false);
      };
      im.onerror = () => { if (pcImg === im) { videoFailed('Камера дома занята видеозвонком или недоступна'); retryAt = Date.now() + 10000; } };
      pcImg = im;
      box.append(im);
      buildControls();
      im.src = '/api/camera/pc/stream.mjpg?t=' + Date.now();
    }
    async function startVideo(id) {
      if (id === 'pc') { if (liveId !== 'pc') stopVideo(); return startPc(); }
      box.classList.remove('is-pc');
      if (liveId === 'pc') stopVideo();
      const key = archiveFrom ? id + '@' + archiveFrom : id;
      if (liveId === key || Date.now() < retryAt || document.hidden) return;
      liveId = key;
      const isArchive = !!archiveFrom;
      const src = '/api/camera/' + encodeURIComponent(id) + (isArchive ? '/archive.m3u8?from=' + archiveFrom + '&dur=3600' : '/live.m3u8');
      const v = document.createElement('video');
      v.className = 'home-camera__video';
      v.muted = true;
      v.autoplay = true;
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      v.setAttribute('aria-label', isArchive ? 'Камера, запись из архива' : 'Камера, живое видео');
      if (isArchive) v.controls = true; // перемотка по часу записи — штатной шкалой плеера
      box.classList.toggle('is-archive', isArchive);
      video = v;
      box.append(v);
      if (!isArchive) {
        // Пока видео подключается (на телефоне это 5–20 с), показываем последний кадр камеры — тот же доступ, что у видео.
        // Только до первого кадра видео: при обрыве кадр убирается вместе с видео (stopVideo), старых снимков вместо видео нет.
        const sn = new Image();
        sn.className = 'home-camera__img home-camera__snap';
        sn.alt = '';
        sn.decoding = 'async';
        sn.onload = () => {
          if (video !== v || videoOk) return;
          if (snapImg) snapImg.remove();
          snapImg = sn;
          box.insertBefore(sn, v);
          if (placeholder) placeholder.hidden = true;
          if (sn.naturalWidth && sn.naturalHeight && !v.videoWidth) box.style.setProperty('--cam-hw', String(sn.naturalHeight / sn.naturalWidth));
        };
        sn.src = '/api/camera/' + encodeURIComponent(id) + '/snapshot.jpg?t=' + Date.now();
      }
      buildControls();
      ctl.setSnd();
      v.addEventListener('canplay', () => { if (video === v && !videoOk) nudge(v); });
      v.addEventListener('loadedmetadata', () => { if (v.videoWidth && v.videoHeight) box.style.setProperty('--cam-hw', String(v.videoHeight / v.videoWidth)); });
      v.addEventListener('playing', () => {
        if (video !== v) return;
        videoOk = true;
        box.classList.add('is-video');
        if (snapImg) { const sn = snapImg; snapImg = null; setTimeout(() => sn.remove(), 400); } // видео проявляется поверх за 0,3 с
        if (isArchive) setBadge(false, 'Архив'); else setBadge(true);
        if (placeholder) placeholder.hidden = true;
        showForm(false);
      });
      try {
        const Hls = await loadHls().catch(() => null);
        if (video !== v) return;
        if (Hls && Hls.isSupported()) {
          hls = new Hls({ liveSyncDurationCount: 3, liveMaxLatencyDurationCount: 8, maxBufferLength: 30, backBufferLength: 10, manifestLoadingMaxRetry: 6, levelLoadingMaxRetry: 8, fragLoadingMaxRetry: 8 });
          hls.on(Hls.Events.ERROR, (_e, d) => {
            if (!d || !d.fatal) return;
            if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { try { hls.recoverMediaError(); return; } catch {} }
            videoFailed();
          });
          hls.loadSource(src);
          hls.attachMedia(v);
        } else if (v.canPlayType('application/vnd.apple.mpegurl')) {
          v.addEventListener('error', () => videoFailed());
          v.src = src;
        } else { videoFailed(); return; }
        v.play().catch(() => {});
        // Автозапуск заблокирован (экономия заряда/трафика на телефоне) — кнопка «Смотреть»
        window.setTimeout(() => {
          if (video !== v || videoOk || !v.paused) return;
          const play = document.createElement('button');
          play.type = 'button';
          play.className = 'home-camera__play';
          play.textContent = '▶ Смотреть видео';
          play.addEventListener('click', () => { v.play().catch(() => {}); play.remove(); });
          v.addEventListener('playing', () => play.remove(), { once: true });
          box.append(play);
        }, 6000);
      } catch { videoFailed(); }
    }
    // Застыло (нет кадров > 20 с) — перезапуск
    // Время воспроизведения вне буфера (дыра в начале потока Уфанета) — перепрыгиваем к буферу
    const nudge = (vv) => {
      const b = vv.buffered;
      if (!b.length) return false;
      for (let i = 0; i < b.length; i++) if (vv.currentTime >= b.start(i) - 0.05 && vv.currentTime < b.end(i) - 0.2) return false;
      const i = b.length - 1;
      vv.currentTime = Math.max(b.start(i) + 0.1, b.end(i) - 8);
      vv.play().catch(() => {});
      return true;
    };
    let lastT = -1, stuck = 0, startWait = 0;
    setInterval(() => {
      // Видео создано, но так и не пошло: подталкиваем, через 16 с пересоздаём
      if (video && !videoOk && !document.hidden && !archiveFrom) {
        startWait += 4;
        nudge(video);
        if (startWait >= 16) { startWait = 0; videoFailed(); retryAt = 0; refreshCamera(); }
        return;
      }
      startWait = 0;
      if (video && videoOk && !archiveFrom) setBadge(video.currentTime !== lastT, 'IMG');
      if (video && videoOk && video.currentTime === lastT && !video.paused && nudge(video)) { stuck = 0; return; }
      if (!video || !videoOk || document.hidden || archiveFrom) { stuck = 0; return; }
      if (video.currentTime === lastT && !video.paused) stuck += 4; else stuck = 0;
      lastT = video.currentTime;
      if (stuck >= 12) { stuck = 0; videoFailed(); retryAt = 0; refreshCamera(); }
    }, 5000);

    // ---- Архив выбранной камеры: время начала -> час записи (VOD через Home), «Прямой эфир» — назад ----
    let archiveFrom = 0;
    let currentCamId = '';
    const card = box.closest('.home-card');
    const archiveBtn = card && card.querySelector('[data-cam-archive]');
    const archiveLabel = archiveBtn && archiveBtn.querySelector('span');
    let arcPanel = null;
    const pad2 = (n) => String(n).padStart(2, '0');
    const toLocalInput = (sec) => { const d = new Date(sec * 1000); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
    function restartVideo() {
      stopVideo();
      retryAt = 0;
      if (img) { img.remove(); img = null; }
      if (placeholder) { placeholder.hidden = false; placeholder.textContent = archiveFrom ? 'Загружаем запись…' : 'Подключаем камеру…'; }
      setBadge(false, archiveFrom ? 'Архив' : 'Загрузка');
      refreshCamera();
    }
    function buildArchivePanel() {
      const pnl = document.createElement('div');
      pnl.className = 'home-camera-archive';
      pnl.hidden = true;
      const lbl = document.createElement('label');
      lbl.className = 'home-camera-archive__label';
      lbl.textContent = 'Запись с';
      const inp = document.createElement('input');
      inp.type = 'datetime-local';
      inp.className = 'rl-input home-camera-archive__time';
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'rl-btn rl-btn--sm rl-btn--primary';
      go.textContent = 'Смотреть';
      const quick = document.createElement('div');
      quick.className = 'home-camera-archive__quick';
      const msg = document.createElement('p');
      msg.className = 'home-camera-archive__msg';
      const play = (sec) => {
        archiveFrom = Math.floor(sec);
        inp.value = toLocalInput(archiveFrom);
        msg.textContent = 'Час записи с ' + new Date(archiveFrom * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + '. Перематывайте шкалой плеера.';
        restartVideo();
      };
      for (const [t, sec] of [['−15 мин', 900], ['−1 ч', 3600], ['−3 ч', 10800], ['−12 ч', 43200]]) {
        const q = document.createElement('button');
        q.type = 'button';
        q.className = 'rl-btn rl-btn--sm';
        q.textContent = t;
        q.addEventListener('click', () => play(Date.now() / 1000 - sec));
        quick.append(q);
      }
      go.addEventListener('click', () => { const t = new Date(inp.value).getTime(); if (t) play(t / 1000); });
      lbl.append(inp);
      pnl.append(lbl, go, quick, msg);
      pnl.load = async () => {
        msg.textContent = 'Проверяем архив…';
        try {
          const r = await fetch('/api/camera/' + encodeURIComponent(currentCamId) + '/archive/range', { cache: 'no-store' });
          const d = r.ok ? await r.json() : null;
          if (!d || !d.from) { msg.textContent = 'Архив этой камеры недоступен.'; return false; }
          inp.min = toLocalInput(d.from);
          inp.max = toLocalInput(d.to);
          const days = Math.max(1, Math.round((d.to - d.from) / 86400));
          msg.textContent = 'Архив хранится ' + days + ' дн. Выберите время или кнопку ниже.';
          if (!inp.value) inp.value = toLocalInput(d.to - 3600);
          return true;
        } catch { msg.textContent = 'Архив не отвечает, попробуйте позже.'; return false; }
      };
      return pnl;
    }
    function setArchiveMode(on) {
      if (!arcPanel) { arcPanel = buildArchivePanel(); box.after(arcPanel); }
      arcPanel.hidden = !on;
      if (archiveBtn) { (archiveLabel || archiveBtn).textContent = on ? 'Прямой эфир' : 'Архив'; archiveBtn.classList.toggle('is-on', on); }
      if (on) { arcPanel.load(); }
      else if (archiveFrom) { archiveFrom = 0; restartVideo(); }
    }
    if (archiveBtn) archiveBtn.addEventListener('click', () => setArchiveMode(!arcPanel || arcPanel.hidden));

    // ---- Выбор камеры договора: выпадающий список в шапке карточки, выбор запоминается ----
    const CAM_KEY = 'rl.home.camera';
    let camSelect = null;
    let pcChosen = false;
    const head = box.closest('.home-card') && box.closest('.home-card').querySelector('.home-card__head');
    const headTitle = head && head.querySelector('.home-card__title');
    // Подписи камер: у Уфанета «1, Камера 5» — номер подъезда стоит первым
    const camLabel = (c, i) => { if (c.id === 'pc') return 'Камера дома (ПК)'; const m = String(c.title || '').match(/^\s*(\d+)\s*,/); return (m ? m[1] : String(i + 1)) + ' подъезд'; };
    function pickCamera(cams) {
      let saved = '';
      try { saved = localStorage.getItem(CAM_KEY) || ''; } catch {}
      cams = cams.concat([{ id: 'pc', title: 'Камера дома (ПК)' }]);
      const screenOk = !!document.querySelector('.home-screen-cta:not([hidden])');
      // по умолчанию — 3 подъезд; камеру ПК не запоминаем (чтобы забытая вкладка не держала камеру звонков)
      const cam = cams.find((c) => String(c.id) === saved && c.id !== 'pc') || cams.find((c) => /^\s*3\s*,/.test(String(c.title || ''))) || cams[0];
      if (currentCamId && currentCamId !== String(cam.id) && arcPanel && !arcPanel.hidden) { currentCamId = String(cam.id); arcPanel.load(); }
      currentCamId = String(cam.id);
      const sig = cams.map((c) => c.id + '\u0001' + (c.title || '')).join('\u0002');
      const chosen = pcChosen ? cams.find((c) => c.id === 'pc') : cam;
      if (cams.length > 1 && head) {
        if (!camSelect) {
          camSelect = document.createElement('select');
          camSelect.className = 'rl-input home-camera__select';
          camSelect.setAttribute('aria-label', 'Камера');
          camSelect.addEventListener('change', () => {
            // «Экран сервера» — не камера: открываем экран (как кнопка рядом с «Позвонить»), выбор камеры не меняем
            if (camSelect.value === 'screen') {
              camSelect.value = camSelect.dataset.cur || '';
              window.open('/api/screen/open', '_blank', 'noopener');
              return;
            }
            try { if (camSelect.value !== 'pc') localStorage.setItem(CAM_KEY, camSelect.value); } catch {}
            pcChosen = camSelect.value === 'pc';
            stopVideo();
            retryAt = 0;
            if (img) { img.remove(); img = null; }
            if (placeholder) { placeholder.hidden = false; placeholder.textContent = 'Подключаем камеру…'; }
            setBadge(false, 'Загрузка');
            refreshCamera();
          });
          if (headTitle) headTitle.after(camSelect); else head.prepend(camSelect);
        }
        if (camSelect.dataset.sig !== sig) {
          camSelect.dataset.sig = sig;
          camSelect.replaceChildren(...cams.map((c, i) => {
            const o = document.createElement('option');
            o.value = String(c.id);
            o.textContent = camLabel(c, i);
            return o;
          }));
          if (screenOk) {
            const o = document.createElement('option');
            o.value = 'screen';
            o.textContent = 'Экран сервера ↗';
            camSelect.append(o);
          }
        }
        camSelect.value = String(chosen.id);
        camSelect.dataset.cur = camSelect.value;
      }
      if (headTitle) headTitle.textContent = chosen.id === 'pc' ? 'Камера дома (ПК)' : 'Камера · ' + camLabel(chosen, cams.indexOf(chosen));
      return chosen;
    }

    function showPlaceholder(text) {
      stopVideo();
      if (img) { img.remove(); img = null; }
      if (placeholder) {
        placeholder.hidden = false;
        placeholder.textContent = text;
      }
    }

    async function refreshCamera() {
      if (document.hidden) return;
      if (videoOk) return; // видео идёт — опрашивать незачем (за застыванием следит отдельный таймер)
      // Пока владелец вводит договор/пароль, карточку не перерисовываем
      if (form && !form.hidden && (form.contains(document.activeElement) || form.querySelector('[aria-busy]') || form.querySelector('.home-camera__login-phone').childElementCount)) return;
      try {
        const res = await fetch('/api/camera', { cache: 'no-store' });
        let data = null;
        try { data = await res.json(); } catch {}

        if (res.ok && data && Array.isArray(data.cameras) && data.cameras.length > 0) {
          const cam = pickCamera(data.cameras);
          if (!video && !pcImg && placeholder && Date.now() >= retryAt) { placeholder.hidden = false; placeholder.textContent = 'Подключаем видео…'; }
          startVideo(String(cam.id));
          showForm(false);
          return;
        }
        if (video || pcImg) return; // видео уже подключается — временную ошибку списка камер не показываем

        const notLoggedIn = res.status === 503 || (data && data.error === 'not logged in');
        let text = originalText;
        if (notLoggedIn) text = 'Камера не подключена: нужен вход в Уфанет';
        else if (res.status === 502) text = 'Камера недоступна: ' + ((data && data.error) || 'Уфанет не отвечает');
        else if (res.status === 401) text = 'Вход в Redline ID истёк — обновите страницу';
        else if (res.ok) text = 'Вход в Уфанет есть, но камер на договоре нет';
        showPlaceholder(text);
        setBadge(false, notLoggedIn ? 'Нет входа' : 'Ошибка ' + res.status);
        showForm(notLoggedIn);
      } catch {
        if (video || pcImg) return;
        showPlaceholder('Нет связи с сервером Home');
        setBadge(false, 'Нет связи');
        showForm(false);
      }
    }

    refreshCamera();
    setInterval(refreshCamera, 3000);
    document.addEventListener('visibilitychange', () => {
      // вкладка скрыта — видео останавливаем (не качаем поток впустую), вернулись — запускаем снова
      if (document.hidden) stopVideo();
      else { retryAt = 0; refreshCamera(); }
    });
  } catch {
    // camera widget must not break other cards
  }
}

// С аккаунта самого экрана дома (home) звонить домой и смотреть его экран бессмысленно — кнопки прячем,
// а вместо них показываем «Позвонить Максу»
async function hideSelfButtons() {
  try {
    const me = await (await fetch('/api/me', { cache: 'no-store' })).json();
    if (me && me.user === 'home') {
      for (const el of document.querySelectorAll('.home-call-cta, .home-call-btn, .home-screen-cta')) el.hidden = true;
      for (const el of document.querySelectorAll('.home-call-max')) el.hidden = false;
    }
  } catch {}
}

// Выход из Redline ID на этом устройстве. Уходим на вход только если сервер подтвердил выход
// Кнопка «Выйти» — внизу меню сервисов (логотип в шапке), оно шлёт событие home:logout
function initLogout() {
  let busy = false;
  window.addEventListener('home:logout', async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch('/auth/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (res.ok) { location.replace('/auth/'); return; }
    } catch {}
    busy = false;
    alert('Не удалось выйти: вы всё ещё в аккаунте');
  });
}

document.addEventListener('DOMContentLoaded', () => {
  hideSelfButtons();
  initLogout();
  initRedhead();
  initCamera();
  initMonitor();
  initWeather();
  initTabsDock();
  initTabs();
  initClock();
  initStatusCard();
  initRoomClimate();
  startSmartPolling();
});

// ===== Дверь подъезда: первое нажатие просит подтверждения, второе открывает =====
(function initDoorButton() {
  const btn = document.querySelector('[data-cam-door]');
  const label = btn && btn.querySelector('span');
  if (!label) return;
  const idle = label.textContent;
  let armedAt = 0;
  let timer = 0;
  const show = (text, ms) => {
    clearTimeout(timer);
    label.textContent = text;
    timer = setTimeout(() => { armedAt = 0; label.textContent = idle; }, ms);
  };
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    const now = Date.now();
    // пауза 400 мс: двойной клик не открывает дверь случайно
    if (!armedAt || now - armedAt > 4000) { armedAt = now; show('Точно открыть?', 4000); return; }
    if (now - armedAt < 400) return;
    armedAt = 0;
    btn.disabled = true;
    show('Открываем…', 30000);
    try {
      const t0 = performance.now();
      const r = await fetch('/api/camera/door', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Home': '1' }, body: '{}' });
      const sec = String(Math.round((performance.now() - t0) / 100) / 10).replace('.', ',');
      show(r.ok ? 'Открыто · ' + sec + ' с' : r.status === 403 ? 'Только владелец' : 'Не открылось', 4000);
    } catch {
      show('Нет связи', 4000);
    }
    btn.disabled = false;
  });
})();

// ===== Выключение домашнего сервера (только владелец; кнопка на вкладке «Мониторинг») =====
function initPower() {
  const btn = document.getElementById('powerBtn');
  const dlg = document.getElementById('powerDialog');
  if (!btn || !dlg) return;
  const ok = document.getElementById('powerConfirm');
  const cancel = document.getElementById('powerCancel');
  const msg = document.getElementById('powerMsg');
  btn.addEventListener('click', () => {
    msg.textContent = ''; msg.className = 'home-power__msg';
    ok.disabled = false; ok.style.display = ''; cancel.textContent = 'Отмена';
    dlg.showModal();
    cancel.focus(); // по умолчанию — «Отмена», случайный Enter ничего не выключит
  });
  cancel.addEventListener('click', () => dlg.close());
  ok.addEventListener('click', async () => {
    ok.disabled = true;
    msg.className = 'home-power__msg'; msg.textContent = 'Отправляю…';
    try {
      const res = await fetch('/api/power/shutdown', {
        method: 'POST',
        headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'выключить' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'ошибка ' + res.status);
      msg.classList.add('is-ok');
      msg.textContent = 'Сервер выключается. Через минуту сайты перестанут открываться.';
      ok.style.display = 'none'; cancel.textContent = 'Закрыть';
    } catch (e) {
      msg.classList.add('is-err');
      msg.textContent = 'Не получилось: ' + (e.message || 'нет связи');
      ok.disabled = false;
    }
  });
}
initPower();


// ===== Подгонка главной под экран =====
// Ширина левой колонки считается из высоты камеры и пропорций видео (--cam-hw), чтобы у видео не было чёрных полос.
// Правой колонке остаётся не меньше 380 px; на высоком экране камера становится ниже, а остаток высоты забирает RedHead.
(function initMainFit() {
  const panel = document.querySelector('.home-panel[data-panel="main"]');
  const left = document.getElementById('homeMainLeft');
  const card = left && left.querySelector('.home-card--media');
  const cam = card && card.querySelector('.home-camera');
  const rh = left && left.querySelector('.home-card--span');
  if (!panel || !cam || !rh) return;
  const RIGHT_MIN = 380;
  let busy = false, last = '';
  const fit = () => {
    // Вкладка скрыта: ничего не трогаем — посчитаем, когда её откроют.
    // (Раньше тут ширина сбрасывалась, а при возврате на главную совпадала с запомненной и не ставилась заново:
    //  камера растягивалась на всю ширину с чёрными полосами.)
    if (busy || panel.hidden || !panel.clientWidth) return;
    if (!matchMedia('(min-width: 1100px)').matches) {
      last = ''; panel.style.removeProperty('--main-left'); card.style.removeProperty('flex'); card.style.removeProperty('height'); rh.classList.remove('is-grow'); return;
    }
    busy = true;
    const ps = getComputedStyle(panel);
    const total = panel.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight) - (parseFloat(ps.columnGap) || 20);
    const gap = parseFloat(getComputedStyle(left).rowGap) || 20;
    const hw = parseFloat(getComputedStyle(cam).getPropertyValue('--cam-hw')) || 0.75;
    const extraW = card.offsetWidth - cam.offsetWidth;
    const extraH = card.offsetHeight - cam.offsetHeight;
    // RedHead по содержимому (не по растянутой высоте), камере — остальное
    const rs = getComputedStyle(rh);
    const kids = rh.children;
    const rhH = kids.length ? kids[kids.length - 1].getBoundingClientRect().bottom - kids[0].getBoundingClientRect().top
      + parseFloat(rs.paddingTop) + parseFloat(rs.paddingBottom) + parseFloat(rs.borderTopWidth) + parseFloat(rs.borderBottomWidth) : rh.offsetHeight;
    const camH = left.clientHeight - rhH - gap - extraH;
    let want = camH / hw + extraW;
    const max = total - RIGHT_MIN, min = total * 0.35;
    let width = Math.round(Math.max(min, Math.min(max, want)));
    let height = '';
    if (want > max) height = Math.round((width - extraW) * hw + extraH) + 'px'; // высокий экран: камеру ниже, без полос сверху и снизу
    const key = width + '|' + height;
    if (key !== last || !panel.style.getPropertyValue('--main-left')) {
      last = key;
      panel.style.setProperty('--main-left', width + 'px');
      if (height) { card.style.flex = '0 0 auto'; card.style.height = height; } else { card.style.removeProperty('flex'); card.style.removeProperty('height'); }
      rh.classList.toggle('is-grow', !!height);
    }
    busy = false;
  };
  let tm = 0;
  const later = () => { clearTimeout(tm); tm = setTimeout(fit, 30); };
  if (window.ResizeObserver) { const ro = new ResizeObserver(() => { fit(); later(); }); ro.observe(panel); ro.observe(rh); }
  window.addEventListener('resize', later);
  new MutationObserver(later).observe(cam, { attributes: true, attributeFilter: ['style', 'class'] });
  document.addEventListener('click', (e) => { if (e.target.closest('.home-tab')) setTimeout(later, 60); });
  later();
})();

// ===== Кнопки под видео — всегда один ряд =====
// Если не влезают: убираем вторые слова, потом подписи у вторичных кнопок, в крайнем случае и у «Позвонить».
(function initCamActsFit() {
  const card = document.querySelector('.home-card--media');
  const acts = card && card.querySelector(':scope > .home-card__actions');
  if (!card || !acts) return;
  const LEVELS = ['is-acts-short', 'is-acts-tight', 'is-acts-icons', 'is-acts-tiny'];
  let busy = false;
  // правый отступ ряда занят кнопками звука и полного экрана, поэтому меряем по последней кнопке
  const fits = () => {
    const vis = [...acts.children].filter((e) => !e.hidden && e.offsetWidth);
    if (!vis.length) return true;
    const limit = acts.getBoundingClientRect().right - parseFloat(getComputedStyle(acts).paddingRight);
    return vis[vis.length - 1].getBoundingClientRect().right <= limit + 1;
  };
  const fit = () => {
    if (busy || !acts.clientWidth) return;
    busy = true;
    card.classList.add('is-acts-measure'); // без анимаций, иначе меряется промежуточный размер кнопок
    LEVELS.forEach((c) => card.classList.remove(c));
    for (const c of LEVELS) { if (fits()) break; card.classList.add(c); }
    void acts.offsetWidth;
    card.classList.remove('is-acts-measure');
    busy = false;
  };
  let tm = 0;
  const later = () => { clearTimeout(tm); tm = setTimeout(fit, 30); };
  if (window.ResizeObserver) new ResizeObserver(() => { fit(); later(); }).observe(card); // сразу и ещё раз чуть позже
  new MutationObserver(later).observe(acts, { subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
  window.addEventListener('resize', later);
  document.addEventListener('click', (e) => { if (e.target.closest('.home-tab')) setTimeout(later, 60); });
  later();
})();
