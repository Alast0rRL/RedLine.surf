/*
 * Системная «Назад» закрывает окно, а не уводит с экрана: при открытии окна в историю кладётся
 * запись с тем же адресом, popstate её снимает. Закрыли кнопкой — запись убираем сами.
 * TODO(redline-ui): перенести в общий модуль окон.
 */

type Entry = { close: () => void; url: string };

const stack: Entry[] = [];
let traversing = false;
let syncTimer = 0;
let listening = false;

const depth = (): number => (history.state as { rlModal?: number } | null)?.rlModal ?? 0;
const push = (n: number) => history.pushState({ ...(history.state as object | null), rlModal: n }, '');

/** Убрать записи закрытых окон. */
function sync(): void {
  const extra = depth() - stack.length;
  if (traversing || extra <= 0) return;
  traversing = true;
  history.go(-extra);
}

function onPop(): void {
  if (traversing) {
    traversing = false;
    // окно открыли, пока шёл наш шаг назад, — кладём ему запись заново
    while (depth() < stack.length) push(depth() + 1);
    sync();
    return;
  }
  // popstate приходит и при переходе по hash: там адрес другой, окна не трогаем
  const gone = stack.slice(depth()).filter((e) => e.url === location.href);
  for (const e of gone.reverse()) {
    stack.splice(stack.indexOf(e), 1);
    e.close();
  }
}

/** Зарегистрировать открытое окно; возвращает функцию для закрытия из интерфейса. */
export function holdBack(close: () => void): () => void {
  if (!listening) {
    listening = true;
    window.addEventListener('popstate', onPop);
    // страницу перезагрузили с открытым окном: его записи больше нет
    if (depth()) history.replaceState({ ...(history.state as object), rlModal: 0 }, '');
  }
  const entry = { close, url: location.href };
  stack.push(entry);
  if (!traversing && depth() < stack.length) push(stack.length);
  return () => {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    // отложенно: окно может тут же открыться снова (одно сменяет другое)
    window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(sync, 0);
  };
}
