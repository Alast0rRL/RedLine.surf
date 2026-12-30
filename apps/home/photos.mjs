// Фото из Nextcloud для старого iPad: только чтение, уменьшенные копии с кэшем.
// Клиент присылает только id, путей от него не принимаем.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const ROOT = process.env.PHOTOS_DIR || '/photos';
const CACHE = process.env.PHOTO_CACHE || '/cache';
const PHOTO = /\.(jpe?g|png|heic|heif|dng|webp|gif)$/i;
const VIDEO = /\.(mp4|mov|m4v)$/i;
const SIZES = { thumb: ['--size', '320x320', '--smartcrop', 'centre'], view: ['--size', '1536x1536>'] };

let index = null;
let indexAt = 0;

function scan() {
  const albums = [];
  const items = [];
  const walk = (rel) => {
    let entries;
    try { entries = fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }); } catch { return; }
    let album = -1;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? rel + '/' + e.name : e.name;
      // ссылки не обходим: isDirectory и isFile для них ложны
      if (e.isDirectory()) { walk(r); continue; }
      const video = VIDEO.test(e.name);
      if (!e.isFile() || (!video && !PHOTO.test(e.name))) continue;
      let st;
      try { st = fs.statSync(path.join(ROOT, r)); } catch { continue; }
      if (album < 0) album = albums.push(rel || 'Без альбома') - 1;
      const id = crypto.createHash('sha1').update(`${r}\n${st.size}\n${st.mtimeMs}`).digest('hex').slice(0, 20);
      items.push({ id, rel: r, a: album, v: video, t: st.mtimeMs });
    }
  };
  walk('');
  items.sort((x, y) => y.t - x.t);
  return { albums, items, byId: new Map(items.map((i) => [i.id, i])) };
}

// Копии удалённых и изменённых файлов убираем, чтобы кэш не рос
function prune() {
  let files;
  try { files = fs.readdirSync(CACHE); } catch { return; }
  if (!index.items.length) return;
  for (const f of files) if (!index.byId.has(f.split('-')[0])) fs.rm(path.join(CACHE, f), { force: true }, () => {});
}

function getIndex() {
  if (!index || Date.now() - indexAt > 60000) {
    index = scan();
    indexAt = Date.now();
    prune();
  }
  return index;
}

export function photoList() {
  const { albums, items } = getIndex();
  return { albums, items: items.map((i) => (i.v ? [i.id, i.a, 1] : [i.id, i.a])) };
}

// Не больше двух уменьшений разом, чтобы не занять весь сервер
let running = 0;
const queue = [];
const pending = new Map();
function pump() {
  while (running < 2 && queue.length) {
    const job = queue.shift();
    running++;
    job(() => { running--; pump(); });
  }
}

/** Путь к уменьшенной копии или null. */
export function photoFile(kind, id) {
  const item = getIndex().byId.get(id);
  if (!item || item.v || !SIZES[kind]) return Promise.resolve(null);
  const out = path.join(CACHE, `${id}-${kind}.jpg`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (pending.has(out)) return pending.get(out);
  const p = new Promise((resolve) => {
    queue.push((done) => {
      const tmp = path.join(CACHE, `${id}-${kind}.tmp.jpg`);
      const q = kind === 'thumb' ? 70 : 80;
      execFile('vipsthumbnail', [path.join(ROOT, item.rel), ...SIZES[kind], '-o', `${tmp}[Q=${q},strip]`],
        { timeout: 30000, env: { ...process.env, VIPS_CONCURRENCY: '1' } }, (err) => {
          let ok = false;
          if (!err) try { fs.renameSync(tmp, out); ok = true; } catch {}
          if (!ok) { console.error('photos: не уменьшилось', id, kind); fs.rm(tmp, { force: true }, () => {}); }
          pending.delete(out);
          done();
          resolve(ok ? out : null);
        });
    });
    pump();
  });
  pending.set(out, p);
  return p;
}
