import type { Route } from '../hooks/useHashRoute';

/** Адрес отдельного сайта RedHead, который чат показывает в iframe (только владельцу). */
export const REDHEAD_ORIGIN = 'https://redhead.redline.surf';

/** Хеш сайта RedHead для маршрута чата. */
export function redheadHash(route: Route): string {
  if (route.name === 'redhead-chat') return '#/redhead/chat';
  if (route.name === 'redhead-monitor') return '#/redhead/monitor';
  if (route.name === 'redhead') return route.open ? `#/redhead/${route.open}` : '#/redhead';
  return '#/redhead';
}

export const redheadSrc = (route: Route): string => `${REDHEAD_ORIGIN}/${redheadHash(route)}`;
