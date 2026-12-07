/**
 * Поиск по чату живёт в профиле собеседника и сведениях о группе, а сама строка поиска — в шапке чата.
 * Кнопка «Поиск» там оставляет просьбу и возвращает в чат; чат при открытии её забирает.
 */
import { navigate } from '../hooks/useHashRoute';

let pending: { roomId: string; at: number } | null = null;

/** Открыть чат roomId сразу с поиском. */
export function openRoomSearch(roomId: string): void {
  pending = { roomId, at: Date.now() };
  // пришли из этого чата — шаг назад (история остаётся чистой), иначе открываем его
  const prev = navigate.previousHash();
  if (prev === `#/room/${encodeURIComponent(roomId)}` && history.state?.rlFromList) history.back();
  else navigate.room(roomId);
}

/** Чат открылся: была ли для него просьба о поиске (одноразово). */
export function takeRoomSearch(roomId: string): boolean {
  const p = pending;
  if (!p || p.roomId !== roomId || Date.now() - p.at > 5000) return false;
  pending = null;
  return true;
}
