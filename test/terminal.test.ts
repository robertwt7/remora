import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { home, PASS, reply, site, type Home } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// `script` gives a program a terminal of its own. The one on macOS takes other options.
const skip =
  process.platform === 'linux' && existsSync('/usr/bin/script') ? false : 'needs script(1)';

/** Types into a real terminal, one answer after the other, and keeps what was on the screen. */
function terminal(r: Home, args: string[]) {
  const command = [
    process.execPath,
    '--experimental-strip-types',
    '--disable-warning=ExperimentalWarning',
    cli,
    ...args,
  ]
    .map((part) => `'${part.replaceAll("'", `'\\''`)}'`)
    .join(' ');
  const child = spawn('/usr/bin/script', ['-qefc', command, '/dev/null'], {
    env: { ...r.env, TERM: 'xterm' },
  });
  let screen = '';
  let from = 0;
  let look = () => {};
  child.stdout.on('data', (chunk) => ((screen += chunk), look()));
  const code = new Promise<number>((done) => child.once('close', (n) => (look(), done(n ?? -1))));
  return {
    code,
    screen: () => screen,
    type: (keys: string) => child.stdin.write(keys),
    /** Waits for something new on the screen. */
    see: (text: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Never saw "${text}":\n${screen}`)),
          20_000,
        );
        look = () => {
          const at = screen.indexOf(text, from);
          if (at < 0) return;
          from = at + text.length;
          look = () => {};
          clearTimeout(timer);
          resolve();
        };
        look();
      }),
  };
}

test('a person at a terminal', { skip }, async () => {
  const [r, server] = await Promise.all([
    home('none'),
    site((request, response) => {
      const ok = request.headers.authorization === 'Bearer sk-local-0123456789';
      reply(response, ok ? 200 : 401, { ok });
    }),
  ]);

  const first = terminal(r, ['login', 'acme', '--api', server.url, '--check', '/me']);
  await first.see('Passphrase: ');
  first.type('short\r');
  await first.see('too short');
  await first.see('Passphrase: ');
  first.type(`${PASS}x\x7f\r`);
  await first.see('Once more:');
  first.type(`${PASS}\r`);
  await first.see('vault is ready');
  await first.see('acme key: ');
  first.type('sk-local-0123456789\r');
  await first.see('Signed in to');
  assert.equal(await first.code, 0);
  assert.ok(
    !first.screen().includes(PASS) && !first.screen().includes('sk-local'),
    'nothing secret is shown',
  );

  await r.run(['lock']);
  const open = terminal(r, ['call', 'acme', '/me']);
  assert.equal(await open.code, 3, 'using something never asks for the passphrase');
  const unlock = terminal(r, ['unlock']);
  await unlock.see('Passphrase: ');
  unlock.type('not this one\r');
  await unlock.see('not the passphrase');
  await unlock.see('Passphrase: ');
  unlock.type(`${PASS}\r`);
  assert.equal(await unlock.code, 0);

  const jobs = ['/a', '/b', '/c'].map((path) =>
    r.start(['call', 'acme', 'POST', path, '-d', 'x=\x1b[2J1']),
  );
  await new Promise((done) => setTimeout(done, 1500));
  const approve = terminal(r, ['approve']);
  await approve.see('Passphrase: ');
  approve.type(`${PASS}\r`);
  for (const key of ['y', 'n', 'y']) {
    await approve.see('yes to all');
    approve.type(key);
  }
  assert.equal(await approve.code, 0, approve.screen());
  assert.ok(
    !approve.screen().includes('\x1b[2J'),
    'an agent cannot clear the screen of the person',
  );
  const codes = (await Promise.all(jobs.map((job) => job.done))).map((job) => job.code);
  assert.equal(codes.filter((code) => code === 0).length, 2);
  assert.equal(codes.filter((code) => code === 5).length, 1);

  const stopped = terminal(r, ['unlock']);
  assert.equal(await stopped.code, 0);
  await r.run(['lock']);
  const off = terminal(r, ['unlock']);
  await off.see('Passphrase: ');
  off.type('\x03');
  assert.equal(await off.code, 1);
});
