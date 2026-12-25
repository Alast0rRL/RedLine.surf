import { useCallback, useEffect, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { Button, Modal, toast } from '../../components/ui';
import { apiError, doAction, getFeed, type RedHeadItem } from '../api';
import './login-confirm.css';

/*
 * Окно подтверждения входа в Redline ID поверх главного экрана RedHead. Сервер кладёт в ленту
 * сообщение kind "login" с кнопками-цифрами и «Это не я»; здесь показываем самое свежее такое
 * сообщение (моложе 5 минут, с кнопками) и отправляем нажатие тем же действием, что и чат.
 */

const MAX_AGE_MS = 5 * 60 * 1000;
const POLL_MS = 3000;

const errText = (e: unknown) => apiError(e instanceof Error ? e.message : '', 0);

function isFreshLogin(item: RedHeadItem, now: number): boolean {
  if (item.kind !== 'login') return false;
  if (!item.actions || item.actions.length === 0) return false;
  const t = Date.parse(item.at);
  if (Number.isNaN(t)) return false;
  return now - t <= MAX_AGE_MS;
}

function pickLogin(items: RedHeadItem[]): RedHeadItem | null {
  const now = Date.now();
  let found: RedHeadItem | null = null;
  for (const it of items) {
    if (isFreshLogin(it, now)) found = it; // последний подходящий = самый новый
  }
  return found;
}

export function LoginConfirmModal({ client }: { client: MatrixClient }) {
  const [item, setItem] = useState<RedHeadItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reply, setReply] = useState<string | null>(null);
  // ошибка — внутри окна (всплывашка оказалась бы под <dialog>); помним, к какому входу она
  const [error, setError] = useState<{ id: number; text: string } | null>(null);
  const dismissed = useRef<Set<number>>(new Set());
  const answered = useRef<Set<number>>(new Set());
  const lastId = useRef(0);
  const closeTimer = useRef(0);
  const replyRef = useRef<string | null>(null);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const applyFeed = useCallback((items: RedHeadItem[]) => {
    // пока показываем ответ — не трогаем окно
    if (replyRef.current) return;
    // обновляем уже показанный элемент (кнопки могли пропасть) и ищем новый кандидат
    setItem((cur) => {
      if (cur) {
        const fresh = items.find((i) => i.id === cur.id);
        if (fresh) {
          if (!fresh.actions || fresh.actions.length === 0 || answered.current.has(fresh.id)) return null;
          if (!isFreshLogin(fresh, Date.now())) return null;
          return fresh;
        }
        // текущего в этой порции нет — оставляем, если он ещё актуален
        if (answered.current.has(cur.id) || dismissed.current.has(cur.id)) return null;
        if (!isFreshLogin(cur, Date.now())) return null;
        return cur;
      }
      const next = pickLogin(items);
      if (!next) return null;
      if (dismissed.current.has(next.id) || answered.current.has(next.id)) return null;
      return next;
    });
  }, []);

  const poll = useCallback(async () => {
    try {
      const feed = await getFeed(client, lastId.current, 30);
      if (feed.items.length) {
        lastId.current = Math.max(lastId.current, feed.last_id || feed.items[feed.items.length - 1].id);
        applyFeed(feed.items);
      } else if (feed.last_id > lastId.current) {
        lastId.current = feed.last_id;
      }
    } catch {
      /* молча: это фоновая проверка, ошибки покажет сам экран */
    }
  }, [client, applyFeed]);

  useEffect(() => {
    let alive = true;
    const run = async () => {
      if (!alive || document.visibilityState !== 'visible') return;
      await poll();
    };
    void run();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll();
    }, POLL_MS);
    const onVis = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [poll]);

  // просроченный элемент убираем без лишних запросов
  useEffect(() => {
    if (!item) return;
    const t = Date.parse(item.at);
    const left = Number.isNaN(t) ? 0 : MAX_AGE_MS - (Date.now() - t);
    if (left <= 0) {
      setItem(null);
      return;
    }
    const id = window.setTimeout(() => setItem((cur) => (cur && cur.id === item.id ? null : cur)), left);
    return () => window.clearTimeout(id);
  }, [item]);

  const close = () => {
    if (item) dismissed.current.add(item.id);
    window.clearTimeout(closeTimer.current);
    replyRef.current = null;
    setReply(null);
    setBusy(null);
    setError(null);
    setItem(null);
  };

  const onAction = (action: string) => {
    if (!item || busy) return;
    const target = item;
    void (async () => {
      setBusy(action);
      setError(null);
      try {
        const res = await doAction(client, target.id, action);
        answered.current.add(res.cleared ?? target.id);
        const out = (res.items ?? []).find((it) => it.direction !== 'in');
        const text = out?.text?.trim() || 'Готово';
        replyRef.current = text;
        setReply(text);
        window.clearTimeout(closeTimer.current);
        closeTimer.current = window.setTimeout(() => {
          replyRef.current = null;
          setReply(null);
          setBusy(null);
          setItem((cur) => (cur && cur.id === target.id ? null : cur));
        }, 2000);
      } catch (e) {
        const msg = errText(e);
        if (/не актуально/i.test(msg)) {
          // окно закрывается — всплывашку теперь видно
          answered.current.add(target.id);
          setItem((cur) => (cur && cur.id === target.id ? null : cur));
          toast(msg, { variant: 'error' });
        } else {
          setError({ id: target.id, text: msg || 'Не получилось, попробуйте ещё раз' });
        }
        setBusy(null);
      }
    })();
  };

  if (!item) return null;

  const actions = item.actions ?? [];

  return (
    <Modal open backCloses onClose={close} title="Вход в Redline ID" className="rh3-meal rh3-login">
      <p className="rh3-login__text">{item.text}</p>
      {reply ? (
        <p className="rh3-login__reply" role="status">{reply}</p>
      ) : (
        <div className="rh3-login__actions">
          {actions.map((a) => {
            const danger = a.action.endsWith(':no');
            return (
              <Button
                key={a.action}
                variant={danger ? 'danger' : 'primary'}
                size={danger ? 'sm' : 'md'}
                disabled={!!busy}
                onClick={() => onAction(a.action)}
                className={danger ? 'rh3-login__no' : 'rh3-login__num'}
              >
                {a.label}
              </Button>
            );
          })}
        </div>
      )}
      {error?.id === item.id && (
        <p className="rl-hint rl-hint--error" role="alert" ref={(el) => el?.scrollIntoView({ block: 'nearest' })}>
          {error.text}
        </p>
      )}
    </Modal>
  );
}
