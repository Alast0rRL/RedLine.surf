export type SoundKind = 'ringtone' | 'notify' | 'mari';

export const MAX_SOUND_SIZE = 3 * 1024 * 1024;

const DB_NAME = 'rl-sounds';
const STORE = 'files';
const NAME_KEYS: Record<SoundKind, string> = {
  ringtone: 'rl.ringtone.name',
  notify: 'rl.notifySound.name',
  mari: 'rl.mariSound.name',
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(req.error ?? new Error('База звуков заблокирована'));
    } catch (e) {
      reject(e);
    }
  });
}

function requestResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function localStorageSafe(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getSoundName(kind: SoundKind): string {
  try {
    return localStorageSafe()?.getItem(NAME_KEYS[kind]) ?? '';
  } catch {
    return '';
  }
}

export function setSoundName(kind: SoundKind, name: string): void {
  try {
    const storage = localStorageSafe();
    if (!storage) return;
    const value = name.trim().slice(0, 80);
    if (value) storage.setItem(NAME_KEYS[kind], value);
    else storage.removeItem(NAME_KEYS[kind]);
  } catch {
    /* имя звука сохранить не удалось */
  }
}

export async function saveSound(kind: SoundKind, blob: Blob): Promise<void> {
  // Держим только небольшие аудиофайлы.
  if (!blob.type.startsWith('audio/') || blob.size > MAX_SOUND_SIZE) {
    throw new Error('Недопустимый аудиофайл');
  }
  try {
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(blob, kind);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    const name = (blob as File).name;
    if (typeof name === 'string' && name) setSoundName(kind, name);
  } catch (e) {
    throw e instanceof Error ? e : new Error('Не удалось сохранить звук');
  }
}

export async function readSound(kind: SoundKind): Promise<Blob | null> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, 'readonly');
      const value = await requestResult<Blob | undefined>(tx.objectStore(STORE).get(kind));
      return value instanceof Blob ? value : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function deleteSound(kind: SoundKind): Promise<void> {
  try {
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(kind);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    setSoundName(kind, '');
  } catch {
    /* удалить звук не удалось */
  }
}
