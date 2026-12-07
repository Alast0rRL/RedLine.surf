#!/usr/bin/env node
// Забирает новые сообщения, которые пользователи пишут боту «Баги» (@bugs:redline.surf) в личку,
// и складывает их в bug-reports/: текст — в <время>.md, картинки и файлы — в files/.
//
//   node scripts/bugs.mjs            — только новые с прошлого раза
//   node scripts/bugs.mjs --all      — всё сначала (до 200 последних в каждом чате)
//   node scripts/bugs.mjs --reply "$event" "текст"  — ответить автору в том же личном чате
//   node scripts/bugs.mjs --done "текст" $ev1 $ev2 … — баги исправлены: написать итог и удалить их сообщения
//     из чата (автор просил, чтобы исправленное не висело); итог пишется без ответа на удалённое
//
// Данные входа: ~/keys/redline-bugbot.json ({homeserver, user_id, access_token}), не в git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'bug-reports');
const STATE = path.join(OUT, '.state.json');
const cred = JSON.parse(fs.readFileSync(path.join(os.homedir(), 'keys', 'redline-bugbot.json'), 'utf8'));
const HS = (cred.homeserver || 'https://matrix.redline.surf').replace(/\/+$/, '');

async function api(method, p, body) {
  const r = await fetch(HS + p, {
    method,
    headers: { authorization: `Bearer ${cred.access_token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
}

async function download(mxc, name) {
  const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc || '');
  if (!m) return null;
  const r = await api('GET', `/_matrix/client/v1/media/download/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}`);
  const safe = `${m[2].slice(0, 12)}-${String(name || 'file').replace(/[^\w.\-а-яА-ЯёЁ]+/g, '_')}`.slice(0, 120);
  const file = path.join(OUT, 'files', safe);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return path.relative(OUT, file).replaceAll('\\', '/');
}

/** Все комнаты бота (личные чаты с ним); приглашения принимаем сразу. */
async function rooms() {
  const f = encodeURIComponent(JSON.stringify({ room: { timeline: { limit: 0 }, state: { limit: 0 }, ephemeral: { limit: 0 } }, presence: { limit: 0 }, account_data: { limit: 0 } }));
  const s = await (await api('GET', `/_matrix/client/v3/sync?timeout=0&filter=${f}`)).json();
  for (const id of Object.keys(s.rooms?.invite || {})) {
    try { await api('POST', `/_matrix/client/v3/rooms/${encodeURIComponent(id)}/join`, {}); } catch (e) { console.warn(`Не вошёл в ${id}: ${e.message}`); }
  }
  return (await (await api('GET', '/_matrix/client/v3/joined_rooms')).json()).joined_rooms || [];
}

/** Ответ автору бага — в тот же личный чат, ответом на его сообщение. */
async function reply(eventId, text) {
  for (const roomId of await rooms()) {
    let ev;
    try {
      ev = await (await api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`)).json();
    } catch { continue; }
    await api('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/r${Date.now()}`, {
      msgtype: 'm.text',
      body: text,
      'm.relates_to': { 'm.in_reply_to': { event_id: eventId } },
    });
    console.log(`Ответ отправлен ${ev.sender}.`);
    return;
  }
  throw new Error(`Сообщение ${eventId} не найдено ни в одном чате бота`);
}

/** Где лежит событие: комната бота и само событие. */
async function locate(eventId) {
  for (const roomId of await rooms()) {
    try {
      const ev = await (await api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`)).json();
      return { roomId, ev };
    } catch { /* не в этой комнате */ }
  }
  return null;
}

/** Исправлено: итог в чат автору, сами сообщения о багах — удалить. */
async function done(text, eventIds) {
  const found = [];
  for (const id of eventIds) {
    const f = await locate(id);
    if (f) found.push({ id, ...f });
    else console.warn(`Не найдено: ${id}`);
  }
  const roomsUsed = [...new Set(found.map((f) => f.roomId))];
  for (const roomId of roomsUsed) {
    await api('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/d${Date.now()}`, { msgtype: 'm.text', body: text });
  }
  let removed = 0;
  for (const f of found) {
    try {
      await api('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(f.roomId)}/redact/${encodeURIComponent(f.id)}/x${Date.now()}${removed}`, { reason: 'Исправлено' });
      removed++;
    } catch (e) {
      console.warn(`Не удалил ${f.id}: ${e.message}`);
    }
  }
  console.log(`Итог отправлен, удалено сообщений: ${removed} из ${eventIds.length}.`);
}

async function fetchNew(all) {
  fs.mkdirSync(OUT, { recursive: true });
  const state = !all && fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  const seen = new Set(state.seen || []);
  // с конца назад, пока не встретим уже виденное (или 200 событий)
  const events = [];
  for (const roomId of await rooms()) {
    let from;
    outer: for (let page = 0; page < 4; page++) {
      const q = new URLSearchParams({ dir: 'b', limit: '50', ...(from ? { from } : {}) });
      const j = await (await api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?${q}`)).json();
      for (const ev of j.chunk || []) {
        if (seen.has(ev.event_id)) break outer;
        events.push(ev);
      }
      if (!j.end || !(j.chunk || []).length) break;
      from = j.end;
    }
  }
  events.sort((a, b) => a.origin_server_ts - b.origin_server_ts);
  const msgs = events.filter((e) => e.type === 'm.room.message' && e.sender !== cred.user_id);
  const names = new Map();
  const nameOf = async (u) => {
    if (!names.has(u)) {
      try {
        const p = await (await api('GET', `/_matrix/client/v3/profile/${encodeURIComponent(u)}`)).json();
        names.set(u, p.displayname || u);
      } catch { names.set(u, u); }
    }
    return names.get(u);
  };
  const lines = [];
  for (const e of msgs) {
    const c = e.content || {};
    const when = new Date(e.origin_server_ts).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    let line = `### ${when} — ${await nameOf(e.sender)} (${e.sender})\n\nevent: \`${e.event_id}\`\n\n`;
    if (['m.image', 'm.file', 'm.video', 'm.audio'].includes(c.msgtype)) {
      const enc = c.file?.url ? ' (зашифровано — не скачать)' : '';
      const rel = c.url ? await download(c.url, c.filename || c.body) : null;
      line += rel ? `${c.msgtype === 'm.image' ? '!' : ''}[${c.body || 'файл'}](${rel})\n` : `${c.msgtype}: ${c.body || ''}${enc}\n`;
      if (c.filename && c.body && c.body !== c.filename) line += `\n${c.body}\n`;
    } else {
      line += `${c.body || ''}\n`;
    }
    lines.push(line);
    seen.add(e.event_id);
  }
  for (const e of events) seen.add(e.event_id);
  fs.writeFileSync(STATE, JSON.stringify({ seen: [...seen].slice(-2000) }));
  if (!lines.length) {
    console.log('Новых сообщений боту нет.');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace(':', '-');
  const file = path.join(OUT, `${stamp}.md`);
  fs.writeFileSync(file, `# Баги, забраны ${stamp}\n\n${lines.join('\n---\n\n')}`);
  console.log(`Новых сообщений: ${lines.length} → ${path.relative(ROOT, file)}`);
}

const args = process.argv.slice(2);
if (args[0] === '--reply') await reply(args[1], args.slice(2).join(' '));
else if (args[0] === '--done') await done(args[1], args.slice(2));
else await fetchNew(args.includes('--all'));
