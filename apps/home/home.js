/**
 * Redline Home — логика дашборда.
 * Данные: мониторинг, RedHead и умный дом с локального API.
 */

const TABS = document.querySelectorAll('.rl-nav__link[role="tab"]');
const PANELS = document.querySelectorAll('.home-panel[role="tabpanel"]');
const CLOCK_TIME = document.getElementById('clockTime');
const CLOCK_DATE = document.getElementById('clockDate');
const STATUS_CARD = document.querySelector('[data-switch-tab="monitor"]');

function initTabs() {
  let saved = localStorage.getItem('home-tab') || 'main';
  const savedBtn = document.querySelector('.rl-nav__link[role="tab"][data-panel="' + saved + '"]');
  if (!savedBtn || savedBtn.hidden) saved = 'main';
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
  if (STATUS_CARD) {
    STATUS_CARD.addEventListener('click', () => activateTab('monitor'));
    STATUS_CARD.style.cursor = 'pointer';
  }
}

// ===== Погода: Open-Meteo, 3 города одним запросом, без ключа =====
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=60.7585,59.9386,54.4815&longitude=72.8364,30.3141,53.4710'
  + '&current=temperature_2m,weather_code,wind_speed_10m&hourly=temperature_2m,weather_code'
  + '&daily=temperature_2m_max,temperature_2m_min,weather_code'
  + '&wind_speed_unit=ms&timezone=auto&forecast_days=4';

function fmtTemp(t) {
  const r = Math.round(t);
  return (r > 0 ? '+' : r < 0 ? '\u2212' : '') + Math.abs(r) + '\u00B0';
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
  const sun = '<svg class="w-icon w-icon--sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';
  const cloud = '<svg class="w-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';
  const fog = '<svg class="w-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14h16M4 18h16M4 10h16M6 6h12"/></svg>';
  const rain = '<svg class="w-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 13v8M8 13v8M12 15v8"/><path d="M20 16.58A5 5 0 0 0 18 7h-1.26A8 8 0 1 0 4 15.25"/></svg>';
  const snow = '<svg class="w-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10 20-1.25-2.5L6 18M14 20l1.25-2.5L18 18M10 4 8.75 6.5 6 6M14 4l1.25 2.5L18 6"/><path d="m17 21-3-6h-4M17 3l-3 6 1.5 3M2 12h6.5L10 9M20 10l-1.5 2 1.5 2M22 12h-6.5L14 15M4 10l1.5 2L4 14M7 21l3-6-1.5-3M7 3l3 6h4"/></svg>';
  const storm = '<svg class="w-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 16.326A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 .5 8.973"/><path d="m13 12-3 5h4l-3 5"/></svg>';
  if (code === 0) return sun;
  if (code >= 1 && code <= 3) return cloud;
  if (code === 45 || code === 48) return fog;
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return rain;
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return snow;
  if (code >= 95 && code <= 99) return storm;
  return cloud;
}

function renderMainCity(box, d) {
  const cur = d.current;
  box.querySelector('.home-weather__temp').textContent = fmtTemp(cur.temperature_2m);
  box.querySelector('.home-weather__desc').textContent =
    weatherText(cur.weather_code) + ', ' + Math.round(cur.wind_speed_10m) + ' м/с';

  const times = d.hourly.time;
  let start = times.findIndex(t => t > cur.time);
  if (start < 0) start = 0;
  const hours = box.querySelectorAll('.home-weather__hour');
  hours.forEach((el, i) => {
    const idx = start + i * 3;
    if (idx >= times.length) return;
    el.querySelector('.home-weather__hour-time').textContent = times[idx].slice(11, 13) + ':00';
    el.querySelector('.home-weather__hour-temp').textContent = fmtTemp(d.hourly.temperature_2m[idx]);
    el.querySelector('.home-weather__hour-icon').innerHTML = weatherIcon(d.hourly.weather_code[idx]);
  });

  const dailyWrap = document.getElementById('weatherDaily');
  if (dailyWrap && d.daily && Array.isArray(d.daily.time)) {
    const tz = d.timezone || 'Europe/Moscow';
    dailyWrap.replaceChildren();
    for (let i = 1; i <= 3 && i < d.daily.time.length; i++) {
      const date = new Date(d.daily.time[i] + 'T12:00:00');
      const dayName = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: tz }).format(date).replace('.', '');
      const row = document.createElement('div');
      row.className = 'home-weather__day';
      const name = document.createElement('span');
      name.className = 'home-weather__day-name';
      name.textContent = dayName;
      const icon = document.createElement('span');
      icon.className = 'home-weather__day-icon';
      icon.innerHTML = weatherIcon(d.daily.weather_code[i]);
      const temps = document.createElement('span');
      temps.className = 'home-weather__day-temps';
      const max = fmtTemp(d.daily.temperature_2m_max[i]);
      const min = fmtTemp(d.daily.temperature_2m_min[i]);
      temps.innerHTML = max + ' <span class="home-weather__day-min">/ ' + min + '</span>';
      row.append(name, icon, temps);
      dailyWrap.append(row);
    }
  }
}

