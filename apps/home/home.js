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

document.addEventListener('DOMContentLoaded', () => {
  initWeather();
  initTabs();
  initClock();
  initStatusCard();
  initDeviceSwitches();
});