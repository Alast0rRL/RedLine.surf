/**
 * Короткоживущее хранилище сигналов звонка для шифрованных комнат.
 *
 * Клиент шлёт сигналы `surf.redline.call` (invite/accept/reject/hangup/busy) в E2E-комнату,
 * поэтому homeserver присылает шлюзу `m.room.encrypted` без content. Чтобы push всё равно
 * стал звонком, клиент заранее кладёт сигнал через `POST /api/call/signal`, а notify()
 * сопоставляет его с пришедшим событием по комнате/отправителю.
 *
 * Сопоставление одноразовое на event_id: homeserver шлёт notify по разу на каждое
 * устройство/пользователя, повторный вызов с тем же event_id возвращает ту же привязку.
 */

const MAX_ENTRIES = 2000;

export function createSignalStore({ now = Date.now, ttlMs = 20000 } = {}) {
  // сигналы в порядке добавления; used помечает уже выданный сигнал
  const signals = [];
  // event_id → { signal, ts } — привязка на время ttlMs
  const bindings = new Map();

  function prune() {
    const cutoff = now() - ttlMs;
    for (let i = signals.length - 1; i >= 0; i--) {
      if (signals[i].ts < cutoff) signals.splice(i, 1);
    }
    for (const [eventId, entry] of bindings) {
      if (entry.ts < cutoff) bindings.delete(eventId);
    }
  }

  const timer = setInterval(prune, ttlMs);
  if (typeof timer.unref === 'function') timer.unref();

  /** Добавляет ожидающий сигнал. Держим не больше MAX_ENTRIES, старые — вытесняем. */
  function add(sig) {
    if (!sig || typeof sig !== 'object') return;
    const ts = typeof sig.ts === 'number' && Number.isFinite(sig.ts) ? sig.ts : now();
    signals.push({
      roomId: sig.roomId,
      sender: sig.sender,
      callId: sig.callId,
      action: sig.action,
      video: sig.video === true,
      ts,
      used: false,
    });
    while (signals.length > MAX_ENTRIES) signals.shift();
  }

  /**
   * Привязывает сигнал к event_id и возвращает его. Для уже встречавшегося event_id
   * возвращает ту же привязку. Иначе берёт самый старый неиспользованный сигнал
   * этой комнаты и отправителя (не старше ttlMs) или undefined.
   */
  function match(roomId, sender, eventId) {
    if (typeof eventId !== 'string' || !eventId) return undefined;
    const bound = bindings.get(eventId);
    if (bound) return bound.signal;

    const cutoff = now() - ttlMs;
    for (const entry of signals) {
      if (entry.used || entry.ts < cutoff) continue;
      if (entry.roomId !== roomId || entry.sender !== sender) continue;
      entry.used = true;
      const signal = {
        roomId: entry.roomId,
        sender: entry.sender,
        callId: entry.callId,
        action: entry.action,
        video: entry.video,
        ts: entry.ts,
      };
      bindings.set(eventId, { signal, ts: now() });
      while (bindings.size > MAX_ENTRIES) {
        const oldest = bindings.keys().next().value;
        bindings.delete(oldest);
      }
      return signal;
    }
    return undefined;
  }

  return {
    add,
    match,
    prune,
    size: () => ({ signals: signals.length, bindings: bindings.size }),
  };
}
