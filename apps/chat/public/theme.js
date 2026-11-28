(function () {
  // Цвет шапки = цвет системного статус-бара (см. lib/theme.ts).
  var statusBar = { light: '#ffffff', dark: '#0a0a0a' };
  var theme;
  try {
    var saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') theme = saved;
  } catch (e) {}
  if (!theme) theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', statusBar[theme]);
})();
