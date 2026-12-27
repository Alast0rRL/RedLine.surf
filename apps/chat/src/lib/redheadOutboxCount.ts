const KEY = 'rl.rh-outbox';
const EVENT = 'rl:rh-outbox-count';

export function readOutboxCount(): number {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return 0;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function writeOutboxCount(count: number): void {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  try {
    if (n > 0) localStorage.setItem(KEY, String(n));
    else localStorage.removeItem(KEY);
  } catch {}
  window.dispatchEvent(new CustomEvent(EVENT, { detail: n }));
}

export function subscribeOutboxCount(listener: (count: number) => void): () => void {
  const onEvent = (e: Event) => listener((e as CustomEvent<number>).detail);
  window.addEventListener(EVENT, onEvent);
  return () => window.removeEventListener(EVENT, onEvent);
}
