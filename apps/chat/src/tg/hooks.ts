import { useEffect, useReducer, useState, useSyncExternalStore } from 'react';
import { onTgChange, onTgMessage, onTgRead, onTgWipe, resumeTg, tgErrorText } from './client';
import { loadDialogs, msgPreview, tgAvatar, type TgDialog } from './data';

/** Перерисовка при входе/выходе и новых сообщениях. */
export function useTgVersion(): number {
  const [v, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => onTgChange(bump), []);
  return v;
}

type Ready = { state: 'loading' } | { state: 'ready' } | { state: 'error'; error: string };

/** Подключиться к уже вошедшему аккаунту (один раз на запуск приложения). */
let resumed: Promise<unknown> | null = null;
// после стирания сессии TG старый «уже подключались» не годится
onTgWipe(() => { resumed = null; });

/** Подключение к Telegram может повиснуть (сеть оборвалась на полпути) — не крутим загрузку вечно. */
const CONNECT_TIMEOUT_MS = 30_000;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error('Telegram не отвечает. Проверьте интернет и нажмите «Повторить»')), ms);
    p.then((v) => { window.clearTimeout(t); resolve(v); }, (e) => { window.clearTimeout(t); reject(e); });
  });
}
/**
 * Одно состояние подключения на всё приложение: список Telegram (в ленте рядом с «Чатами»)
 * и переписка справа читают его вместе, «Повторить» в любом месте перезапускает для всех.
 */
let readyState: Ready = { state: 'loading' };
let readyRun = 0;
const readyListeners = new Set<() => void>();
function setReadyState(r: Ready): void {
  readyState = r;
  readyListeners.forEach((f) => f());
}
function startTg(): void {
  const run = ++readyRun;
  if (!resumed) resumed = resumeTg();
  withTimeout(resumed, CONNECT_TIMEOUT_MS).then(
    () => run === readyRun && setReadyState({ state: 'ready' }),
    (e) => {
      resumed = null;
      const text = e instanceof Error && (e.message.startsWith('Сессия') || e.message.startsWith('Telegram не отвечает')) ? e.message : tgErrorText(e);
      if (run === readyRun) setReadyState({ state: 'error', error: text });
    },
  );
}
onTgWipe(() => { readyRun++; readyState = { state: 'loading' }; });
function retryTg(): void {
  setReadyState({ state: 'loading' });
  startTg();
}

export function useTgReady(): [Ready, () => void] {
  const ready = useSyncExternalStore(
    (f) => { readyListeners.add(f); return () => { readyListeners.delete(f); }; },
    () => readyState,
  );
  useEffect(() => {
    // первый подписчик запускает подключение; после стирания сессии — заново
    if (readyState.state === 'loading' && !resumed) startTg();
  }, []);
  return [ready, retryTg];
}

const DIALOGS_DEBOUNCE_MS = 1200;

export function useTgDialogs(ready: boolean): { dialogs: TgDialog[] | null; error: string | null } {
  const [dialogs, setDialogs] = useState<TgDialog[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    let timer = 0;
    const load = () =>
      withTimeout(loadDialogs(), CONNECT_TIMEOUT_MS).then(
        (d) => {
          if (!alive) return;
          setDialogs(d);
          setError(null);
        },
        (e) => {
          console.error(e);
          if (alive) setError(tgErrorText(e));
        },
      );
    void load();
    // новое сообщение: сразу поднимаем чат наверх, а точный список — с задержкой одним запросом
    const off = onTgMessage((m, edit) => {
      if (edit) return;
      setDialogs((list) => {
        if (!list) return list;
        const i = list.findIndex((d) => d.id === m.chatId);
        if (i < 0) return list;
        const d = list[i];
        const upd: TgDialog = { ...d, preview: (m.out ? 'Вы: ' : d.group ? `${m.sender}: ` : '') + msgPreview(m), date: m.date, unread: m.out ? 0 : d.unread + 1 };
        return [upd, ...list.slice(0, i), ...list.slice(i + 1)];
      });
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), DIALOGS_DEBOUNCE_MS);
    });
    const offRead = onTgRead((id) => setDialogs((list) => list?.map((d) => (d.id === id && d.unread ? { ...d, unread: 0 } : d)) ?? list));
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      off();
      offRead();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [ready]);
  return { dialogs, error };
}

/** Фото профиля Telegram (null — нет или ещё грузится). */
export function useTgAvatar(peerId: number, ready = true): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    void tgAvatar(peerId).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [peerId, ready]);
  return url;
}
