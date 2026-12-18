/** Встраивание: сайт RedHead живёт в iframe чата. Крошечный модуль без тяжёлых импортов. */
const ALLOWED = ['https://chat.redline.surf', 'https://home.redline.surf'];

/** Сайт открыт внутри iframe (чат или Android-приложение). */
export const isEmbedded = (): boolean => {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
};

/** Origin родителя: из document.referrer, если это чат; иначе чат по умолчанию (никогда '*'). */
export function parentOrigin(): string {
  try {
    const o = new URL(document.referrer).origin;
    if (ALLOWED.includes(o)) return o;
  } catch {
    /* нет referrer */
  }
  return ALLOWED[0];
}

export const isParentOrigin = (o: string): boolean => ALLOWED.includes(o);

/** Отправить сообщение родителю (чату), если мы во фрейме. */
export function postToParent(msg: Record<string, unknown>): void {
  if (!isEmbedded()) return;
  try {
    window.parent.postMessage(msg, parentOrigin());
  } catch {
    /* ignore */
  }
}
