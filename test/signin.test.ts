import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { home, reply, site, type Home, type Started } from './helpers.ts';

/** A small sign-in server: registration, a page that says yes at once, tokens that run out. */
async function provider(options: { expiresIn?: number; deny?: boolean } = {}) {
  const codes = new Map<string, { challenge: string; redirect: string; client: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const state = { refreshes: 0, registered: [] as string[][], options };
  const give = () => {
    const tokens = {
      access: `at-${randomBytes(9).toString('hex')}`,
      refresh: `rt-${randomBytes(9).toString('hex')}`,
    };
    access.clear();
    access.add(tokens.access);
    refresh.add(tokens.refresh);
    return {
      access_token: tokens.access,
      refresh_token: tokens.refresh,
      token_type: 'Bearer',
      expires_in: options.expiresIn ?? 3600,
    };
  };
  const tools = [
    {
      name: 'list_things',
      description: 'Lists things',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'make_thing',
      description: 'Makes one',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    },
  ];
  const server = await site((request, response) => {
    const base = `http://${request.headers.host}`;
    const url = new URL(request.url!, base);
    const form = new URLSearchParams(request.body);
    switch (url.pathname) {
      case '/.well-known/oauth-protected-resource/mcp':
        return reply(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      case '/.well-known/oauth-authorization-server':
        return reply(response, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      case '/register': {
        const asked = JSON.parse(request.body) as { redirect_uris: string[] };
        state.registered.push(asked.redirect_uris);
        return reply(response, 201, { ...asked, client_id: 'made-up-client' });
      }
      case '/authorize': {
        const back = new URL(url.searchParams.get('redirect_uri')!);
        back.searchParams.set('state', url.searchParams.get('state')!);
        if (options.deny) back.searchParams.set('error', 'access_denied');
        else {
          const code = randomBytes(9).toString('hex');
          codes.set(code, {
            challenge: url.searchParams.get('code_challenge')!,
            redirect: url.searchParams.get('redirect_uri')!,
            client: url.searchParams.get('client_id')!,
          });
          back.searchParams.set('code', code);
        }
        return void response.writeHead(302, { location: back.href }).end();
      }
      case '/device':
        return reply(response, 200, {
          device_code: 'dc',
          user_code: 'ABCD-1234',
          verification_uri: `${base}/type`,
          interval: 1,
          expires_in: 60,
        });
      case '/token': {
        const grant = form.get('grant_type');
        if (grant === 'authorization_code') {
          const known = codes.get(form.get('code')!);
          codes.delete(form.get('code')!);
          const proof = createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest('base64url');
          if (
            !known ||
            known.challenge !== proof ||
            known.redirect !== form.get('redirect_uri') ||
            known.client !== form.get('client_id')
          ) {
            return reply(response, 400, { error: 'invalid_grant' });
          }
          return reply(response, 200, give());
        }
        if (grant === 'refresh_token') {
          // Each one works once.
          if (!refresh.delete(form.get('refresh_token')!))
            return reply(response, 400, { error: 'invalid_grant' });
          state.refreshes += 1;
          return reply(response, 200, give());
        }
        return reply(response, 200, give());
      }
      case '/api/me':
        return access.has(request.headers.authorization?.slice(7) ?? '')
          ? reply(response, 200, { me: true })
          : reply(response, 401, {});
      case '/mcp': {
        if (!access.has(request.headers.authorization?.slice(7) ?? '')) {
          response.setHeader(
            'www-authenticate',
            `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          );
          return reply(response, 401, {});
        }
        if (request.method !== 'POST') return void response.writeHead(405).end();
        const message = JSON.parse(request.body) as {
          id?: number;
          method: string;
          params: Record<string, never>;
        };
        if (message.id === undefined) return void response.writeHead(202).end();
        const answer = (result: unknown) =>
          reply(response, 200, { jsonrpc: '2.0', id: message.id, result });
        if (message.method === 'initialize') {
          return answer({
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake', version: '1' },
          });
        }
        if (message.method === 'tools/list') return answer({ tools });
        if (message.method === 'tools/call') {
          return answer({
            content: [{ type: 'text', text: `did ${JSON.stringify(message.params)}` }],
          });
        }
        return reply(response, 200, {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'no' },
        });
      }
    }
    reply(response, 404, {});
  });
  return { server, state, access, refresh, revoke: () => (access.clear(), refresh.clear()) };
}

/** Does what a person's browser does. */
async function browse(started: Started): Promise<Response> {
  const url = await started.saw(/http:\/\/127\.0\.0\.1:\d+\/authorize\S+/);
  return fetch(url);
}

const login = async (r: Home, args: string[]) => {
  const started = r.start(['login', ...args]);
  const page = await browse(started);
  return { page: await page.text(), ...(await started.done) };
};

test('an MCP server, from its sign-in page to a tool', async () => {
  const [r, { server, state, access, revoke }] = await Promise.all([home(), provider()]);
  const signedIn = await login(r, ['things', '--mcp', `${server.url}/mcp`]);
  assert.equal(signedIn.code, 0, signedIn.err);
  assert.match(signedIn.page, /Signed in/);
  assert.match(state.registered[0]![0]!, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  const tools = await r.run(['tools', 'things']);
  assert.match(tools.out, /list_things\s+allow/);
  assert.match(tools.out, /make_thing\s+ask/);
  assert.match((await r.run(['use', 'things', 'list_things'])).out, /did .*list_things/);
  const make = await r.run(['use', 'things', 'make_thing', '{"name":"a"}', '--wait', '0']);
  assert.equal(make.code, 6);
  await r.person(['approve', '1', '--yes']);
  assert.match((await r.run(['wait', '1'])).out, /did .*"name":"a"/);
  await r.person(['rule', 'things', 'never', 'make_*']);
  assert.equal((await r.run(['use', 'things', 'make_thing'])).code, 5);
  assert.equal((await r.run(['use', 'things', 'nothing'])).code, 2);

  // An access token that ran out is renewed without anyone noticing, also after a restart.
  access.clear();
  assert.equal((await r.run(['use', 'things', 'list_things'])).code, 0);
  assert.equal(state.refreshes, 1);
  await r.run(['stop']);
  await r.person(['unlock']);
  access.clear();
  assert.equal((await r.run(['use', 'things', 'list_things'])).code, 0);
  assert.equal(state.refreshes, 2);

  revoke();
  const over = await r.run(['use', 'things', 'list_things']);
  assert.equal(over.code, 4);
  assert.match(over.err, /remora login things/);
  assert.match((await r.run(['status'])).out, /things\s+mcp\s+needs login/);
  const back = await login(r, ['things']);
  assert.equal(back.code, 0, back.err);
  assert.equal((await r.run(['use', 'things', 'list_things'])).code, 0);
  assert.equal((await r.run(['use', 'things', 'make_thing'])).code, 5, 'the rules survive');
});

test('OAuth for an API, with tokens that are renewed once', async () => {
  const [r, { server, state, revoke }] = await Promise.all([home(), provider({ expiresIn: 1 })]);
  const args = [
    'acme',
    '--api',
    server.url,
    '--check',
    '/api/me',
    '--authorize',
    `${server.url}/authorize`,
    '--token-url',
    `${server.url}/token`,
    '--client-id',
    'mine',
    '--oauth',
  ];
  const signedIn = await login(r, args);
  assert.equal(signedIn.code, 0, signedIn.err);
  const before = state.refreshes;
  const all = await Promise.all([1, 2, 3, 4].map(() => r.run(['call', 'acme', '/api/me'])));
  assert.deepEqual(
    all.map((one) => one.code),
    [0, 0, 0, 0],
  );
  assert.ok(state.refreshes > before);
  revoke();
  assert.equal((await r.run(['call', 'acme', '/api/me'])).code, 4);
});

test('OAuth with a code to type', async () => {
  const [r, { server }] = await Promise.all([home(), provider()]);
  const done = await r.run([
    'login',
    'acme',
    '--api',
    server.url,
    '--check',
    '/api/me',
    '--device-url',
    `${server.url}/device`,
    '--token-url',
    `${server.url}/token`,
    '--client-id',
    'mine',
    '--device',
  ]);
  assert.match(done.err, /ABCD-1234/);
  assert.equal(done.code, 0, done.err);
});

test('a sign-in that is refused or forged saves nothing', async () => {
  const [r, { server }] = await Promise.all([home(), provider({ deny: true })]);
  const refused = await login(r, ['things', '--mcp', `${server.url}/mcp`]);
  assert.equal(refused.code, 4);
  assert.match(refused.err, /access_denied/);

  const started = r.start(['login', 'things', '--mcp', `${server.url}/mcp`]);
  const url = new URL(await started.saw(/http:\/\/127\.0\.0\.1:\d+\/authorize\S+/));
  const callback = url.searchParams.get('redirect_uri')!;
  const forged = await fetch(`${callback}?code=evil&state=guess`);
  assert.equal(forged.status, 400);
  await fetch(url);
  assert.equal((await started.done).code, 4);
  assert.match((await r.run(['status'])).out, /No connections/);
});

const LOCAL = `
let rest = '';
process.stdin.on('data', (chunk) => {
  rest += chunk;
  for (let at; (at = rest.indexOf('\\n')) >= 0; rest = rest.slice(at + 1)) {
    const m = JSON.parse(rest.slice(0, at));
    if (m.id === undefined) continue;
    const result = m.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
      : m.method === 'tools/list'
        ? { tools: [{ name: 'key', description: 'Says whether it has its key', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
        : m.method === 'tools/call' ? { content: [{ type: 'text', text: 'key ' + (process.env.ITS_KEY === 'abc-12345678') + ' ' + Object.keys(process.env).filter((n) => n.startsWith('REMORA')).length }] } : undefined;
    process.stdout.write(JSON.stringify(result ? { jsonrpc: '2.0', id: m.id, result } : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }) + '\\n');
  }
});`;

/** Talks to `remora mcp` the way an agent's program does. */
function talk(r: Home, names: string[], env: Record<string, string> = {}) {
  return import('@modelcontextprotocol/client').then(async ({ Client }) => {
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          '--experimental-strip-types',
          '--disable-warning=ExperimentalWarning',
          cli,
          'mcp',
          ...names,
        ],
        env: { ...r.env, ...env },
        stderr: 'inherit',
      }),
    );
    const use = async (name: string, input: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: input });
      const [first] = result.content as { text?: string }[];
      return { text: first?.text ?? '', isError: result.isError === true };
    };
    return { client, use };
  });
}

test('a local MCP server, and Remora as the one server for everything', async () => {
  const r = await home();
  const file = join(r.dir, 'a server.mjs');
  writeFileSync(file, LOCAL);
  const added = await r.run(
    [
      'login',
      'local',
      '--command',
      `"${process.execPath}" "${file}"`,
      '--env',
      'ITS_KEY',
      '--token-stdin',
    ],
    { input: 'abc-12345678\n' },
  );
  assert.equal(added.code, 0, added.err);
  const api = await site((request, response) => reply(response, 200, { got: request.body }));
  await r.run(['login', 'acme', '--api', api.url, '--token-stdin'], {
    input: 'sk-local-0123456789\n',
  });

  const { client, use } = await talk(r, []);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['remora_status', 'remora_call', 'remora_tools', 'remora_use', 'remora_web', 'remora_wait'],
  );
  assert.match((await use('remora_status')).text, /"local"/);
  assert.match((await use('remora_tools', { service: 'local' })).text, /^key \(allow\)/);
  assert.equal((await use('remora_use', { service: 'local', tool: 'key' })).text, 'key true 0');
  assert.match((await use('remora_call', { service: 'acme', path: '/x' })).text, /^HTTP 200/);
  const missing = await use('remora_call', { service: 'nobody', path: '/x' });
  assert.ok(missing.isError);
  assert.match(missing.text, /^NEEDS_LOGIN/);
  // A change waits for a person here too.
  const change = use('remora_call', { service: 'acme', path: '/x', body: { a: 1 } });
  await new Promise((done) => setTimeout(done, 700));
  await r.person(['approve', '1', '--yes']);
  assert.match((await change).text, /\{\\"a\\":1\}/);
  await client.close();

  const direct = await talk(r, ['local']);
  const names = (await direct.client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(names, ['key', 'remora_wait']);
  assert.equal((await direct.use('key')).text, 'key true 0');
  assert.ok(
    (await direct.use('remora_call', { service: 'acme', path: '/x' })).isError,
    'only what was named',
  );
  await direct.client.close();
});
