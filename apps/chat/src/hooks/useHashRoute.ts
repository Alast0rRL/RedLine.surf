import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { parseLink, type PersonalLink } from '../lib/personalLink';
import { takeBubbleClose, takeBubbleOpen } from '../lib/bubbleOpen';
import { getOpenAnimation } from '../lib/openAnimation';

export type Route =
  | { name: 'list' }
  | { name: 'room'; roomId: string }
  | { name: 'settings' }
  | { name: 'people' }
  | { name: 'roles' }
  | { name: 'user'; userId: string }
  | { name: 'room-info'; roomId: string }
  | { name: 'room-media'; roomId: string }
  | { name: 'personal'; link: PersonalLink }
  | { name: 'old-invite' }
  | { name: 'mc' }
  | { name: 'mc-login' }
  | { name: 'family-login' }
  | { name: 'start' }
  | { name: 'join'; code: string }
  | { name: 'tg' }
  | { name: 'tg-connect' }
  | { name: 'tg-chat'; peerId: number }
  | { name: 'redhead'; open?: 'food' | 'water' | 'sleep' }
  | { name: 'redhead-chat' }
  | { name: 'redhead-monitor' }
  | { name: 'call'; userId: string };

/** Битый `%` в адресе не должен ронять приложение: берём часть как есть. */
function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Служебный room_id, который сервер RedHead кладёт в пуш: такой комнаты в Matrix нет — это вкладка RedHead. */
const REDHEAD_PUSH_ROOM = '!mari:redline';

