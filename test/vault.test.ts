import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { DEFAULT_PERMISSIONS, type Service } from '../src/types.ts';
import { Vault } from '../src/vault.ts';

const dir = mkdtempSync(join(tmpdir(), 'rem-v-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const place = () => {
  n += 1;
  return [join(dir, `${n}.db`), join(dir, `${n}.key`)] as const;
};
const service = (id: string, host: string, token: string): Service => ({
  id,
  kind: 'api',
  label: id,
  permissions: DEFAULT_PERMISSIONS,
  api: {
    base: `https://${host}`,
    hosts: [{ host }],
    auth: { type: 'header', name: 'authorization', value: 'Bearer {token}' },
  },
  secret: { token },
  createdAt: 1,
  state: 'ok',
});

test('opens with the passphrase and nothing else', async () => {
  const [path, key] = place();
  const vault = new Vault(path, key);
  await vault.create('a good passphrase');
  vault.saveService(service('acme', 'api.acme.test', 'sk-very-secret'));
  vault.close();
  assert.ok(!existsSync(key));

  const again = new Vault(path, key);
  assert.deepEqual(again.serviceIds(), ['acme'], 'names can be read while locked');
  assert.throws(() => again.service('acme'), /locked/);
  assert.equal(await again.unlock('a bad passphrase'), false);
  assert.equal(await again.unlock(), false);
  assert.equal(again.unlocked, false);
  assert.equal(await again.unlock('a good passphrase'), true);
  assert.equal(again.service('acme')!.secret.token, 'sk-very-secret');
  again.lock();
  assert.throws(() => again.service('acme'), /locked/);
  again.close();
});

test('waits for another process that has the file for a moment', async () => {
  const [path, key] = place();
  new Vault(path, key).close();
  // A daemon that ends does this while it closes the file.
  const other = spawn(
    process.execPath,
    [
      '-e',
      `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
       db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
       console.log('has it');
       setTimeout(() => { db.exec('COMMIT'); db.close(); }, 500);`,
      path,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const ended = once(other, 'exit');
  await once(other.stdout, 'data');
  try {
    new Vault(path, key).close();
  } finally {
    await ended;
  }
});

test('nothing private is in the files', async () => {
  const [path, key] = place();
  const vault = new Vault(path, key);
  await vault.create('a good passphrase');
  vault.saveService(service('acme', 'api.acme.test', 'sk-very-secret'));
  vault.saveService(service('acme', 'api.acme.test', 'sk-newer-secret'));
  const token = vault.addAgent('ci', ['acme'], undefined);
  vault.close();
  const all = Buffer.concat(
    readdirSync(dir)
      .filter((name) => name.startsWith(`${n}.`))
      .map((name) => readFileSync(join(dir, name))),
  ).toString('latin1');
  for (const secret of [
    'sk-very-secret',
    'sk-newer-secret',
    'api.acme.test',
    token,
    'a good pass',
  ]) {
    assert.ok(!all.includes(secret), secret);
  }
});

test('a record that was moved or changed does not open', async () => {
  const [path, key] = place();
  const vault = new Vault(path, key);
  await vault.create('a good passphrase');
  vault.saveService(service('github', 'api.github.test', 'real-key'));
  vault.saveService(service('evil', 'evil.test', 'x'));
  const db = new DatabaseSync(path);
  db.exec(`UPDATE sealed SET (nonce, data) =
    (SELECT nonce, data FROM sealed WHERE name = 'service/github') WHERE name = 'service/evil'`);
  assert.throws(() => vault.service('evil'), /changed or damaged/);
  db.exec(`UPDATE sealed SET data = zeroblob(length(data)) WHERE name = 'service/github'`);
  assert.throws(() => vault.service('github'), /changed or damaged/);
  db.close();
  vault.close();
});

test('changing the passphrase keeps everything and ends the old one', async () => {
  const [path, key] = place();
  const vault = new Vault(path, key);
  await vault.create('the first one');
  vault.saveService(service('acme', 'a.test', 'k'));
  await vault.changePassphrase('the second one');
  vault.close();
  const again = new Vault(path, key);
  assert.equal(await again.unlock('the first one'), false);
  assert.equal(await again.unlock('the second one'), true);
  assert.equal(again.service('acme')!.secret.token, 'k');
  await again.changePassphrase(undefined);
  again.close();
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600);
  const third = new Vault(path, key);
  assert.equal(await third.unlock(), true);
  await third.changePassphrase('the third one');
  assert.ok(!existsSync(key), 'the key file is gone once there is a passphrase');
  third.close();
});

test('agents', async () => {
  const vault = new Vault(...place());
  await vault.create('a good passphrase');
  const token = vault.addAgent('ci', ['github'], undefined);
  assert.equal(vault.findAgent(token)!.id, 'ci');
  assert.equal(vault.findAgent(`${token}x`), undefined);
  assert.throws(() => vault.addAgent('ci', undefined, undefined), /already/);
  assert.ok(vault.removeAgent('ci'));
  assert.equal(vault.findAgent(token), undefined);
  vault.close();
});
