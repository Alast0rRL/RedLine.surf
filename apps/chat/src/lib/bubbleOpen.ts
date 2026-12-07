/**
 * Чат раскрывается из своей строки списка в полный экран и сворачивается обратно в неё
 * (motion.css: rl-cell-*). Здесь только прямоугольник строки. Решает, будет ли раскрытие,
 * маршрутизатор (useHashRoute): «open» — только сразу после нажатия на строку,
 * «close» — только назад из чата, открытого так же.
 */

/** Нажатие на строку старше этого уже не раскрывает чат (навигация пришла не от него). */
const TAP_FRESH_MS = 800;

let tapAt = 0;
let anchored = false;

function onClick(e: MouseEvent): void {
  const row = (e.target as HTMLElement | null)?.closest?.('.chat-row');
  if (!row) return;
  const root = document.documentElement;
  const rect = row.getBoundingClientRect();
  // на широком экране чат справа от списка: раскрывается полоса на уровне строки во всю ширину панели
  const list = document.querySelector('.list-pager, .app > .pane--list');
  const wide = window.innerWidth >= 900 && !!list;
  const left = wide && list ? list.getBoundingClientRect().right : 0;
  const w = window.innerWidth - left;
  const h = window.innerHeight;
  const top = Math.max(0, rect.top);
  const bottom = Math.max(0, h - rect.bottom);
  const l = wide ? 0 : Math.max(0, rect.left - left);
  const r = wide ? 0 : Math.max(0, w - (rect.right - left));
  root.style.setProperty('--rl-cell-t', `${Math.round(top)}px`);
  root.style.setProperty('--rl-cell-b', `${Math.round(bottom)}px`);
  root.style.setProperty('--rl-cell-l', `${Math.round(l)}px`);
  root.style.setProperty('--rl-cell-r', `${Math.round(r)}px`);
  tapAt = performance.now();
}

/** Переход список → чат: раскрытие, если его только что вызвало нажатие на строку. */
export function takeBubbleOpen(): boolean {
  const fresh = performance.now() - tapAt < TAP_FRESH_MS;
  tapAt = 0;
  anchored = fresh;
  return fresh;
}

/** Переход чат → список: свернуть в ту же строку, если чат из неё раскрывали. */
export function takeBubbleClose(): boolean {
  const was = anchored;
  anchored = false;
  return was;
}

export function installBubbleOpen(): void {
  document.addEventListener('click', onClick, true);
}