function parse(rawHash: string): Route {
  // маршрут из уведомления приходит как «/#/mari» → в адресе «#/#/mari»; приводим к «#/mari»
  const hash = rawHash.replace(/^#\/?#/, '#');
  const join = hash.match(/^#\/join\/([A-Za-z0-9_-]{16,64})$/);
  if (join) return { name: 'join', code: join[1] };
  const link = parseLink(hash);
  if (link) return { name: 'personal', link };
  if (/^#?\/?invite\//.test(hash.trim())) return { name: 'old-invite' };
  if (!hash || hash === '#' || hash === '#/') return { name: 'start' };
  const info = hash.match(/^#\/room\/([^/]+)\/info$/);
  if (info) return { name: 'room-info', roomId: decode(info[1]) };
  const media = hash.match(/^#\/room\/([^/]+)\/media$/);
  if (media) return { name: 'room-media', roomId: decode(media[1]) };
  const call = hash.match(/^#\/call\/([^/]+)$/);
  if (call) {
    const userId = decode(call[1]);
    if (/^@[^:\s]+:[^\s]+$/.test(userId)) return { name: 'call', userId };
  }
  const u = hash.match(/^#\/user\/([^/]+)$/);
  if (u) return { name: 'user', userId: decode(u[1]) };
  const m = hash.match(/^#\/room\/(.+)$/);
  if (m) return decode(m[1]) === REDHEAD_PUSH_ROOM ? { name: 'redhead' } : { name: 'room', roomId: decode(m[1]) };
  if (hash === '#/tg') return { name: 'tg' };
  if (hash === '#/tg/connect') return { name: 'tg-connect' };
  const tg = hash.match(/^#\/tg\/(-?\d+)$/);
  if (tg) return { name: 'tg-chat', peerId: Number(tg[1]) };
  if (hash === '#/redhead' || hash === '#/mari') return { name: 'redhead' };
  // из уведомления: сразу открыть историю воды, еды или сна (#/redhead/water|food|sleep)
  const rhOpen = hash.match(/^#\/(?:redhead|mari)\/(food|water|sleep)$/);
  if (rhOpen) return { name: 'redhead', open: rhOpen[1] as 'food' | 'water' | 'sleep' };
  if (hash === '#/redhead/monitor' || hash === '#/mari/monitor') return { name: 'redhead-monitor' };
  if (hash === '#/redhead/chat' || hash === '#/mari/chat') return { name: 'redhead-chat' };
  if (hash === '#/settings') return { name: 'settings' };
  if (hash === '#/people') return { name: 'people' };
  if (hash === '#/roles' || hash === '#/mc-players') return { name: 'roles' };
  if (hash === '#/mc') return { name: 'mc' };
  if (hash === '#/mc/login') return { name: 'mc-login' };
  if (hash === '#/family') return { name: 'family-login' };
  return { name: 'list' };
}

const LIST_ROUTES = new Set<Route['name']>(['list', 'start', 'tg']);

/** Жест «назад» уже анимирует панель сам — переход не нужен. */
let skipTransition = false;
export function skipNextRouteTransition(): void {
  skipTransition = true;
  // жест не привёл к переходу — следующая навигация снова анимируется
  window.setTimeout(() => { skipTransition = false; }, 500);
}

function direction(from: Route, to: Route): 'forward' | 'back' {
  const fromList = LIST_ROUTES.has(from.name);
  const toList = LIST_ROUTES.has(to.name);
  return fromList && !toList ? 'forward' : !fromList && toList ? 'back' : 'forward';
}

type TransitionDocument = Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };

/** Маршрут в hash — работает системная кнопка «назад» на Android и в PWA.
 *  plain — переходы, которые экран анимирует сам (функция вне компонента: читается один раз). */
export function useHashRoute(plain?: (from: Route, to: Route) => boolean): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  const current = useRef(route);
  useEffect(() => {
    const on = () => {
      const next = parse(location.hash);
      if (JSON.stringify(next) === JSON.stringify(current.current)) return;
      const prev = current.current;
      // запоминаем сразу: быстрый A→B→A не должен сравниваться со старым маршрутом
      current.current = next;
      const apply = () => flushSync(() => setRoute(next));
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const doc = document as TransitionDocument;
      const skip = skipTransition;
      skipTransition = false;
      // «Чаты ⇄ Telegram» анимирует сам переключатель (жидкая капля), снимок всей панели ему мешает
      const tabSwitch = LIST_ROUTES.has(prev.name) && LIST_ROUTES.has(next.name);
      if (skip || tabSwitch || plain?.(prev, next) || reduced || document.hidden || typeof doc.startViewTransition !== 'function') {
        apply();
        return;
      }
      // пузырь — только список → чат по нажатию на строку и обратно из такого чата
      const chat = (r: Route) => r.name === 'room' || r.name === 'tg-chat';
      const rise = getOpenAnimation() === 'rise';
      let dir: string = direction(prev, next);
      if (LIST_ROUTES.has(prev.name) && chat(next)) {
        if (takeBubbleOpen()) dir = rise ? 'rise' : 'open';
      } else if (chat(prev) && LIST_ROUTES.has(next.name)) {
        if (takeBubbleClose()) dir = rise ? 'rise-close' : 'close';
      } else if (chat(prev) && chat(next)) {
        // чат → чат (широкий экран, нажали другую строку)
        if (takeBubbleOpen()) dir = rise ? 'rise' : 'open';
      }
      document.documentElement.dataset.rlRouteDir = dir;
      try {
        doc.startViewTransition(apply).finished
          .catch(() => {})
          .finally(() => { delete document.documentElement.dataset.rlRouteDir; });
      } catch {
        apply();
      }
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, [plain]);
  return route;
}

/** Предыдущий адрес — чтобы «вернуться в чат» шагом назад, а не новым экраном поверх. */
let curHash = typeof location !== 'undefined' ? location.hash : '';
let prevHash = '';
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    if (location.hash === curHash) return;
    prevHash = curHash;
    curHash = location.hash;
  });
}

export const navigate = {
  previousHash: (): string => prevHash,
  list: () => {
    // если пришли из списка — шаг назад сохраняет историю чистой
    if (history.state?.rlFromList) history.back();
    else location.hash = '#/';
  },
  room: (roomId: string) => {
    history.pushState({ rlFromList: true }, '', `#/room/${encodeURIComponent(roomId)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  settings: () => {
    history.pushState({ rlFromList: true }, '', '#/settings');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  backToSettings: () => {
    // шаг назад, иначе «Назад» в настройках вернёт обратно в «Люди»
    if (history.state?.rlFromList) history.back();
    else location.hash = '#/settings';
  },
  people: () => {
    history.pushState({ rlFromList: true }, '', '#/people');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  roles: () => {
    history.pushState({ rlFromList: true }, '', '#/roles');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  user: (userId: string) => {
    history.pushState({ rlFromList: true }, '', `#/user/${encodeURIComponent(userId)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  roomInfo: (roomId: string) => {
    history.pushState({ rlFromList: true }, '', `#/room/${encodeURIComponent(roomId)}/info`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  roomMedia: (roomId: string) => {
    history.pushState({ rlFromList: true }, '', `#/room/${encodeURIComponent(roomId)}/media`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  tg: () => {
    location.hash = '#/tg';
  },
  tgChat: (peerId: number) => {
    history.pushState({ rlFromList: true }, '', `#/tg/${peerId}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  tgConnect: () => {
    history.pushState({ rlFromList: true }, '', '#/tg/connect');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  redhead: () => {
    history.pushState({ rlFromList: true }, '', '#/redhead');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  redheadMonitor: () => {
    history.pushState({ rlFromList: true }, '', '#/redhead/monitor');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  /** Окно чата RedHead (текст и фото) — открывается кнопкой сбоку на главном экране RedHead. */
  redheadChat: () => {
    history.pushState({ rlFromList: true }, '', '#/redhead/chat');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  },
  /** Заменить адрес без записи в историю и сообщить роутеру: иначе он считает, что маршрут не менялся,
   *  и такое же уведомление второй раз окно не откроет. */
  replace: (hash: string) => {
    history.replaceState(history.state, '', hash);
    // не прямо из эффекта React: роутер обновляет состояние через flushSync
    queueMicrotask(() => {
      skipNextRouteTransition();
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
  },
  /** Назад из информации/профиля: шаг истории, иначе — запасной экран. */
  back: (fallback: string) => {
    if (history.state?.rlFromList) history.back();
    // заменой: иначе системная «Назад» с запасного экрана вернула бы сюда же, по кругу
    else navigate.replace(fallback);
  },
};
