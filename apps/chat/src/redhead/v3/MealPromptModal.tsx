import { useEffect, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { Button, Icon, Modal, toast } from '../../components/ui';
import {
  RedHeadAuthError,
  apiError,
  mealSkip,
  mealSnooze,
  sendMessage,
  sendPhoto,
  type RedHeadItem,
  type RedHeadMealDue,
} from '../api';
import { payloadKey, useFoodSubmit } from './useFoodSubmit';
import { QUEUED_TEXT } from '../outbox';
import { clearNativeMealReminder } from '../../lib/native';

/*
 * Окно «пора внести еду» поверх экрана RedHead (решение владельца 09.12.2026). Сервер сам решает,
 * какой приём ждёт записи (поле meal_due в /mari/dashboard), окно только отвечает:
 *  · Внести — текст или фото прямо здесь, уходит как обычное сообщение в чат RedHead;
 *  · Позже — спрятать на 15 минут (крестик — то же самое);
 *  · Не ел — не спрашивать до следующего приёма.
 * После любого ответа экран перечитывает dashboard (onDone) — окно пропадает само.
 */

type Busy = null | 'send' | 'snooze' | 'skip';

const errText = (e: unknown) => apiError(e instanceof Error ? e.message : '', 0);

/** Короткий итог ответа RedHead для всплывашки: первая строка карточки порции. */
const firstLine = (items: RedHeadItem[]) => {
  const out = items.find((it) => it.direction !== 'in');
  return out?.text.split('\n')[0]?.trim() || 'Записала';
};

/** Неотправленный текст приёма: переживает закрытие окна и перезагрузку, подставляется при следующем открытии. */
const DRAFT_KEY = 'rh.mealDraft';
function readDraft(due: string): string {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null') as { due?: string; text?: string } | null;
    return d?.due === due ? (d.text ?? '') : '';
  } catch {
    return '';
  }
}
function writeDraft(due: string, text: string): void {
  try {
    if (text) localStorage.setItem(DRAFT_KEY, JSON.stringify({ due, text }));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* нет места — не страшно */
  }
}

export function MealPromptModal({
  client,
  due,
  onDone,
  onAuth,
}: {
  client: MatrixClient;
  due: RedHeadMealDue;
  onDone: () => void;
  onAuth: () => void;
}) {
  const dueKey = `${due.day}:${due.key}`;
  const [text, setText] = useState(() => readDraft(dueKey));
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const [busy, setBusy] = useState<Busy>(null);
  // ошибка — внутри окна: всплывашка оказалась бы под <dialog>
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const submit = useFoodSubmit(client);

  const run = async (kind: Exclude<Busy, null>, action: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      const msg = await action();
      clearNativeMealReminder(); // ответил на окно — снять висящее уведомление
      writeDraft(dueKey, '');
      if (msg) toast(msg);
      onDone();
    } catch (e) {
      if (e instanceof RedHeadAuthError) return onAuth();
      const why = errText(e) || 'Не получилось, попробуйте ещё раз';
      // окно уже закрыли, пока считалось, — ошибка не должна пропасть молча
      if (!shown.current) toast(`Еда не записалась: ${why}`, { variant: 'error' });
      setError(why);
    } finally {
      setBusy(null);
    }
  };

  const added = async (...args: Parameters<typeof submit>) => {
    const items = await submit(...args);
    return items ? firstLine(items) : QUEUED_TEXT;
  };

  const onSend = () => {
    const value = text.trim();
    if (!value) return;
    writeDraft(dueKey, value);
    void run('send', async () => added(payloadKey(value), { kind: 'message', payload: { text: value } }, (id, at) => sendMessage(client, value, id, at)));
  };

  const onPhoto = (file: File | undefined) => {
    if (!file) return;
    void run('send', async () => added(payloadKey(file), { kind: 'photo', payload: { file } }, (id, at) => sendPhoto(client, file, id, at)));
  };

  const onSnooze = () => void run('snooze', async () => (await mealSnooze(client, due), 'Напомню через 15 минут'));
  const onSkip = () => void run('skip', async () => (await mealSkip(client, due), null));

  return (
    <Modal
      open
      onClose={() => {
        // крестик / Esc — как «Позже»; окно закрыто сразу, ошибку сети не показываем
        if (!busy) void mealSnooze(client, due).catch(() => {});
        onDone();
      }}
      title={`${due.name} — что ел?`}
      className="rh3-meal"
      backCloses
      actions={
        <>
          <Button variant="secondary" size="sm" disabled={!!busy} onClick={onSnooze}>
            Позже
          </Button>
          <Button variant="secondary" size="sm" disabled={!!busy} onClick={onSkip}>
            Не ел
          </Button>
        </>
      }
    >
      <form
        className="rh3-meal__input"
        onSubmit={(e) => {
          e.preventDefault();
          onSend();
        }}
      >
        <input
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Что ел?"
          aria-label="Что ел"
          disabled={busy === 'send'}
          enterKeyHint="send"
        />
        <Button variant="ghost" icon aria-label="Фото еды" disabled={!!busy} onClick={() => fileRef.current?.click()}>
          <Icon name="image" />
        </Button>
        <Button
          type="submit"
          variant="primary"
          icon={busy !== 'send'}
          aria-label={busy === 'send' ? 'Считаю…' : 'Внести'}
          disabled={!!busy || !text.trim()}
        >
          {busy === 'send' ? 'Считаю…' : <Icon name="send" />}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            onPhoto(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </form>
      {error && (
        <p className="rl-hint rl-hint--error" role="alert" ref={(el) => el?.scrollIntoView({ block: 'nearest' })}>
          {error}
        </p>
      )}
      <p className="rh3-meal__hint">Напишите или пришлите фото — запишу как обычно в чате.</p>
    </Modal>
  );
}
