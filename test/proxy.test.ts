import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer as createProxy, request } from 'node:http';
import { createServer, request as secureRequest } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { Worker } from 'node:worker_threads';
import { Authority } from '../src/certificate.ts';
import { Fence } from '../src/fence.ts';
import { outside, proxyFor } from '../src/outside.ts';
import { home } from './helpers.ts';

/**
 * A company network: its hosts can only be found by the proxy, and the proxy wants a password.
 * Behind it is an API and an MCP server, both with a real https connection.
 */
async function company() {
  const authority = new Authority(['api.company.test']);
  const got: { url: string; auth: string | undefined }[] = [];
  const server = createServer(authority.for('api.company.test'), (request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      got.push({ url: request.url!, auth: request.headers.authorization });
      if (request.url !== '/mcp') return void response.end('{"hello":"from inside"}');
      if (request.method !== 'POST') return void response.writeHead(405).end();
      const { id, method } = JSON.parse(body) as { id?: number; method: string };
      if (id === undefined) return void response.writeHead(202).end();
      const results: Record<string, unknown> = {
        initialize: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'inside', version: '1' },
        },
        'tools/list': { tools: [{ name: 'list_things', inputSchema: { type: 'object' } }] },
      };
      const result = results[method];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          ...(result ? { result } : { error: { code: -32601, message: 'Method not found' } }),
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;

  const asked: string[] = [];
  const sockets = new Set<Socket>();
  const password = `Basic ${Buffer.from('sam:p@ss').toString('base64')}`;
  const proxy = createProxy((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.end('a page through the proxy');
  });
  proxy.on('connect', (request, socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    if (request.headers['proxy-authorization'] !== password) {
      return void socket.end('HTTP/1.1 407 Who are you\r\ncontent-length: 0\r\n\r\n');
    }
    asked.push(request.url!);
    const inside = connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      inside.pipe(socket).pipe(inside);
    });
    socket.once('close', () => inside.destroy());
    inside.on('error', (error) => {
      asked.push(`${request.url} ended with ${error.message}`);
      socket.destroy();
    });
  });
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
  after(() => {
    server.close();
    proxy.close();
    server.closeAllConnections();
    proxy.closeAllConnections();
    sockets.forEach((socket) => socket.destroy());
  });
  const at = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  return { cert: authority.cert, got, asked, at };
}

test('everything goes through a company proxy', async () => {
  const [r, inside] = await Promise.all([home('file'), company()]);
  await r.run(['stop']);
  const ca = join(r.dir, 'company.pem');
  writeFileSync(ca, inside.cert);
  const settings = r.env as Record<string, string>;
  settings.NODE_EXTRA_CA_CERTS = ca;
  settings.HTTPS_PROXY = `http://${inside.at}`;
  const add = ['login', 'acme', '--api', 'https://api.company.test', '--token-stdin', '--no-check'];
  assert.equal((await r.run(add, { input: 'the-real-key\n' })).code, 0);
  const no = await r.run(['call', 'acme', '/things']);
  assert.match(no.err, /The proxy 127\.0\.0\.1:\d+ wants a name and password/);

  await r.run(['stop']);
  settings.HTTPS_PROXY = `http://sam:p%40ss@${inside.at}`;
  const yes = await r.run(['call', 'acme', '/things']);
  assert.match(yes.out, /from inside/, yes.err);
  assert.deepEqual(inside.got.at(-1), { url: '/things', auth: 'Bearer the-real-key' });
  assert.equal(inside.asked.at(-1), 'api.company.test:443');
  const doctor = (await r.run(['doctor'])).out;
  assert.match(doctor, new RegExp(`Proxy +${inside.at}`));
  assert.ok(!doctor.includes('p%40ss') && !doctor.includes('p@ss'));

  const mcp = await r.run(['login', 'things', '--mcp', 'https://api.company.test/mcp']);
  assert.equal(mcp.code, 0, mcp.err);
  assert.match((await r.run(['tools', 'things'])).out, /list_things/);

  // The certificate of the run replaces the one of the company, for the program inside only.
  const windows = process.platform === 'win32' ? ['--ssl-no-revoke'] : [];
  const script = `const { execFileSync } = require('child_process');
    process.stdout.write(execFileSync('curl', ['-sS', ...${JSON.stringify(windows)}, '--cacert',
      process.env.CURL_CA_BUNDLE, 'https://api.company.test/ran']))`;
  const ran = await r.run(['run', '--', process.execPath, '-e', script]);
  assert.match(ran.out, /from inside/, `${ran.out}${ran.err}${inside.asked.join('\n')}`);
  assert.deepEqual(inside.got.at(-1), { url: '/ran', auth: 'Bearer the-real-key' });
  const files =
    "for (const n of ['CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS']) console.log(fs.readFileSync(process.env[n], 'utf8'))";
  const trusts = (await r.run(['run', '--', process.execPath, '-e', files])).out;
  assert.equal(
    trusts.split(inside.cert.trim()).length,
    3,
    'both still have the one of the company',
  );
});

