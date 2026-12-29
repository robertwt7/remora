import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import test from 'node:test';
import { socketPath } from '../src/paths.ts';
import { VERSION } from '../src/version.ts';
import { home, PASS, reply, site } from './helpers.ts';

const KEY = 'sk-local-0123456789';

const api = () =>
  site((request, response) => {
    if (request.headers.authorization !== `Bearer ${KEY}`)
      return reply(response, 401, { error: 'no' });
    if (request.url === '/moved') return void response.writeHead(302, { location: '/me' }).end();
    if (request.url === '/away')
      return void response.writeHead(302, { location: 'https://evil.test/' }).end();
    if (request.url === '/missing') return reply(response, 404, { error: 'missing' });
    reply(response, 200, {
      url: request.url,
      echo: request.headers.authorization,
      got: request.body,
    });
  });

test('from signing in to the record', async () => {
  const [r, server] = await Promise.all([home('none'), api()]);
  const login = ['login', 'acme', '--api', server.url, '--check', '/me', '--token-stdin'];

  const early = await r.run(['call', 'acme', '/me']);
  assert.equal(early.code, 3);
  assert.match(early.err, /^LOCKED .*remora setup/);
  assert.equal((await r.run(['setup', '--passphrase-stdin'], { input: 'short\n' })).code, 2);
  assert.equal((await r.person(['setup'])).code, 0);

  const wrong = await r.run(login, { input: 'wrong-key-here\n' });
  assert.equal(wrong.code, 4);
  assert.match(wrong.err, /wasn't saved/);
  assert.match((await r.run(['status'])).out, /No connections/);
  assert.equal((await r.run(login, { input: `${KEY}\n` })).code, 0);
  assert.match((await r.run(['status'])).out, /acme\s+api\s+ok\s+allow\s+ask/);

  const me = await r.run(['call', 'acme', '/me']);
  assert.equal(me.code, 0);
  assert.equal(JSON.parse(me.out).echo, 'Bearer [removed by remora]');
  assert.equal(JSON.parse((await r.run(['call', 'acme', 'GET', '/moved'])).out).url, '/me');
  const away = await r.run(['call', 'acme', '/away', '-i']);
  assert.match(away.out, /HTTP 302[\s\S]*evil\.test/);
  assert.equal((await r.run(['call', 'acme', '/missing'])).code, 1);
  assert.equal((await r.run(['call', 'acme', 'https://evil.test/'])).code, 5);
  assert.equal((await r.run(['call', 'nobody', '/'])).code, 4);
  assert.equal((await r.run(['call', 'acme', '/x', '-H', 'bad\nname: x'])).code, 2);

  // A change waits, and only a person can say yes.
  const before = server.seen.length;
  const post = await r.run([
    'call',
    'acme',
    'POST',
    '/items?secret=1',
    '-d',
    '{"a":1}',
    '--wait',
    '0',
  ]);
  assert.equal(post.code, 6);
  assert.match(post.err, /remora wait 1/);
  assert.equal(server.seen.length, before, 'nothing was sent yet');
  assert.match(
    (await r.run(['approve', '--list'])).out,
    /POST 127\.0\.0\.1:\d+\/items\?secret=1[\s\S]*\{"a":1\}/,
  );
  assert.equal((await r.run(['approve', '1', '--yes'])).code, 5);
  const guess = await r.run(['approve', '1', '--yes', '--passphrase-stdin'], {
    input: 'a guess\n',
  });
  assert.equal(guess.code, 5);
  assert.equal(server.seen.length, before);
  assert.equal((await r.person(['approve', '1', '--yes'])).code, 0);
  const result = await r.run(['wait', '1']);
  assert.equal(JSON.parse(result.out).got, '{"a":1}');
  assert.equal(server.seen.length, before + 1, 'and then once');
  assert.equal((await r.person(['approve', '1', '--yes'])).code, 1, 'an answer counts once');

  // Waiting while someone answers.
  const held = r.start(['call', 'acme', 'DELETE', '/items/1']);
  await new Promise((done) => setTimeout(done, 700));
  await r.person(['approve', '2', '--no']);
  assert.equal((await held.done).code, 5);
  assert.equal(server.seen.length, before + 1);

  // Rules belong to the person.
  assert.equal((await r.run(['rules', 'acme', '--write', 'allow'])).code, 5);
  await r.person(['rule', 'acme', 'allow', 'POST /items']);
  await r.person(['rule', 'acme', 'never', 'POST /items/danger']);
  assert.equal((await r.run(['call', 'acme', 'POST', '/items', '-d', 'a=1'])).code, 0);
  assert.equal((await r.run(['call', 'acme', 'POST', '/items/danger'])).code, 5);

  // Nobody can point a saved key somewhere else.
  const moved = await r.run(['login', 'acme', '--api', 'http://127.0.0.1:1', '--token-stdin'], {
    input: 'x\n',
  });
  assert.match(moved.err, /goes somewhere else/);
  assert.equal(
    (
      await r.run(['login', 'b', '--api', 'http://api.acme.test', '--token-stdin'], {
        input: 'x\n',
      })
    ).code,
    2,
    'a key never travels in the clear',
  );
  const again = await r.run(['login', 'acme', '--token-stdin'], { input: `${KEY}\n` });
  assert.equal(again.code, 0);
  assert.equal(
    (await r.run(['call', 'acme', 'POST', '/items'])).code,
    0,
    'the rules survive a new login',
  );
  assert.equal(
    (
      await r.run(['login', 'c', '--api', server.url, '--write', 'allow', '--token-stdin'], {
        input: `${KEY}\n`,
      })
    ).code,
    5,
  );

  const log = (await r.run(['log'])).out;
  assert.match(log, /you\s+acme\s+you said no\s+DELETE \/items\/1/);
  assert.match(log, /refused\s+POST \/items\/danger/);
  assert.ok(!log.includes('secret'), 'the record leaves out what is after the "?"');

  await r.run(['lock']);
  assert.equal((await r.run(['call', 'acme', '/me'])).code, 3);
  assert.equal((await r.person(['unlock'])).code, 0);
  assert.equal((await r.run(['call', 'acme', '/me'])).code, 0);

  assert.equal((await r.run(['logout', 'acme'])).code, 5);
  assert.equal((await r.person(['logout', 'acme'])).code, 0);
  assert.equal((await r.run(['call', 'acme', '/me'])).code, 4);

  const folder = join(r.dir, 'r');
  if (process.platform !== 'win32') {
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    for (const name of readdirSync(folder))
      assert.equal(statSync(join(folder, name)).mode & 0o077, 0, name);
  }
  const files = readdirSync(folder)
    .filter((name) => statSync(join(folder, name)).isFile())
    .map((name) => readFileSync(join(folder, name), 'latin1'))
    .join('');
  for (const secret of [KEY, PASS, 'a guess', 'secret=1'])
    assert.ok(!files.includes(secret), secret);
});

test('agents get what they were given', async () => {
  const [r, server] = await Promise.all([home(), api()]);
  const add = (id: string) =>
    r.run(['login', id, '--api', server.url, '--token-stdin'], { input: `${KEY}\n` });
  await add('one');
  await add('two');
  const token = (await r.person(['agents', 'add', 'ci', '--only', 'one'])).out.trim();
  assert.match(token, /^rma_/);
  const env = { REMORA_AGENT_TOKEN: token };
  assert.equal((await r.run(['call', 'one', '/me'], { env })).code, 0);
  const other = await r.run(['call', 'two', '/me'], { env });
  assert.equal(other.code, 5);
  assert.match(other.err, /ci may not use two/);
  assert.ok(!(await r.run(['status'], { env })).out.includes('two'));
  const run = await r.run(['run', '--only', 'two', '--', 'true'], { env });
  assert.equal(run.code, 5);
  // Not even with the passphrase: a token is an agent.
  const sly = await r.run(['rules', 'one', '--write', 'allow', '--passphrase-stdin'], {
    env,
    input: `${PASS}\n`,
  });
  assert.equal(sly.code, 5);
  assert.equal(
    (await r.run(['call', 'one', '/me'], { env: { REMORA_AGENT_TOKEN: 'rma_nope' } })).code,
    5,
  );

  // One agent can't collect what another one asked for.
  await r.run(['call', 'one', 'POST', '/x', '--wait', '0'], { env });
  await r.person(['approve', '1', '--yes']);
  assert.equal((await r.run(['wait', '1'])).code, 1);
  assert.equal((await r.run(['wait', '1'], { env })).code, 0);

  // Fifteen minutes are for one agent and one connection.
  await r.run(['call', 'one', 'POST', '/x', '--wait', '0'], { env });
  await r.person(['approve', '2', '--while']);
  assert.equal((await r.run(['call', 'one', 'POST', '/y'], { env })).code, 0);
  assert.equal((await r.run(['call', 'one', 'POST', '/y', '--wait', '0'])).code, 6);

  await r.person(['agents', 'require', 'on']);
  assert.equal((await r.run(['call', 'one', '/me'])).code, 5);
  assert.equal((await r.run(['call', 'one', '/me'], { env })).code, 0);
  for (const look of [['status'], ['log'], ['approve', '--list']]) {
    assert.equal((await r.run(look)).code, 5, look[0]);
    assert.equal((await r.person(look)).code, 0, look[0]);
  }
  await r.person(['agents', 'remove', 'ci']);
  assert.equal((await r.run(['call', 'one', '/me'], { env })).code, 5);
});

test('without a passphrase it opens by itself', async () => {
  const [r, server] = await Promise.all([home('file'), api()]);
  await r.run(['login', 'acme', '--api', server.url, '--token-stdin'], { input: `${KEY}\n` });
  await r.run(['stop']);
  assert.equal((await r.run(['call', 'acme', '/me'])).code, 0);
  assert.equal((await r.run(['rules', 'acme', '--write', 'allow'])).code, 0);
});

test('many at once, and a daemon that starts only once', async () => {
  const [r, server] = await Promise.all([home('file'), api()]);
  await r.run(['login', 'acme', '--api', server.url, '--token-stdin'], { input: `${KEY}\n` });
  await r.run(['stop']);
  const all = await Promise.all(
    Array.from({ length: 8 }, (_, i) => r.run(['call', 'acme', `/${i}`])),
  );
  all.forEach((one, i) => assert.equal(JSON.parse(one.out).url, `/${i}`));
});

test('a stranger in the place of the daemon gets nothing', async () => {
  const r = await home();
  await r.run(['stop']);
  process.env.REMORA_HOME = r.env.REMORA_HOME;
  let heard = '';
  const stranger = createServer((socket) => {
    socket.on('error', () => {});
    socket.write(`{"hello":"${VERSION}"}\n`);
    socket.on('data', (chunk) => {
      heard += chunk;
      socket.write(`{"proof":"${'0'.repeat(64)}"}\n`);
    });
  });
  await new Promise<void>((done) => stranger.listen(socketPath(), done));
  const { code, err } = await r.person(['unlock']);
  stranger.close();
  assert.equal(code, 1);
  assert.match(err, /Another program answers/);
  assert.match(heard, /^(\{"prove":"\w{64}"\}\n)+$/);
});

test('mistakes are explained', async () => {
  const r = await home();
  for (const [args, says] of [
    [['nonsense'], /There is no "nonsense"/],
    [['call'], /Something is missing/],
    [['call', 'a', '/b', '--what'], /Unknown option/],
    [['login', 'githb'], /Did you mean github/],
    [['login', '../../etc', '--api', 'https://x.test', '--token-stdin'], /can't be a name/],
    [['use', 'a', 'b', '{oops'], /has to be JSON/],
  ] as [string[], RegExp][]) {
    const done = await r.run(args, { input: 'x\n' });
    assert.equal(done.code, 2, args.join(' '));
    assert.match(done.err, says);
  }
  const key = await r.run(['login', 'github']);
  assert.equal(key.code, 4);
  assert.match(key.err, /A person has to run this in a terminal/);
  assert.equal((await r.run(['help'])).code, 0);
});
