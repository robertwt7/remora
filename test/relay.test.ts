import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { connect as connectTls } from 'node:tls';
import { promisify } from 'node:util';
import { Authority } from '../src/certificate.ts';
import { gitOnWindows } from '../src/git.ts';
import { startRelay, type RelayHooks } from '../src/relay.ts';
import { RemoraError, type Service } from '../src/types.ts';
import { home, reply, site } from './helpers.ts';

const exec = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), 'rem-c-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('the certificate is good, and only for its hosts', async () => {
  const authority = new Authority(['api.acme.test']);
  const cert = new X509Certificate(authority.cert);
  assert.ok(cert.ca);
  const good = new X509Certificate(authority.for('api.acme.test').cert);
  assert.ok(good.verify(cert.publicKey));
  assert.equal(good.checkHost('api.acme.test'), 'api.acme.test');
  writeFileSync(join(dir, 'ca.pem'), authority.cert);
  writeFileSync(join(dir, 'good.pem'), authority.for('api.acme.test').cert);
  writeFileSync(join(dir, 'bad.pem'), authority.for('bank.test').cert);
  const verify = (name: string) =>
    exec('openssl', ['verify', '-x509_strict', '-CAfile', join(dir, 'ca.pem'), join(dir, name)]);
  assert.match((await verify('good.pem')).stdout, /good\.pem: OK/);
  await assert.rejects(verify('bad.pem'), /permitted subtree violation/);
});

