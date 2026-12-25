/**
 * Тема Redline: переключение светлая/тёмная.
 * Использование: <button class="rl-btn rl-btn--icon" data-rl-theme-toggle aria-label="Сменить тему">
 * Вызов initTheme() как можно раньше (inline module в <head>).
 */
export function initTheme() {
  const html = document.documentElement;
  const saved = localStorage.getItem('theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved === 'dark' || (!saved && prefersDark) ? 'dark' : 'light';
  applyTheme(theme);

  if (!saved) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      if (!localStorage.getItem('theme')) applyTheme(e.matches ? 'dark' : 'light');
    });
  }
}

export function toggleTheme() {
  const html = document.documentElement;
  const current = html.dataset.theme === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  localStorage.setItem('theme', next);
}

function applyTheme(theme) {
  const html = document.documentElement;
  html.dataset.theme = theme;
  html.classList.toggle('dark', theme === 'dark');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-rl-theme-toggle]');
  if (btn) toggleTheme();
});