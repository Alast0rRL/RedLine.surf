// node --test apps/push-gateway/roles.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRoles } from './roles.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-test-'));
const players = ['@steve:redline.surf', '@alex:redline.surf'];
const family = ['@mama:redline.surf', '@dad:redline.surf'];
const roles = createRoles({
  dbPath: path.join(dir, 'roles.db'),
  serverName: 'redline.surf',
  phoneAdmins: ['admin'],
  botUsers: ['@mari:redline.surf'],
  playersStore: { hasUser: (id) => players.includes(id), users: () => players },
  familyStore: { users: () => family },
});
after(() => {
  roles.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('seed: три встроенные роли и админ с тремя ролями', () => {
  const list = roles.listRoles();
  assert.deepEqual(list.map((r) => r.id), ['admin', 'family', 'minecraft']);
  assert.deepEqual(list.map((r) => r.position), [100, 50, 40]);
  assert.equal(list[0].color, '#ff2d55');
  assert.deepEqual(list[0].contacts, ['*']);
  assert.equal(list[0].manage, true);
  assert.deepEqual(list[1].contacts, ['family']);
  assert.deepEqual(list[2].contacts, ['minecraft']);
  assert.deepEqual(list[2].rooms, ['minecraft']);
  assert.deepEqual(roles.rolesOf('@admin:redline.surf'), ['admin', 'family', 'minecraft']);
});

test('значения по умолчанию: игрок, семья, неизвестный', () => {
  assert.deepEqual(roles.rolesOf('@steve:redline.surf'), ['minecraft']);
  assert.deepEqual(roles.rolesOf('@mama:redline.surf'), ['family']);
  assert.deepEqual(roles.rolesOf('@new:redline.surf'), ['family']);
  assert.deepEqual(roles.roomsFor('@steve:redline.surf'), ['#minecraft:redline.surf']);
  assert.deepEqual(roles.roomsFor('@mama:redline.surf'), []);
});

test('contacts: family↔minecraft нет, admin и бот — да', () => {
  assert.equal(roles.canContact('@mama:redline.surf', '@dad:redline.surf'), true);
  assert.equal(roles.canContact('@steve:redline.surf', '@alex:redline.surf'), true);
  assert.equal(roles.canContact('@mama:redline.surf', '@steve:redline.surf'), false);
  assert.equal(roles.canContact('@steve:redline.surf', '@mama:redline.surf'), false);
  assert.equal(roles.canContact('@mama:redline.surf', '@mama:redline.surf'), true);
  assert.equal(roles.canContact('@admin:redline.surf', '@steve:redline.surf'), true);
  assert.equal(roles.canContact('@mama:redline.surf', '@admin:redline.surf'), true);
  assert.equal(roles.canContact('@admin:redline.surf', '@new:redline.surf'), true);
  assert.equal(roles.canContact('@mari:redline.surf', '@steve:redline.surf'), true);
  assert.equal(roles.canContact('@mama:redline.surf', '@mari:redline.surf'), true);
});

test('своя роль: связи и комнаты меняются с настройками', () => {
  const role = roles.createRole({ id: 'clan', name: 'Клан', color: '#ABC123', position: 10, contacts: ['minecraft'], rooms: ['clan'] });
  assert.equal(role.color, '#abc123');
  roles.setRoles('@bob:redline.surf', ['clan']);
  assert.equal(roles.canContact('@bob:redline.surf', '@steve:redline.surf'), true);
  assert.equal(roles.canContact('@bob:redline.surf', '@mama:redline.surf'), false);
  assert.deepEqual(roles.roomsFor('@bob:redline.surf'), ['#clan:redline.surf']);
  roles.updateRole('clan', { contacts: ['family'], rooms: [] });
  assert.equal(roles.canContact('@bob:redline.surf', '@mama:redline.surf'), true);
  assert.equal(roles.canContact('@bob:redline.surf', '@steve:redline.surf'), false);
  assert.deepEqual(roles.roomsFor('@bob:redline.surf'), []);

  const all = roles.allUsers().map((u) => u.user_id);
  for (const id of ['@admin:redline.surf', '@mama:redline.surf', '@steve:redline.surf', '@bob:redline.surf']) {
    assert.ok(all.includes(id), id);
  }
  assert.throws(() => roles.setRoles('@bob:redline.surf', ['nope']), (e) => e.status === 400);
  assert.throws(() => roles.deleteRole('admin'), (e) => e.status === 400);
  assert.throws(() => roles.deleteRole('family'), (e) => e.status === 400);
  assert.throws(() => roles.deleteRole('minecraft'), (e) => e.status === 400);
  roles.deleteRole('clan');
  assert.equal(roles.listRoles().some((r) => r.id === 'clan'), false);
});

test('migration adds family rows for family-store users and minecraft rows for players-store users; invalid mxid rolesOf -> []', () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-migrate-test-'));
  const r = createRoles({
    dbPath: path.join(dir2, 'roles.db'),
    serverName: 'redline.surf',
    playersStore: { hasUser: (id) => id === '@p1:redline.surf', users: () => ['@p1:redline.surf'] },
    familyStore: { users: () => ['@f1:redline.surf'] },
  });
  try {
    const famRows = r.dbPath ? r : r; // noop
    assert.deepEqual(r.rolesOf('@f1:redline.surf'), ['family']);
    assert.ok(r.rolesOf('@p1:redline.surf').includes('minecraft'));
    assert.deepEqual(r.rolesOf('not-a-mxid'), []);
    assert.deepEqual(r.rolesOf('@bad'), []);
  } finally {
    r.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
