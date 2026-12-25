#!/usr/bin/env node
// Сборка и подпись пакета-дополнения: node build-addon.mjs <srcDir> <outZip> --key <pem>
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function fail(msg) {
  console.error(`build-addon: ${msg}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const ki = args.indexOf('--key');
if (ki < 0 || !args[ki + 1]) fail('usage: build-addon.mjs <srcDir> <outZip> --key <privateKeyPemPath>');
const keyPath = path.resolve(args[ki + 1]);
args.splice(ki, 2);
if (args.length !== 2) fail('usage: build-addon.mjs <srcDir> <outZip> --key <privateKeyPemPath>');
const srcDir = path.resolve(args[0]);
const outZip = path.resolve(args[1]);

// ключ внутри srcDir попал бы в пакет
const rel = path.relative(srcDir, keyPath);
if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) fail('private key must be outside srcDir');

const PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

function walk(dir, prefix, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = prefix + e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, `${name}/`, out);
    else if (!e.isFile()) fail(`not a regular file: ${name}`);
    else if (name !== 'addon.txt' && full !== outZip) out.push(name);
  }
  return out;
}

const lines = fs.readFileSync(path.join(srcDir, 'addon.txt'), 'utf8')
  .replace(/\r/g, '').split('\n').filter((l) => l !== '');
if (lines.some((l) => l.startsWith('file='))) fail('addon.txt must not contain file= lines');

const payload = walk(srcDir, '', []).sort().map((name) => {
  if (!PATH_RE.test(name) || name === 'manifest.txt' || name === 'manifest.sig') fail(`bad file name: ${name}`);
  return { name, data: fs.readFileSync(path.join(srcDir, name)) };
});

const manifest = Buffer.from([
  ...lines,
  ...payload.map((f) => `file=${f.name} ${crypto.createHash('sha256').update(f.data).digest('hex')}`),
].join('\n') + '\n', 'utf8');

let signature;
try {
  const pem = fs.readFileSync(keyPath, 'utf8');
  if (crypto.createPrivateKey(pem).asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error();
  signature = crypto.sign('sha256', manifest, { key: pem, dsaEncoding: 'der' });
} catch {
  // без текста ошибки, чтобы ничего из ключа не утекло в лог
  fail('cannot sign: key must be a readable EC P-256 private key (PEM)');
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

// ZIP без сжатия (STORED)
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const n = Buffer.from(name, 'utf8');
    // общая часть заголовков: версия, флаги, метод, время, дата (1980-01-01), crc, размеры
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(n.length, 22);

    const lh = Buffer.alloc(4);
    lh.writeUInt32LE(0x04034b50);
    locals.push(lh, common, n, data);

    const ch = Buffer.alloc(6);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(ch, common, tail, n);

    offset += 4 + common.length + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const archive = zip([
  { name: 'manifest.txt', data: manifest },
  { name: 'manifest.sig', data: Buffer.from(signature.toString('base64') + '\n') },
  ...payload,
]);
fs.writeFileSync(outZip, archive);

const get = (k) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
console.log(`id: ${get('id')}`);
console.log(`version: ${get('version')}`);
console.log(`sha256: ${crypto.createHash('sha256').update(archive).digest('hex')}`);
console.log(`path: ${outZip}`);
