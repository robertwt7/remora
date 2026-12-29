import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CATALOG, ways } from '../src/catalog.ts';
import { decide, describeRequest, graphqlReads, matches } from '../src/policy.ts';
import type { ApiConfig, Permissions } from '../src/types.ts';

const url = (path: string) => new URL(`https://api.example.com${path}`);
const plain: ApiConfig = {
  base: 'https://api.example.com',
  hosts: [{ host: 'api.example.com' }],
  auth: { type: 'header', name: 'authorization', value: 'Bearer {token}' },
  graphql: '/graphql',
};
const body = (query: unknown, more = {}) => Buffer.from(JSON.stringify({ query, ...more }));

test('patterns', () => {
  assert.ok(matches('POST /repos/*/issues', 'POST /repos/site/issues'));
  assert.ok(!matches('POST /repos/*/issues', 'POST /repos/me/site/issues'));
  assert.ok(matches('POST /repos/**/issues', 'POST /repos/me/site/issues'));
  assert.ok(!matches('POST /repos', 'POST /repos/x'));
  assert.ok(!matches('GET /a.b', 'GET /aXb'), 'a dot is only a dot');
  assert.ok(matches('delete_*', 'delete_issue'));
  assert.ok(matches('* /api/*.list', 'POST /api/users.list'));
  assert.ok(!matches('* /api/*.list', 'POST /api/users.list/../chat.postMessage'));
});

test('a never always wins, then the newest', () => {
  const rules = (...pairs: [string, string][]): Permissions => ({
    read: 'allow',
    write: 'ask',
    rules: pairs.map(([effect, pattern]) => ({ effect: effect as 'allow', pattern })),
  });
  assert.equal(decide(rules(), ['POST /a'], false), 'ask');
  assert.equal(decide(rules(), ['GET /a'], true), 'allow');
  assert.equal(decide(rules(['allow', 'POST /**']), ['POST /a'], false), 'allow');
  assert.equal(decide(rules(['never', 'POST /a'], ['allow', '**']), ['POST /a'], false), 'never');
  assert.equal(decide(rules(['allow', '**'], ['ask', 'POST /a']), ['POST /a'], false), 'ask');
});

test('reading and changing', () => {
  const reads = (method: string, path: string, api = plain) =>
    describeRequest(api, method, url(path), undefined).reads;
  assert.ok(reads('GET', '/x'));
  assert.ok(reads('head', '/x'));
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'PURGE']) assert.ok(!reads(method, '/x'));
});

test('a path that can be read in two ways loosens nothing', () => {
  const permissions: Permissions = {
    read: 'allow',
    write: 'ask',
    rules: [
      { effect: 'allow', pattern: 'POST /safe/*' },
      { effect: 'never', pattern: 'DELETE /admin/**' },
    ],
  };
  const of = (method: string, path: string) => {
    const { subjects, reads, strict } = describeRequest(plain, method, url(path), undefined);
    return decide(permissions, subjects, reads, strict);
  };
  assert.equal(of('POST', '/safe/a'), 'allow');
  assert.equal(of('POST', '/safe/..%2fadmin'), 'ask');
  assert.equal(of('POST', '/safe/%252e%252e'), 'ask');
  assert.equal(of('POST', '/safe/../admin'), 'ask', 'dots are gone before the rules look');
  assert.equal(of('DELETE', '/admin%2Fusers'), 'never');
  assert.equal(of('DELETE', '//admin/users'), 'never');
});

test('GraphQL is read by looking at what it does', () => {
  const reads = (query: unknown, more = {}) => graphqlReads(url('/graphql'), body(query, more));
  assert.ok(reads('{ viewer { id } }'));
  assert.ok(reads('query Mine($n: Int = 3) { mutation: issues(first: $n) { id } }'));
  assert.ok(reads('# mutation\nquery { a(text: "mutation { x }") }'));
  assert.ok(reads('fragment F on Mutation { id } query { ...F }'));
  assert.ok(!reads('mutation { deleteAll }'));
  assert.ok(!reads('query A { a } mutation B { b }', { operationName: 'A' }));
  assert.ok(!reads('query A { a(t: """ "x" \\""" """) } mutation B { b }'));
  assert.ok(!reads('subscription { a }'));
  assert.ok(!reads('{ a'), 'broken');
  assert.ok(!reads('a } mutation { b'), 'broken');
  assert.ok(!reads(undefined), 'only a stored id');
  assert.ok(!graphqlReads(url('/graphql'), undefined));
  assert.ok(!graphqlReads(url('/graphql?query=mutation%7Ba%7D'), body('{ a }')));
  const batch = Buffer.from(JSON.stringify([{ query: '{ a }' }, { query: 'mutation { b }' }]));
  assert.ok(!graphqlReads(url('/graphql'), batch));
});

test('Slack changes things through GET, so only its listed calls read', () => {
  const slack = CATALOG.slack!.api!;
  const reads = (path: string) =>
    describeRequest(slack, 'GET', new URL(`https://slack.com${path}`), undefined).reads;
  assert.ok(reads('/api/conversations.history'));
  assert.ok(!reads('/api/chat.postMessage'));
  assert.ok(!reads('/api/chat.postMessage%2F.list'));
});

test('the README names every app, under what agents use of it', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const names = (row: string) =>
    new RegExp(`^\\| ${row} +\\| (.+?) +\\|$`, 'm').exec(readme)![1]!.split(', ');
  const usual = (kind: string) =>
    Object.values(CATALOG)
      .filter((entry) => ways(entry).kind === kind)
      .map((entry) => entry.label.replace(/ bot$| \(.*/, ''));
  assert.deepEqual(names('Its API'), usual('api'));
  assert.deepEqual(names('Its MCP server'), usual('mcp'));
});

test('the page about services has a row for every app', () => {
  const page = readFileSync(new URL('../docs/SERVICES.md', import.meta.url), 'utf8');
  const rows = page
    .split('\n')
    .filter((line) => line.startsWith('| `remora login '))
    .map((line) => line.replace(/ +/g, ' '));
  const expected = Object.entries(CATALOG).map(([id, entry]) => {
    const { kind, signIn, other } = ways(entry);
    const where = signIn !== 'its sign-in page' && entry.keyPage;
    const how = where ? `[${signIn}](${where})` : signIn;
    const cells = [
      `\`remora login ${id}\``,
      entry.label,
      kind === 'api' ? 'API' : 'MCP server',
      how,
      other ? `\`--${other}\`` : '',
    ];
    return `| ${cells.join(' | ')} |`.replace(/ +/g, ' ');
  });
  assert.deepEqual(rows, expected);
});

test('the catalog is sound', () => {
  for (const [id, entry] of Object.entries(CATALOG)) {
    assert.match(id, /^[a-z0-9-]+$/);
    assert.ok(entry.api || entry.mcp, id);
    if (entry.prefer) assert.ok(entry[entry.prefer], id);
    if (entry.api) {
      const { base, hosts, check } = entry.api;
      assert.equal(new URL(base).protocol, 'https:');
      assert.ok(
        hosts.some((one) => one.host === new URL(base).host),
        id,
      );
      if (check) assert.equal(new URL(base + check).host, new URL(base).host);
      assert.ok(entry.keyPage || entry.oauth || id === 'intercom' || id === 'hubspot', id);
    }
    if (entry.mcp?.url) assert.equal(new URL(entry.mcp.url).protocol, 'https:');
  }
});
