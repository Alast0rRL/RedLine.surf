/**
 * Чат раскрывается пузырём из той строки, по которой нажали (motion.css: rl-bubble-*).
 * Здесь только запоминаем точку касания и помечаем переход: остальное делает View Transition.
 */

let clearTimer = 0;

function onClick(e: MouseEvent): void {
  const row = (e.target as HTMLElement | null)?.closest?.('.chat-row');
  if (!row) return;
  const root = document.documentElement;
  // на широком экране чат справа от списка — точку считаем от его левого края
  const list = document.querySelector('.list-pager, .app > .pane--list');
  const left = window.innerWidth >= 900 && list ? list.getBoundingClientRect().right : 0;
  const x = e.clientX || row.getBoundingClientRect().left + 40;
  const y = e.clientY || row.getBoundingClientRect().top + 30;
  root.style.setProperty('--rl-tap-x', `${Math.round(x - left)}px`);
  root.style.setProperty('--rl-tap-y', `${Math.round(y)}px`);
  // радиус, которым пузырь накрывает весь экран из этой точки
  const w = window.innerWidth - left;
  const h = window.innerHeight;
  const r = Math.hypot(Math.max(x - left, w - (x - left)), Math.max(y, h - y));
  root.style.setProperty('--rl-bubble-r', `${Math.ceil(r) + 8}px`);
  root.dataset.rlBubble = '1';
  window.clearTimeout(clearTimer);
}

/** После возврата к списку пузырь больше не нужен. */
function onHash(): void {
  const h = location.hash;
  if (h === '' || h === '#/' || h === '#/tg') {
    window.clearTimeout(clearTimer);
    clearTimer = window.setTimeout(() => { delete document.documentElement.dataset.rlBubble; }, 900);
  }
}

export function installBubbleOpen(): void {
  document.addEventListener('click', onClick, true);
  window.addEventListener('hashchange', onHash);
}
