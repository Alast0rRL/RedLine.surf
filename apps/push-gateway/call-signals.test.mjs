// node --test apps/push-gateway/call-signals.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSignalStore } from './call-signals.mjs';

const sig = (over = {}) => ({
  roomId: '!r:x',
  sender: '@a:x',
  callId: 'c1',
  action: 'invite',
  video: false,
  ts: 0,
  ...over,
});

test('match отдаёт ожидающий сигнал и привязывает его к event_id', () => {
  const store = createSignalStore({ now: () => 0, ttlMs: 20000 });
  store.add(sig({ callId: 'c1', video: true, ts: 0 }));
  assert.deepEqual(store.match('!r:x', '@a:x', 'e1'), {
    roomId: '!r:x',
    sender: '@a:x',
    callId: 'c1',
    action: 'invite',
    video: true,
    ts: 0,
  });
});

test('повторный event_id возвращает ту же привязку (на каждое устройство)', () => {
  const store = createSignalStore({ now: () => 0, ttlMs: 20000 });
  store.add(sig({ callId: 'c1', ts: 0 }));
  const first = store.match('!r:x', '@a:x', 'e1');
  const second = store.match('!r:x', '@a:x', 'e1');
  assert.equal(first, second);
  assert.equal(second.callId, 'c1');
});

test('match берёт самый старый неиспользованный сигнал (FIFO)', () => {
  const store = createSignalStore({ now: () => 100, ttlMs: 20000 });
  store.add(sig({ callId: 'old', ts: 0 }));
  store.add(sig({ callId: 'new', ts: 50 }));
  assert.equal(store.match('!r:x', '@a:x', 'e1').callId, 'old');
  assert.equal(store.match('!r:x', '@a:x', 'e2').callId, 'new');
  // оба уже использованы
  assert.equal(store.match('!r:x', '@a:x', 'e3'), undefined);
});

test('чужой roomId/sender не сопоставляется', () => {
  const store = createSignalStore({ now: () => 0, ttlMs: 20000 });
  store.add(sig({ roomId: '!a:x', sender: '@a:x', callId: 'A', ts: 0 }));
  assert.equal(store.match('!b:x', '@a:x', 'e1'), undefined);
  assert.equal(store.match('!a:x', '@b:x', 'e1'), undefined);
  assert.equal(store.match('!a:x', '@a:x', 'e1').callId, 'A');
});

test('сигнал старше ttl не сопоставляется', () => {
  let t = 0;
  const store = createSignalStore({ now: () => t, ttlMs: 20000 });
  store.add(sig({ ts: 0 }));
  t = 20001;
  assert.equal(store.match('!r:x', '@a:x', 'e1'), undefined);
});

test('размер хранилища ограничен: самые старые сигналы вытесняются', () => {
  const store = createSignalStore({ now: () => 0, ttlMs: 20000 });
  for (let i = 0; i < 2001; i++) {
    store.add(sig({ roomId: `!r${i}:x`, callId: `c${i}`, ts: 0 }));
  }
  assert.equal(store.match('!r0:x', '@a:x', 'e0'), undefined);
  assert.equal(store.match('!r2000:x', '@a:x', 'e1').callId, 'c2000');
});
