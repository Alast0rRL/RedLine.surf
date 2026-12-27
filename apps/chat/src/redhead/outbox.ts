/**
 * Очередь записей, сделанных без связи: лежат в IndexedDB (без неё — в памяти) и уходят на сервер позже.
 * id записи — это request_id: сервер RedHead второй раз с тем же номером не запишет; at — когда записали.
 */
import type { MatrixClient } from 'matrix-js-sdk';
import { postToParent } from '../lib/embed';
import { RedHeadAuthError, RedHeadOfflineError, RedHeadServerError, addWater, sendMessage, sendNote, sendPhoto, undoQueuedWater } from './api';
import { newId } from './v3/useFoodSubmit';

export const QUEUED_TEXT = 'Сохранено. Отправится, когда появится связь';

export type OutboxDraft =
  | { kind: 'message'; payload: { text: string } }
  | { kind: 'water'; payload: { ml: number } }
  | { kind: 'water-undo'; payload: { requestId: string } }
  | { kind: 'photo'; payload: { file: Blob } }
  | { kind: 'note'; payload: { text: string; files: File[] } };

export type OutboxEntry = OutboxDraft & { id: string; at: string; error?: string; attempts?: number };

const DB = 'rl-redhead-outbox';
const STORE = 'entries';
const RETRY_MS = 30_000;
/** Столько ответов 500 подряд — запись помечается ошибкой и не держит очередь. */
const MAX_500 = 3;

// ---------- хранилище ----------

