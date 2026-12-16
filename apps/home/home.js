/**
 * Redline Home — логика дашборда.
 * Демо-данные, заменить на API.
 */

const TABS = document.querySelectorAll('.rl-nav__link[role="tab"]');
const PANELS = document.querySelectorAll('.home-panel[role="tabpanel"]');
const CLOCK_TIME = document.getElementById('clockTime');
const CLOCK_DATE = document.getElementById('clockDate');
const STATUS_CARD = document.querySelector('[data-switch-tab="monitor"]');
const DEVICE_SWITCHES = document.querySelectorAll('.home-device__switch[role="switch"]');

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

function initDeviceSwitches() {
  DEVICE_SWITCHES.forEach(btn => {
    btn.addEventListener('click', () => {
      const checked = btn.getAttribute('aria-checked') === 'true';
      btn.setAttribute('aria-checked', !checked);
      const stateEl = btn.closest('.home-device').querySelector('.home-device__state');
      if (stateEl) {
        stateEl.textContent = checked ? 'выкл' : 'вкл';
        stateEl.dataset.state = checked ? 'off' : 'on';
      }
    });
  });
}

// ===== Погода: Open-Meteo, 3 города одним запросом, без ключа =====
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=60.7585,59.9386,54.4815&longitude=72.8364,30.3141,53.4710'
  + '&current=temperature_2m,weather_code,wind_speed_10m&hourly=temperature_2m,weather_code'
  + '&wind_speed_unit=ms&timezone=auto&forecast_days=2';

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

function renderCity(box, d) {
  const cur = d.current;
  box.querySelector('.home-weather__temp').textContent = fmtTemp(cur.temperature_2m);
  box.querySelector('.home-weather__desc').textContent =
    weatherText(cur.weather_code) + ', ' + Math.round(cur.wind_speed_10m) + ' м/с';
  // 4 ближайшие точки с шагом 3 часа, начиная со следующего часа (время в поясе города)
  const times = d.hourly.time;
  let start = times.findIndex(t => t > cur.time);
  if (start < 0) start = 0;
  const hours = box.querySelectorAll('.home-weather__hour');
  hours.forEach((el, i) => {
    const idx = start + i * 3;
    if (idx >= times.length) return;
    el.querySelector('.home-weather__hour-time').textContent = times[idx].slice(11, 13) + ':00';
    el.querySelector('.home-weather__hour-temp').textContent = fmtTemp(d.hourly.temperature_2m[idx]);
    el.querySelector('.home-weather__hour-icon').textContent = weatherIcon(d.hourly.weather_code[idx]);
  });
}

async function updateWeather() {
  try {
    const res = await fetch(WEATHER_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const list = Array.isArray(data) ? data : [data];
    document.querySelectorAll('.home-weather__city').forEach((box, i) => {
      if (list[i]) renderCity(box, list[i]);
    });
  } catch (err) {
    // Оставляем демо-значения
    console.error('Погода: не удалось загрузить', err);
  }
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

function setSummary(key, ok, text) {
  const li = document.querySelector('[data-sum="' + key + '"]');
  if (!li) return;
  li.querySelector('.home-status__dot').style.background = ok ? OK_COLOR : BAD_COLOR;
  li.querySelector('.home-status__text').textContent = text;
}

function renderList(ul, rows) {
  ul.replaceChildren(...rows);
}

function renderMonitor(d) {
  const s = d.summary || {};
  const srv = (k) => {
    const x = s[k] || {};
    const ok = !!x.ok;
    setSummary(k, ok, (ok ? 'онлайн' : 'недоступен') + (x.ms != null ? ' · ' + x.ms + ' мс' : ''));
    const b = document.querySelector('[data-badge="' + k + '"]');
    if (b) { b.textContent = ok ? 'онлайн' : 'недоступен'; b.style.background = ok ? OK_COLOR : BAD_COLOR; }
    const p = document.querySelector('[data-ping="' + k + '"]');
    if (p) p.textContent = 'Пинг ' + (x.ms != null ? x.ms : '—') + ' мс';
  };
  srv('fornex');
  srv('relay');
  const v = s.vpn || {};
  setSummary('vpn', v.up === v.total, v.up + ' из ' + v.total);
  const st = s.sites || {};
  setSummary('sites', st.up === st.total, st.up + ' из ' + st.total);

  const checks = d.checks || [];
  renderList(document.getElementById('vpnList'), checks.filter(c => c.group === 'vpn').map(c => {
    const li = mkEl('li');
    li.append(mkEl('span', c.title), mkDot(c.ok), mkEl('span', c.detail || 'работает'));
    return li;
  }));
  renderList(document.getElementById('sitesList'), checks.filter(c => c.group === 'sites').map(c => {
    const li = mkEl('li');
    li.append(mkDot(c.ok), mkEl('span', c.title),
      mkEl('span', c.detail || (c.ms != null ? c.ms + ' мс' : ''), 'home-services__detail'));
    return li;
  }));
  const ev = d.events || [];
  renderList(document.getElementById('eventsList'), ev.length ? ev.map(e => {
    const li = mkEl('li');
    li.append(mkEl('time', e.time),
      mkEl('span', e.title + ' ' + (e.ok ? 'восстановлено' : 'упало') + (e.detail ? ' · ' + e.detail : '')));
    return li;
  }) : [mkEl('li', 'Событий пока нет — всё работало')]);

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
  initDeviceSwitches();
});