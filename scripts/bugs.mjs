#!/usr/bin/env node
// Забирает новые сообщения из группы «Баги» (#bugs:redline.surf) от имени @bugs («Баги»)
// и складывает их в bug-reports/: текст — в index.md, картинки и файлы — рядом.
//
//   node scripts/bugs.mjs            — только новые с прошлого раза
//   node scripts/bugs.mjs --all      — всё сначала (последние 200)
//   node scripts/bugs.mjs --reply "$event" "текст"  — ответить автору сообщения лично (в группу не пишем)
//
// Данные входа: ~/keys/redline-bugbot.json ({homeserver, access_token, room_id}), не в git.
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

/** Личный чат бота с пользователем: из m.direct, иначе создаём и запоминаем. */
async function dmRoom(userId) {
  const me = encodeURIComponent(cred.user_id);
  let direct = {};
  try {
    direct = await (await api('GET', `/_matrix/client/v3/user/${me}/account_data/m.direct`)).json();
  } catch { /* ещё нет ни одной лички */ }
  for (const roomId of direct[userId] || []) {
    try {
      const m = await (await api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(userId)}`)).json();
      if (m.membership === 'join' || m.membership === 'invite') return roomId;
    } catch { /* комната недоступна — создадим новую */ }
  }
  const r = await (await api('POST', '/_matrix/client/v3/createRoom', {
    is_direct: true,
    preset: 'trusted_private_chat',
    invite: [userId],
  })).json();
  direct[userId] = [r.room_id, ...(direct[userId] || [])];
  await api('PUT', `/_matrix/client/v3/user/${me}/account_data/m.direct`, direct);
  return r.room_id;
}

/** Ответ только автору бага — в личку от «Баги», с цитатой его сообщения. */
async function reply(eventId, text) {
  const ev = await (await api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(cred.room_id)}/event/${encodeURIComponent(eventId)}`)).json();
  const quote = String(ev.content?.body || '').split('\n')[0].slice(0, 120);
  const body = quote ? `По вашему сообщению в «Багах»: «${quote}»\n\n${text}` : text;
  const roomId = await dmRoom(ev.sender);
  await api('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/r${Date.now()}`, {
    msgtype: 'm.text',
    body,
  });
  console.log(`Ответ отправлен лично ${ev.sender}.`);
}

async function fetchNew(all) {
  fs.mkdirSync(OUT, { recursive: true });
  const state = !all && fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  const seen = new Set(state.seen || []);
  // с конца назад, пока не встретим уже виденное (или 200 событий)
  const events = [];
  let from;
  outer: for (let page = 0; page < 4; page++) {
    const q = new URLSearchParams({ dir: 'b', limit: '50', ...(from ? { from } : {}) });
    const j = await (await api('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(cred.room_id)}/messages?${q}`)).json();
    for (const ev of j.chunk || []) {
      if (seen.has(ev.event_id)) break outer;
      events.push(ev);
    }
    if (!j.end || !(j.chunk || []).length) break;
    from = j.end;
  }
  const msgs = events.reverse().filter((e) => e.type === 'm.room.message' && e.sender !== cred.user_id);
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
    console.log('Новых сообщений в «Багах» нет.');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace(':', '-');
  const file = path.join(OUT, `${stamp}.md`);
  fs.writeFileSync(file, `# Баги, забраны ${stamp}\n\n${lines.join('\n---\n\n')}`);
  console.log(`Новых сообщений: ${lines.length} → ${path.relative(ROOT, file)}`);
}

const args = process.argv.slice(2);
if (args[0] === '--reply') await reply(args[1], args.slice(2).join(' '));
else await fetchNew(args.includes('--all'));