/** Записи, которые не удалось положить в IndexedDB: живут до перезагрузки. */
const memory = new Map<string, OutboxEntry>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  dbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => void req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB недоступна');
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    t.oncomplete = () => resolve(req.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

async function put(entry: OutboxEntry): Promise<void> {
  try {
    await tx('readwrite', (s) => s.put(entry));
    memory.delete(entry.id);
  } catch {
    memory.set(entry.id, entry);
  }
}

/** Все записи в порядке создания. */
export async function list(): Promise<OutboxEntry[]> {
  let stored: OutboxEntry[] = [];
  try {
    stored = await tx<OutboxEntry[]>('readonly', (s) => s.getAll() as IDBRequest<OutboxEntry[]>);
  } catch {
    /* только память */
  }
  return [...stored.filter((e) => !memory.has(e.id)), ...memory.values()].sort((a, b) => a.at.localeCompare(b.at));
}

// ---------- подписки ----------

const listeners = new Set<(entries: OutboxEntry[]) => void>();
const sentListeners = new Set<() => void>();

async function emit(): Promise<void> {
  const entries = await list();
  postToParent({ type: 'rl:redhead-outbox', count: entries.length });
  listeners.forEach((l) => l(entries));
}

/** Очередь сразу и при каждом изменении. */
export function subscribe(listener: (entries: OutboxEntry[]) => void): () => void {
  listeners.add(listener);
  void list().then(listener);
  return () => void listeners.delete(listener);
}

/** Из очереди что-то ушло на сервер — пора перечитать данные. */
export function subscribeSent(listener: () => void): () => void {
  sentListeners.add(listener);
  return () => void sentListeners.delete(listener);
}

// ---------- изменения ----------

export async function enqueue(draft: OutboxDraft & { id?: string; at?: string }): Promise<string> {
  const entry: OutboxEntry = { ...draft, id: draft.id ?? newId(), at: draft.at ?? new Date().toISOString() };
  await put(entry);
  await emit();
  return entry.id;
}

export async function remove(id: string): Promise<void> {
  memory.delete(id);
  try {
    await tx('readwrite', (s) => s.delete(id));
  } catch {
    /* запись была только в памяти */
  }
  await emit();
}

// ---------- отправка ----------

let running: Promise<void> | null = null;

async function send(client: MatrixClient, e: OutboxEntry): Promise<void> {
  switch (e.kind) {
    case 'message':
      await sendMessage(client, e.payload.text, e.id, e.at, true);
      break;
    case 'water':
      await addWater(client, e.payload.ml, e.id, e.at, true);
      break;
    case 'water-undo':
      await undoQueuedWater(client, e.payload.requestId);
      break;
    case 'photo':
      await sendPhoto(client, e.payload.file, e.id, e.at, true);
      break;
    case 'note':
      await sendNote(client, e.payload.text, e.payload.files, e.id, e.at, true);
      break;
  }
}

async function drain(client: MatrixClient): Promise<void> {
  let sent = false;
  try {
    for (;;) {
      // каждый раз читаем заново: запись могли удалить или добавить
      const next = (await list()).find((e) => !e.error);
      if (!next) return;
      try {
        await send(client, next);
        sent = true;
        await remove(next.id);
      } catch (e) {
        if (e instanceof RedHeadOfflineError || e instanceof RedHeadAuthError) return;
        if ((await list()).some((x) => x.id === next.id)) {
          if (e instanceof RedHeadServerError) {
            const attempts = (next.attempts ?? 0) + 1;
            if (attempts < MAX_500) {
              await put({ ...next, attempts });
              return; // порядок не нарушаем: повторим позже
            }
          }
          await put({ ...next, error: e instanceof Error && e.message ? e.message : 'Не отправилось' });
          await emit();
        }
      }
    }
  } finally {
    // другая вкладка или фрейм могли изменить очередь
    await emit();
    if (sent) sentListeners.forEach((l) => l());
  }
}

/** Отправить очередь по порядку, по одной записи. Записи с ошибкой пропускаются. */
export function flush(client: MatrixClient): Promise<void> {
  running ??= (async () => {
    try {
      if (navigator.locks) await navigator.locks.request(DB, () => drain(client));
      else await drain(client);
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Кнопка «Отправить сейчас»: записи с ошибкой пробуем ещё раз. */
export async function sendNow(client: MatrixClient): Promise<void> {
  for (const e of await list()) if (e.error) await put({ ...e, error: undefined, attempts: 0 });
  await emit();
  await flush(client);
}

/** Отменить воду из очереди. Она могла уже дойти (ответ потерялся, другой фрейм), поэтому шлём и отмену на сервер. */
export async function cancelWater(client: MatrixClient, id: string): Promise<void> {
  await remove(id);
  await enqueue({ kind: 'water-undo', payload: { requestId: id } });
  await flush(client);
}

/** Автоотправка: при запуске, когда вернулась сеть или приложение, и раз в 30 с, пока очередь не пуста. */
export function startOutbox(client: MatrixClient): () => void {
  const go = () => void flush(client);
  const onVis = () => document.visibilityState === 'visible' && go();
  const timer = window.setInterval(() => void list().then((l) => l.length && go()), RETRY_MS);
  window.addEventListener('online', go);
  document.addEventListener('visibilitychange', onVis);
  go(); // в конце отправки (даже пустой) родителю уходит число записей
  return () => {
    window.clearInterval(timer);
    window.removeEventListener('online', go);
    document.removeEventListener('visibilitychange', onVis);
  };
}

export type SendResult<T> = { queued: false; result: T } | { queued: true; id: string };

/** Отправить сразу, а без связи (или пока очередь не пуста — чтобы не нарушить порядок) поставить в очередь. */
export async function sendOrQueue<T>(
  client: MatrixClient,
  draft: OutboxDraft & { id?: string },
  send: (id: string, at: string) => Promise<T>,
): Promise<SendResult<T>> {
  const id = draft.id ?? newId();
  const at = new Date().toISOString();
  if (!navigator.onLine || (await list()).some((e) => !e.error)) {
    await enqueue({ ...draft, id, at });
    if (navigator.onLine) void flush(client);
    return { queued: true, id };
  }
  try {
    return { queued: false, result: await send(id, at) };
  } catch (e) {
    if (!(e instanceof RedHeadOfflineError)) throw e;
    await enqueue({ ...draft, id, at });
    return { queued: true, id };
  }
}
