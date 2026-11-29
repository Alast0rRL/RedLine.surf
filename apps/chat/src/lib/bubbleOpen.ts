/**
 * Чат раскрывается пузырём из той строки, по которой нажали (motion.css: rl-bubble-*).
 * Здесь только точка касания. Решает, будет ли пузырь, маршрутизатор (useHashRoute):
 * «open» — только сразу после нажатия на строку, «close» — только назад из чата, открытого пузырём.
 */

/** Нажатие на строку старше этого уже не открывает пузырь (навигация пришла не от него). */
const TAP_FRESH_MS = 800;

let tapAt = 0;
let anchored = false;

function onClick(e: MouseEvent): void {
  const row = (e.target as HTMLElement | null)?.closest?.('.chat-row');
  if (!row) return;
  const root = document.documentElement;
  const rect = row.getBoundingClientRect();
  // на широком экране чат справа от списка: пузырь растёт от края панели на уровне строки
  const list = document.querySelector('.list-pager, .app > .pane--list');
  const wide = window.innerWidth >= 900 && !!list;
  const left = wide && list ? list.getBoundingClientRect().right : 0;
  const px = e.clientX > 0 ? e.clientX : rect.left + 40;
  const py = e.clientY > 0 ? e.clientY : rect.top + rect.height / 2;
  const x = wide ? 0 : px;
  const y = py;
  root.style.setProperty('--rl-tap-x', `${Math.round(x)}px`);
  root.style.setProperty('--rl-tap-y', `${Math.round(y)}px`);
  // радиус, которым пузырь накрывает панель чата из этой точки
  const w = window.innerWidth - left;
  const h = window.innerHeight;
  const r = Math.hypot(Math.max(x, w - x), Math.max(y, h - y));
  root.style.setProperty('--rl-bubble-r', `${Math.ceil(r) + 2}px`);
  tapAt = performance.now();
}

/** Переход список → чат: пузырь, если его только что вызвало нажатие на строку. */
export function takeBubbleOpen(): boolean {
  const fresh = performance.now() - tapAt < TAP_FRESH_MS;
  tapAt = 0;
  anchored = fresh;
  return fresh;
}

/** Переход чат → список: схлопнуть пузырь в ту же точку, если чат им открывали. */
export function takeBubbleClose(): boolean {
  const was = anchored;
  anchored = false;
  return was;
}

export function installBubbleOpen(): void {
  document.addEventListener('click', onClick, true);
}
