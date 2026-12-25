// node --test apps/push-gateway/mari-payload.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPayloadObject } from './server.mjs';

test('уведомление Мари помечается флагом mari', () => {
  const p = buildPayloadObject({
    type: 'surf.redline.mari',
    sender: '@mari:redline.surf',
    sender_display_name: 'Мари',
    room_name: 'Мари',
    content: { msgtype: 'm.notice', body: 'Пора пить воду' },
    counts: { unread: 2 },
    prio: 'high',
  }, undefined);
  assert.equal(p.mari, true);
  assert.equal(p.type, 'surf.redline.mari');
  assert.equal(p.body, 'Пора пить воду');
  assert.equal(p.sender_display_name, 'Мари');
  assert.equal(p.unread, 2);
});

test('обычное уведомление не получает флаг mari', () => {
  const p = buildPayloadObject({
    type: 'm.room.message',
    content: { body: 'привет', msgtype: 'm.text' },
  }, undefined);
  assert.equal(p.mari, undefined);
});

test('раздел RedHead из уведомления Мари передаётся дальше, мусор — нет', () => {
  const base = { type: 'surf.redline.mari', content: { msgtype: 'm.notice', body: 'Пора пить воду', section: 'water' } };
  assert.equal(buildPayloadObject(base, undefined).section, 'water');
  assert.equal(buildPayloadObject({ ...base, content: { body: 'x', section: '../evil' } }, undefined).section, undefined);
  assert.equal(buildPayloadObject({ type: 'm.room.message', content: { body: 'x', section: 'water' } }, undefined).section, undefined);
});

test('список поездок передаётся только от Мари и не длиннее 3000 символов', () => {
  const trips = '[{"id":1,"kind":"train"}]';
  const base = { type: 'surf.redline.mari', content: { msgtype: 'm.notice', body: 'Поезд', section: 'trip', trips } };
  const p = buildPayloadObject(base, undefined);
  assert.equal(p.section, 'trip');
  assert.equal(p.trips, trips);
  assert.equal(buildPayloadObject({ ...base, content: { body: 'x', trips: 'a'.repeat(3001) } }, undefined).trips, undefined);
  assert.equal(buildPayloadObject({ ...base, content: { body: 'x', trips: [1] } }, undefined).trips, undefined);
  assert.equal(buildPayloadObject({ type: 'm.room.message', content: { body: 'x', trips } }, undefined).trips, undefined);
});