test('a website goes through it too, and the fence still holds', async () => {
  const inside = await company();
  process.env.HTTPS_PROXY = `http://sam:p%40ss@${inside.at}`;
  process.env.HTTP_PROXY = `http://${inside.at}`;
  process.env.NO_PROXY = 'near.test, *.close.test,10.1.2.3:8080';
  after(() => {
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) delete process.env[name];
  });
  const fence = new Fence({ learning: false, hosts: ['company.test', '10.0.0.7'], loads: [] });
  await fence.start();
  after(() => fence.stop());
  const open = (target: string) =>
    new Promise<number>((done) => {
      const ask = request({ port: fence.port, method: 'CONNECT', path: target, agent: false });
      ask.once('connect', (reply, socket) => (socket.destroy(), done(reply.statusCode!)));
      ask.end();
    });
  assert.equal(await open('shop.company.test:443'), 200);
  assert.deepEqual(inside.asked, ['shop.company.test:443']);
  assert.equal(await open('stranger.test:443'), 403);
  assert.equal(await open('10.0.0.7:443'), 403, 'a private address, though it was on the list');
  const plain = await new Promise<string>((done) => {
    const path = 'http://shop.company.test/page?a=1';
    request({ port: fence.port, path, agent: false }, (reply) =>
      reply.on('data', (chunk) => done(String(chunk))),
    ).end();
  });
  assert.equal(plain, 'a page through the proxy');
  assert.deepEqual(inside.asked.slice(1), ['GET http://shop.company.test/page?a=1']);

  for (const [host, port, direct] of [
    ['localhost', 80, true],
    ['127.0.0.1', 5000, true],
    ['[::1]', 443, true],
    ['near.test', 443, true],
    ['very.near.test', 443, true],
    ['a.close.test', 443, true],
    ['notnear.test', 443, false],
    ['10.1.2.3', 8080, true],
    ['10.1.2.3', 443, false],
  ] as const) {
    assert.equal(proxyFor(host, port, true) === undefined, direct, `${host}:${port}`);
  }
});

test('a service that answers before Node looks is not taken for a broken one', async () => {
  const authority = new Authority(['quick.test']);
  // In a thread of its own, so that it answers while this one is busy.
  const service = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const server = require('node:https').createServer(workerData, (_, reply) => reply.end('quick'));
     server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));`,
    { eval: true, workerData: authority.for('quick.test') },
  );
  after(() => service.terminate());
  const port = await new Promise<number>((done) => service.once('message', done));
  const agent = Object.create(outside) as typeof outside;
  agent.createConnection = (options, done) =>
    outside.createConnection(options as never, (error, socket) => {
      const until = performance.now() + 50;
      while (performance.now() < until);
      done?.(error, socket as never);
    });
  const answer = await new Promise<string>((done, fail) => {
    const options = { host: '127.0.0.1', port, servername: 'quick.test', ca: authority.cert };
    secureRequest({ ...options, agent }, (reply) => reply.once('data', (text) => done(`${text}`)))
      .once('error', fail)
      .end();
  });
  assert.equal(answer, 'quick');
});