/** A relay in front of a pretend https service, with everything it does written down. */
async function rig(host = 'localhost') {
  const own = new Authority([host]);
  const got: { method: string; url: string; auth?: string; host?: string; body: string }[] = [];
  const server = createServer(own.for(host), (request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { method = '', url = '', headers } = request;
      got.push({ method, url, auth: headers.authorization!, host: headers.host!, body });
      response.end(`hello ${method} ${url}`);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const service = {
    id: 'acme',
    kind: 'api',
    permissions: { read: 'allow', write: 'ask', rules: [] },
    api: {
      base: `https://${host}:${port}`,
      hosts: [{ host: `${host}:${port}` }],
      auth: { type: 'header', name: 'Authorization', value: 'Bearer {token}' },
      graphql: '/graphql',
    },
  } as unknown as Service;
  const asked: string[] = [];
  let answer = false;
  const hooks: RelayHooks = {
    service: () => service,
    credential: async () => ({ token: 'the-real-key' }),
    gate: async (_service, decision, title, _action, detail) => {
      if (decision === 'allow') return;
      asked.push(`${title} ${detail}`);
      if (!answer) throw new RemoraError('REFUSED', 'no');
    },
    record: () => {},
    needsLogin: () => {},
  };
  const relay = await startRelay([service], hooks, true, { ca: own.cert });
  after(() => {
    relay.close();
    server.close();
    server.closeAllConnections();
  });
  const ca = join(dir, `${relay.port}.pem`);
  writeFileSync(ca, relay.cert);
  const curl = (args: string[], token = relay.token) =>
    exec('curl', [
      '-sS',
      // The curl of Windows wants to look up whether a certificate was taken back.
      ...(process.platform === 'win32' ? ['--ssl-no-revoke'] : []),
      '--max-time',
      '10',
      '--noproxy',
      '',
      '--cacert',
      ca,
      '-x',
      `http://x:${token}@127.0.0.1:${relay.port}`,
      ...args,
    ]);
  return {
    relay,
    port,
    got,
    asked,
    curl,
    base: `https://${host}:${port}`,
    say: (yes: boolean) => (answer = yes),
  };
}

test('the key is added on the way out, and rules hold', async () => {
  const { curl, base, got, asked, say } = await rig();
  const { stdout } = await curl([`${base}/user?a=1`, '-H', 'Authorization: Bearer held-by-remora']);
  assert.equal(stdout, 'hello GET /user?a=1');
  assert.equal(got[0]!.auth, 'Bearer the-real-key');

  assert.match((await curl([`${base}/items`, '-d', 'a=1'])).stdout, /remora_refused/);
  assert.equal(got.length, 1, 'a refused change was never sent');
  assert.match(asked[0]!, /POST localhost:\d+\/items a=1/);
  say(true);
  assert.equal((await curl([`${base}/items`, '-d', 'a=1'])).stdout, 'hello POST /items');
  assert.equal(got[1]!.body, 'a=1');

  // Reading GraphQL goes through without a question, a mutation doesn't.
  const count = asked.length;
  await curl([`${base}/graphql`, '-d', '{"query":"{ me }"}']);
  assert.equal(asked.length, count);
  await curl([`${base}/graphql`, '-d', '{"query":"mutation { x }"}']);
  assert.equal(asked.length, count + 1);
});

test('git asks without a password first, and still gets through', async () => {
  const { relay, got, base } = await rig();
  const ca = join(dir, `${relay.port}.pem`);
  // The pretend service isn't a git server, so git always ends with a complaint.
  const said = await exec('git', ['ls-remote', `${base}/me/site.git`], {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSL_CAINFO: ca,
      HTTPS_PROXY: `http://remora:${relay.token}@127.0.0.1:${relay.port}`,
      NO_PROXY: '',
      ...gitOnWindows({}),
    },
  }).catch((error: Error) => error.message);
  assert.equal(got[0]?.url, '/me/site.git/info/refs?service=git-upload-pack', String(said));
  assert.equal(got[0]?.auth, 'Bearer the-real-key');
});

test('nobody gets in without the token, or out to another host', async () => {
  const { curl, base, got, relay } = await rig();
  await assert.rejects(curl([`${base}/`], 'wrong'), /407/);
  await assert.rejects(curl(['https://example.com/']), /403/);
  assert.equal(relay.hosts.join(), 'localhost');
  assert.equal(got.length, 0);
});

test('a request line cannot send the key to another host', async () => {
  const { relay, port, got } = await rig();
  const ask = (line: string, host = `localhost:${port}`) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(relay.port, '127.0.0.1', () => {
        const auth = Buffer.from(`x:${relay.token}`).toString('base64');
        socket.write(
          `CONNECT localhost:${port} HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`,
        );
        socket.once('data', () => {
          const secure = connectTls({ socket, servername: 'localhost', ca: relay.cert }, () => {
            secure.write(`GET ${line} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
          });
          let text = '';
          secure.on('data', (chunk) => (text += chunk));
          secure.on('end', () => resolve(text));
          secure.on('error', reject);
        });
      });
      socket.on('error', reject);
    });
  assert.match(await ask('/fine'), /200 OK/);
  assert.match(await ask('https://evil.test/x'), /400/);
  await ask('//evil.test/x');
  await ask('/fine', 'evil.test');
  for (const one of got) assert.equal(one.host, `localhost:${port}`);
  assert.equal(got.at(-2)!.url, '//evil.test/x', 'it stays a path');
});

test('remora run, with a real program', async () => {
  const [r, server] = await Promise.all([
    home(),
    site((request, response) => {
      const ok = request.headers.authorization === 'Bearer sk-local-0123456789';
      reply(response, ok ? 200 : 401, { ok, method: request.method });
    }),
  ]);
  const port = String(server.port);
  await r.run(['login', 'acme', '--api', server.url, '--env', 'ACME_KEY', '--token-stdin'], {
    input: 'sk-local-0123456789\n',
  });
  const run = (...command: string[]) => r.start(['run', '--', ...command]);
  const script =
    'console.log(process.env.ACME_KEY, JSON.stringify(process.env)); process.exitCode = 7';
  const seen = await run(process.execPath, '-e', script).done;
  assert.match(seen.out, /^held-by-remora/);
  assert.ok(!seen.out.includes('sk-local'));
  assert.equal(seen.code, 7, 'the exit code is the one of the program');
  const get = await run('curl', '-sS', `http://127.0.0.1:${port}/a`).done;
  assert.match(get.out, /"ok":true/);
  const post = run('curl', '-sS', '-d', 'x=1', `http://127.0.0.1:${port}/b`);
  await post.saw('waiting for a person');
  await r.person(['approve', '1', '--yes']);
  assert.match((await post.done).out, /"ok":true,"method":"POST"/);
  if (process.platform === 'win32') {
    const npm = await run('npm', '--version').done;
    assert.match(npm.out, /^\d+\./, 'npm is a script there, and starts all the same');
  }
  const nothing = await r.run(['run', '--', 'no-such-program']);
  assert.match(nothing.err, /There is no command/);
});