function renderCompactCity(box, d) {
  const cur = d.current;
  box.querySelector('.home-weather__temp').textContent = fmtTemp(cur.temperature_2m);
  box.querySelector('.home-weather__desc').textContent = weatherText(cur.weather_code);
  const icon = box.querySelector('.home-weather__row-icon');
  if (icon) icon.innerHTML = weatherIcon(cur.weather_code);
}

function renderCity(box, d, index) {
  if (index === 0) renderMainCity(box, d);
  else renderCompactCity(box, d);
}

async function updateWeather() {
  const errEl = document.getElementById('weatherError');
  try {
    const res = await fetch(WEATHER_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const list = Array.isArray(data) ? data : [data];
    document.querySelectorAll('.home-weather__city').forEach((box, i) => {
      if (list[i]) renderCity(box, list[i], i);
    });
    if (errEl) errEl.hidden = true;
  } catch (err) {
    console.error('Погода: не удалось загрузить', err);
    if (errEl) errEl.hidden = false;
  }
}

function initWeather() {
  updateWeather();
  setInterval(updateWeather, 15 * 60 * 1000);
}

// ===== Мониторинг: реальные данные с /api/monitor =====
function mkEl(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

function mkDot(ok) {
  return mkEl('span', null, 'home-status__dot' + (ok ? '' : ' is-bad'));
}

function setSummary(key, ok, text) {
  const li = document.querySelector('[data-sum="' + key + '"]');
  if (!li) return;
  li.querySelector('.home-status__dot').classList.toggle('is-bad', !ok);
  li.querySelector('.home-status__text').textContent = text;
}

function renderList(ul, rows) {
  ul.replaceChildren(...rows);
}

// Формат скорости: байты/с -> «N КБ/с» или «N МБ/с»
function fmtRate(b) {
  const v = Number(b) || 0;
  return v >= 1048576 ? (v / 1048576).toFixed(1) + ' МБ/с' : (v / 1024).toFixed(1) + ' КБ/с';
}

// Заполняет метрики ЦП/Память/Диск/Трафик в карточке сервера (карточка — ближайший article к бейджу)
function renderStats(k, stats) {
  const badge = document.querySelector('[data-badge="' + k + '"]');
  const card = badge && badge.closest('article');
  if (!card) return;
  const metrics = card.querySelector('.home-monitor__metrics');
  const rows = card.querySelectorAll('.home-monitor__metrics li');
  const note = card.querySelector('p.home-monitor__detail:not([data-ping])');
  const fresh = stats && typeof stats.age === 'number' && stats.age < 300;
  const clamp = (n) => Math.max(0, Math.min(100, Number(n) || 0));
  const set = (i, text, pct) => {
    const r = rows[i];
    if (!r) return;
    const value = clamp(pct);
    r.querySelector('.home-monitor__value').textContent = text;
    r.querySelector('.home-monitor__bar').style.setProperty('--p', value + '%');
    r.classList.toggle('is-warn', value >= 70 && value <= 90);
    r.classList.toggle('is-bad', value > 90);
  };
  if (fresh) {
    set(0, Math.round(clamp(stats.cpu)) + ' %', clamp(stats.cpu));
    set(1, Math.round(clamp(stats.mem)) + ' %', clamp(stats.mem));
    set(2, Math.round(clamp(stats.disk)) + ' %', clamp(stats.disk));
    const rx = Number(stats.rx) || 0, tx = Number(stats.tx) || 0;
    set(3, '↓ ' + fmtRate(rx) + ' ↑ ' + fmtRate(tx), Math.min(100, (rx + tx) / 12.5e6 * 100));
    if (metrics) metrics.hidden = false;
    if (note) note.hidden = true;
  } else {
    for (let i = 0; i < 4; i++) set(i, '—', 0);
    if (metrics) metrics.hidden = true;
    if (note) note.hidden = false;
  }
}

function renderMonitor(d) {
  const s = d.summary || {};
  const srv = (k) => {
    const x = s[k] || {};
    const ok = !!x.ok;
    setSummary(k, ok, (ok ? 'онлайн' : 'недоступен') + (x.ms != null ? ' · ' + x.ms + ' мс' : ''));
    const b = document.querySelector('[data-badge="' + k + '"]');
    if (b) {
      b.textContent = ok ? 'онлайн' : 'недоступен';
      b.classList.toggle('is-bad', !ok);
    }
    const p = document.querySelector('[data-ping="' + k + '"]');
    if (p) p.textContent = 'Пинг ' + (x.ms != null ? x.ms : '—') + ' мс';
    return ok;
  };
  const fornexOk = srv('fornex');
  const relayOk = srv('relay');
  renderStats('fornex', (s.fornex || {}).stats);
  renderStats('relay', (s.relay || {}).stats);
  const v = s.vpn || {};
  const vpnOk = v.total > 0 && v.up === v.total;
  setSummary('vpn', vpnOk, (v.up ?? '—') + ' из ' + (v.total ?? '—'));
  const st = s.sites || {};
  const sitesOk = st.total > 0 && st.up === st.total;
  setSummary('sites', sitesOk, (st.up ?? '—') + ' из ' + (st.total ?? '—'));

  const sum = document.getElementById('statusSummary');
  if (sum) {
    const allOk = fornexOk && relayOk && vpnOk && sitesOk;
    sum.textContent = allOk ? 'Всё работает' : 'Есть проблемы';
    sum.className = 'home-status__summary ' + (allOk ? 'is-ok' : 'is-bad');
  }

  const checks = d.checks || [];
  renderList(document.getElementById('vpnList'), checks.filter(c => c.group === 'vpn').map(c => {
    const li = mkEl('li');
    li.append(mkDot(c.ok), mkEl('span', c.title, 'home-monitor__row-name'),
      mkEl('span', c.detail || 'работает', 'home-monitor__row-detail'));
    return li;
  }));
  renderList(document.getElementById('sitesList'), checks.filter(c => c.group === 'sites').map(c => {
    const li = mkEl('li');
    li.append(mkDot(c.ok), mkEl('span', c.title, 'home-monitor__row-name'),
      mkEl('span', c.detail || (c.ms != null ? c.ms + ' мс' : ''), 'home-monitor__row-detail'));
    return li;
  }));
  const ev = d.events || [];
  renderList(document.getElementById('eventsList'), ev.length ? ev.map(e => {
    const li = mkEl('li');
    li.append(mkEl('time', e.time),
      mkEl('span', e.title + ' ' + (e.ok ? 'восстановлено' : 'упало') + (e.detail ? ' · ' + e.detail : '')));
    return li;
  }) : [mkEl('li', 'Событий нет — всё работало', 'home-events__empty')]);

  if (d.updated) {
    const t = new Date(d.updated);
    if (!isNaN(t)) {
      document.getElementById('monUpdated').textContent = 'обновлено ' +
        t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', hour12: false });
    }
  }
}

async function updateMonitor() {
  const err = document.getElementById('statusErr');
  try {
    const res = await fetch('/api/monitor', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    renderMonitor(await res.json());
    err.hidden = true;
  } catch (e) {
    // Оставляем последние данные, показываем пометку
    err.hidden = false;
  }
}

function initMonitor() {
  updateMonitor();
  setInterval(updateMonitor, 30000);
}

// ===== Умный дом: устройства из Home Assistant =====
let smartTimer = null;
let smartLoading = false;

function smartStateText(dev) {
  if (dev.on) return 'включено';
  if (dev.state === 'off') return 'выключено';
  return dev.state || '—';
}

const SMART_SVG_ATTRS = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const SMART_HOME_ICON = '<svg ' + SMART_SVG_ATTRS + '><path d="m3 10 9-7 9 7"/><path d="M5 9v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="M9 21v-7h6v7"/></svg>';

function smartDeviceIcon(domain) {
  const attrs = SMART_SVG_ATTRS;
  switch (domain) {
    case 'light': return '<svg ' + attrs + '><path d="M9 18h6"/><path d="M10 22h4"/><path d="M15.1 14c.2-1 .6-1.7 1.4-2.5A4.7 4.7 0 0 0 18 8a6 6 0 0 0-12 0c0 1 .2 2.2 1.5 3.5.8.8 1.2 1.5 1.4 2.5"/></svg>';
    case 'switch':
    case 'outlet': return '<svg ' + attrs + '><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>';
    case 'fan': return '<svg ' + attrs + '><circle cx="12" cy="12" r="2"/><path d="M12 10c0-3 1-5 3-5s2 3 0 5"/><path d="M10 13c-3 0-5 1-5 3s3 2 5 0"/><path d="M14 13c3 0 5 1 5 3s-3 2-5 0"/></svg>';
    case 'climate':
    case 'humidifier': return '<svg ' + attrs + '><path d="M7 16.3c2.2 0 4-1.8 4-4.1 0-1.1-.6-2.2-1.7-3.2L7 6.3S4.7 8.8 3.7 10S2 13.1 2 14.3a5 5 0 0 0 5 5Z"/><path d="M16.5 21c1.9 0 3.5-1.6 3.5-3.5 0-.9-.4-1.9-1.2-2.7L16.5 11l-2.8 3.8c-.8.8-1.2 1.8-1.2 2.7 0 1.9 1.6 3.5 3.5 3.5Z"/></svg>';
    case 'sensor': return '<svg ' + attrs + '><path d="M14 14.8V3.5a2.5 2.5 0 0 0-5 0v11.3a4.5 4.5 0 1 0 5 0Z"/></svg>';
    default: return '<svg ' + attrs + '><path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/></svg>';
  }
}

function setSmartMessage(reason) {
  const box = document.getElementById('smartStatus');
  if (!box) return;
  box.replaceChildren();
  box.hidden = false;
  box.className = 'home-smart__status';
  const card = mkEl('div', null, 'home-smart__empty');
  card.innerHTML = SMART_HOME_ICON;
  card.append(mkEl('p', 'Умный дом ещё не подключён', 'home-smart__empty-title'));
  card.append(mkEl('p', 'Настройте Home Assistant на ha.home.redline.surf — устройства появятся здесь сами.', 'home-smart__empty-text'));
  if (reason) card.append(mkEl('p', reason, 'home-smart__empty-reason'));
  box.append(card);
}

function clearSmartMessage() {
  const box = document.getElementById('smartStatus');
  if (!box) return;
  box.hidden = true;
  box.replaceChildren();
}

function renderSmartDevices(devices) {
  const grid = document.getElementById('smartGrid');
  if (!grid) return;
  grid.replaceChildren();
  if (!devices || devices.length === 0) {
    setSmartMessage('Устройства не найдены');
    return;
  }
  clearSmartMessage();
  devices.forEach((dev) => {
    const card = mkEl('article', null, 'rl-card home-card home-device' + (dev.on ? ' is-on' : ''));
    const icon = mkEl('span', null, 'home-device__icon');
    icon.innerHTML = smartDeviceIcon(dev.domain);
    card.append(icon);
    card.append(mkEl('h3', dev.name || dev.id, 'home-device__name'));
    const state = mkEl('div', smartStateText(dev), 'home-device__state');
    state.dataset.state = dev.on ? 'on' : 'off';
    card.append(state);

    const btn = mkEl('button', null, 'home-device__switch');
    btn.type = 'button';
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-checked', dev.on ? 'true' : 'false');
    btn.setAttribute('aria-label', dev.name || dev.id);
    btn.addEventListener('click', () => toggleSmartDevice(dev.id, card, btn));
    card.addEventListener('click', (e) => {
      if (e.target.closest('.home-device__switch')) return;
      toggleSmartDevice(dev.id, card);
    });
    card.append(btn);

    grid.append(card);
  });
}

async function toggleSmartDevice(id, tile, btn) {
  if (btn) btn.disabled = true;
  if (tile) tile.classList.add('is-pending');
  try {
    const res = await fetch('/api/smart/toggle', {
      method: 'POST',
      headers: { 'X-Home': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) {
      let msg = 'Не удалось переключить устройство';
      try {
        const data = await res.json();
        if (data && data.error) msg = data.error;
      } catch {}
      throw new Error(msg);
    }
    await loadSmart(true);
  } catch (e) {
    setSmartMessage(e && e.message ? e.message : 'Home Assistant не отвечает');
  } finally {
    if (btn) btn.disabled = false;
    if (tile) tile.classList.remove('is-pending');
  }
}

async function loadSmart(force) {
  if (smartLoading) return;
  smartLoading = true;
  try {
    const res = await fetch('/api/smart', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data.configured) {
      const grid = document.getElementById('smartGrid');
      if (grid) grid.replaceChildren();
      setSmartMessage('Home Assistant ещё не настроен');
      return;
    }
    renderSmartDevices(data.devices || []);
  } catch (e) {
    if (!force) {
      const grid = document.getElementById('smartGrid');
      if (grid && grid.children.length === 0) {
        setSmartMessage('Home Assistant не отвечает');
      }
    } else {
      setSmartMessage('Home Assistant не отвечает');
    }
  } finally {
    smartLoading = false;
  }
}

function startSmartPolling() {
  loadSmart();
  if (smartTimer) clearInterval(smartTimer);
  smartTimer = setInterval(() => {
    const active = document.querySelector('.rl-nav__link[role="tab"][aria-selected="true"]');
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

// Вкладка «Умный дом» видна, только когда Home Assistant настроен: пустая вкладка только мешает
function setSmartTabVisible(on) {
  const btn = document.querySelector('.rl-nav__link[role="tab"][data-panel="smart"]');
  if (!btn) return;
  btn.hidden = !on;
  if (!on && btn.getAttribute('aria-selected') === 'true') activateTab('main');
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
  // Без датчика карточка не занимает место: погода растягивается на её ряд
  const mainPanel = document.querySelector('.home-panel[data-panel="main"]');
  if (mainPanel) mainPanel.classList.toggle('home-panel--no-room', !hasTemp && !hasHum);
  if (noteEl) {
    if (!hasTemp && !hasHum) {
      noteEl.textContent = 'нет датчика';
      noteEl.classList.add('is-muted');
    } else {
      noteEl.textContent = 'норма 40–60%';
      noteEl.classList.remove('is-muted');
    }
  }
}

async function updateRoomClimate() {
  try {
    const res = await fetch('/api/smart', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    setSmartTabVisible(!!data.configured);
    if (!data.configured || !data.climate) {
      renderRoomClimate(null);
      return;
    }
    renderRoomClimate(data.climate);
  } catch (e) {
    setSmartTabVisible(false);
    // Если датчика/связи нет — показываем прочерки, не ломая остальное
    renderRoomClimate(null);
  }
}

function initRoomClimate() {
  updateRoomClimate();
  setInterval(updateRoomClimate, 5 * 60 * 1000);
}

// ===== Режим настенного экрана =====
function initWakeLock() {
  const request = async () => {
    try {
      if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
      await navigator.wakeLock.request('screen');
    } catch {}
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') request(); });
  request();
}

function initIdleCursor() {
  let timer;
  const reset = () => {
    document.body.classList.remove('home--idle');
    clearTimeout(timer);
    timer = setTimeout(() => document.body.classList.add('home--idle'), 5000);
  };
  ['mousemove', 'touchstart', 'keydown'].forEach((evt) => document.addEventListener(evt, reset, { passive: true }));
  reset();
}

// Режим экрана на стене включается один раз адресом ?wall=1 (запоминается), ?wall=0 — выключить.
// Ночное приглушение только в нём, чтобы ноутбук или телефон вечером не темнели.
function isWallScreen() {
  const q = new URLSearchParams(location.search).get('wall');
  if (q === '1') localStorage.setItem('home-wall', '1');
  if (q === '0') localStorage.removeItem('home-wall');
  return localStorage.getItem('home-wall') === '1';
}

function initNightMode() {
  if (!isWallScreen()) return;
  let wakeTimer;
  const apply = () => {
    const h = new Date().getHours();
    const night = h >= 23 || h < 7;
    document.body.classList.toggle('home--night', night);
    if (!night) {
      document.body.classList.remove('home--wake');
      clearTimeout(wakeTimer);
    }
  };
  const wake = () => {
    if (!document.body.classList.contains('home--night')) return;
    document.body.classList.add('home--wake');
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => document.body.classList.remove('home--wake'), 60000);
  };
  ['click', 'touchstart', 'keydown'].forEach((evt) => document.addEventListener(evt, wake, { passive: true }));
  apply();
  setInterval(apply, 60000);
}

function initBurnIn() {
  const el = document.querySelector('.home');
  if (!el) return;
  const shift = () => {
    if (window.innerWidth < 1100) {
      el.style.transform = '';
      return;
    }
    const r = () => (Math.random() * 4 - 2).toFixed(2);
    el.style.transform = 'translate(' + r() + 'px, ' + r() + 'px)';
  };
  el.style.transition = 'transform 1s';
  shift();
  setInterval(shift, 5 * 60 * 1000);
}

function initVersionWatch() {
  let current = null;
  const check = async () => {
    try {
      const res = await fetch('/api/version', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const v = data && data.version;
      if (!v) return;
      if (current === null) { current = v; return; }
      if (v !== current) location.reload();
    } catch {}
  };
  check();
  setInterval(check, 5 * 60 * 1000);
}

// ===== Камера: снапшот-поллинг через /api/camera =====
const CAMERA_ERR = 'Камера не отвечает';
let cameraState = { id: null, timer: null, pollMs: 3000, loading: false, fails: 0 };

function cameraEls() {
  return {
    section: document.querySelector('.home-panel[data-panel="main"]'),
    img: document.getElementById('cameraImg'),
    title: document.getElementById('cameraTitle'),
    placeholder: document.querySelector('.home-card--camera .home-camera__placeholder'),
    text: document.querySelector('.home-card--camera .home-camera__text'),
    sub: document.querySelector('.home-card--camera .home-camera__sub'),
  };
}

function cameraShowPlaceholder(message, sub) {
  const { img, placeholder, text, sub: subEl } = cameraEls();
  if (img) img.hidden = true;
  if (placeholder) placeholder.hidden = false;
  if (text && message) text.textContent = message;
  if (subEl) {
    subEl.textContent = sub || '';
    subEl.hidden = !sub;
  }
}

function cameraShowImage() {
  const { img, placeholder } = cameraEls();
  if (img) img.hidden = false;
  if (placeholder) placeholder.hidden = true;
}

function cameraStop() {
  if (cameraState.timer) {
    clearTimeout(cameraState.timer);
    cameraState.timer = null;
  }
  cameraState.loading = false;
}

function cameraCanRefresh() {
  const { section } = cameraEls();
  if (!cameraState.id) return false;
  if (document.visibilityState !== 'visible') return false;
  if (!section || section.hidden) return false;
  return true;
}

function cameraSchedule(ms) {
  cameraStop();
  cameraState.timer = setTimeout(cameraTick, ms);
}

function cameraTick() {
  if (!cameraCanRefresh()) {
    cameraSchedule(1000);
    return;
  }
  if (cameraState.loading) {
    cameraSchedule(500);
    return;
  }
  const { img } = cameraEls();
  if (!img) { cameraSchedule(3000); return; }
  const id = cameraState.id;
  const url = '/api/camera/' + encodeURIComponent(id) + '/snapshot.jpg?t=' + Date.now();
  const loader = new Image();
  cameraState.loading = true;
  loader.onload = () => {
    if (cameraState.id !== id) { cameraState.loading = false; return; }
    img.src = loader.src;
    cameraShowImage();
    cameraState.fails = 0;
    cameraState.loading = false;
    cameraSchedule(cameraState.pollMs);
  };
  loader.onerror = () => {
    if (cameraState.id !== id) { cameraState.loading = false; return; }
    cameraState.fails += 1;
    cameraState.loading = false;
    if (cameraState.fails >= 3) {
      cameraShowPlaceholder(CAMERA_ERR, 'попробуем ещё раз');
      cameraSchedule(10000);
    } else {
      cameraSchedule(3000);
    }
  };
  loader.src = url;
}

function cameraSetAvailable(cam) {
  const { section, title } = cameraEls();
  if (section) section.classList.remove('home-panel--no-camera');
  if (title) title.textContent = 'Камера · ' + (cam.title || cam.id);
  cameraState.id = cam.id;
  cameraState.fails = 0;
  cameraShowPlaceholder('Подключаем камеру…', '');
  cameraSchedule(0);
}

function cameraSetUnavailable() {
  const { section, title } = cameraEls();
  cameraStop();
  cameraState.id = null;
  cameraState.fails = 0;
  if (section) section.classList.add('home-panel--no-camera');
  if (title) title.textContent = 'Камера · Подъезд';
  cameraShowPlaceholder('Камера не подключена', 'Видео с камеры Уфанет появится здесь');
}

async function updateCamera() {
  try {
    const res = await fetch('/api/camera', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const cams = Array.isArray(data.cameras) ? data.cameras : [];
    if (data.available && cams.length > 0) {
      const next = cams[0];
      const changed = cameraState.id !== next.id;
      if (changed || !cameraState.timer) cameraSetAvailable(next);
      else if (cameraEls().title) cameraEls().title.textContent = 'Камера · ' + (next.title || next.id);
    } else {
      cameraSetUnavailable();
    }
  } catch {
    // сервис недоступен — считаем камеру выключенной
    if (cameraState.id) cameraSetUnavailable();
  }
}

function initCamera() {
  const { img } = cameraEls();
  if (img) {
    img.addEventListener('click', () => {
      if (img.hidden) return;
      if (img.requestFullscreen) img.requestFullscreen().catch(() => {});
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && cameraState.id) cameraSchedule(0);
  });
  updateCamera();
  setInterval(updateCamera, 60000);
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
  if (text) document.getElementById('rhBody').hidden = true;
  if (text) document.getElementById('rhPhrase').hidden = true;
}

function rhRenderWater(w) {
  if (!w) return;
  const goal = w.goal_ml || 0;
  const pct = goal > 0 ? Math.min(100, Math.round((w.ml / goal) * 100)) : 0;
  document.getElementById('rhWaterBar').style.width = pct + '%';
  document.getElementById('rhWaterText').textContent = rhLiters(w.ml) + ' из ' + rhLiters(goal) + ' л';
  const next = document.getElementById('rhWaterNext');
  const t = w.next_at ? new Date(w.next_at) : null;
  if (t && !isNaN(t)) {
    next.textContent = 'следующее напоминание ' +
      t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', hour12: false });
    next.hidden = false;
  } else {
    next.textContent = '';
    next.hidden = true;
  }
}

function rhRenderFood(f) {
  const wrap = document.getElementById('rhFoodWrap');
  const text = document.getElementById('rhFoodText');
  if (!f) { wrap.hidden = true; text.textContent = ''; return; }
  const kcal = Math.round(f.kcal || 0);
  if (f.kcal_goal) {
    wrap.hidden = false;
    document.getElementById('rhFoodBar').style.width = Math.min(100, Math.round((kcal / f.kcal_goal) * 100)) + '%';
    text.textContent = kcal + ' из ' + f.kcal_goal + ' ккал';
  } else {
    wrap.hidden = true;
    text.textContent = kcal + ' ккал';
  }
}

function rhRenderTasks(tasks) {
  const items = ((tasks && tasks.items) || []).slice(0, 4);
  document.getElementById('rhTasksBox').hidden = items.length === 0;
  document.getElementById('rhTasks').replaceChildren(...items.map(it => {
    const li = mkEl('li', null, it.overdue ? 'is-overdue' : '');
    li.append(mkEl('span', it.title));
    if (it.overdue) li.append(mkEl('span', 'просрочено ' + (it.days_overdue || 0) + ' дн.', 'home-redhead__due'));
    return li;
  }));
}

function rhRender(d) {
  rhShowError('');
  const phrase = document.getElementById('rhPhrase');
  phrase.textContent = d.phrase || '';
  phrase.hidden = !d.phrase;
  rhRenderWater(d.water);
  rhRenderFood(d.food);
  rhRenderTasks(d.tasks);
  const c = document.getElementById('rhCounter');
  if (d.counter && d.counter.label) {
    c.textContent = d.counter.label + ' ' + d.counter.days + ' дн.';
    c.hidden = false;
  } else {
    c.hidden = true;
  }
  const v = document.getElementById('rhVahta');
  v.textContent = (d.vahta_due && d.vahta_due.text) || '';
  v.hidden = !v.textContent;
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
  const btn = document.getElementById('rhWaterBtn');
  btn.disabled = true;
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
    btn.disabled = false;
  }
}

function initRedhead() {
  document.getElementById('rhWaterBtn').addEventListener('click', () => addWater(250));
  updateRedhead();
  setInterval(updateRedhead, 60000);
}

document.addEventListener('DOMContentLoaded', () => {
  initRedhead();
  initMonitor();
  initWeather();
  initTabs();
  initClock();
  initStatusCard();
  initRoomClimate();
  initCamera();
  startSmartPolling();
  initWakeLock();
  initIdleCursor();
  initNightMode();
  initBurnIn();
  initVersionWatch();
});
