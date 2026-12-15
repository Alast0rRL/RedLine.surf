/**
 * Redline Home — логика дашборда.
 * Демо-данные, заменить на API.
 */

const TABS = document.querySelectorAll('.rl-tab[role="tab"]');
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

document.addEventListener('DOMContentLoaded', () => {
  initTabs();
  initClock();
  initStatusCard();
  initDeviceSwitches();
});