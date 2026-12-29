#!/usr/bin/env node
import spawn from 'cross-spawn';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { CATALOG, siteNote, type CatalogEntry, type OAuthEntry } from './catalog.ts';
import { ask, start, stopDaemon } from './client.ts';
import { gitOnWindows } from './git.ts';
import { help, HELP } from './help.ts';
import {
  everything,
  firstLine,
  interactive,
  keys,
  onErr,
  onOut,
  openPage,
  out,
  question,
  say,
  table,
} from './terminal.ts';
import { ago, oneLine, plain } from './text.ts';
import { EXIT, RemoraError } from './types.ts';
import type {
  ApiConfig,
  Auth,
  Kind,
  LogEvent,
  McpConfig,
  Permissions,
  Service,
  WebConfig,
} from './types.ts';
import { VERSION } from './version.ts';

const usage = (message: string) => new RemoraError('USAGE', message);

type Options = NonNullable<ParseArgsConfig['options']>;
const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const many = { type: 'string', multiple: true } as const;

function parse<const T extends Options>(args: string[], options: T, least = 0, most = least) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true });
  } catch (error) {
    throw usage((error as Error).message.split('. ')[0]!);
  }
  const { positionals } = parsed;
  if (positionals.length < least) throw usage('Something is missing.');
  if (positionals.length > most) throw usage(`What is "${oneLine(positionals[most]!, 60)}" for?`);
  return parsed;
}

const json = (value: unknown) => out(JSON.stringify(value, null, 2));

const seconds = (value: string | undefined): number | undefined => {
  const given = value ?? process.env.REMORA_WAIT;
  if (given === undefined) return undefined;
  const n = Number(given);
  if (!(n >= 0)) throw usage('--wait takes a number of seconds.');
  return n;
};

// ---- The vault ----

interface VaultState {
  exists: boolean;
  unlocked: boolean;
  passphrase: boolean;
}

/** Set once `--passphrase-stdin` was read, because standard input has only one first line. */
let given: string | undefined;

async function passphrase(prompt = 'Passphrase: '): Promise<string> {
  if (given !== undefined) return given;
  if (!interactive()) {
    throw new RemoraError(
      'REFUSED',
      'Only a person can do this. Run it in a terminal of your own.',
    );
  }
  given = await question(prompt, true);
  return given;
}

async function setup(noPassphrase = false): Promise<void> {
  if (given !== undefined) {
    if (given.length < 8) throw usage('A passphrase needs at least 8 characters.');
    return void (await ask('setup', { passphrase: given }));
  }
  if (noPassphrase) {
    await ask('setup', {});
    say('The vault is ready. Its key is in a file that only you can read.');
    say('Any program that runs as you, an agent too, could read it and change your rules.');
    return;
  }
  if (!interactive()) {
    throw new RemoraError('LOCKED', 'There is no vault yet. A person has to run: remora setup');
  }
  say(onErr('bold', 'Choose a passphrase for your vault.'));
  say('It locks your logins, and it proves that you are you when an agent wants something.');
  say('Nobody can recover it. If you forget it, you sign in to everything again.\n');
  for (;;) {
    const first = await question('Passphrase: ', true);
    if (first.length < 8) {
      say('That is too short. Use at least 8 characters; a few words work well.\n');
      continue;
    }
    if ((await question('Once more:  ', true)) !== first) {
      say("Those weren't the same.\n");
      continue;
    }
    await ask('setup', { passphrase: first });
    say('The vault is ready.\n');
    return;
  }
}

async function open(): Promise<void> {
  const vault = await ask<VaultState>('vault');
  if (!vault.exists) return setup();
  if (vault.unlocked || !vault.passphrase) return;
  if (given !== undefined) return void (await ask('unlock', { passphrase: given }));
  if (!interactive()) {
    throw new RemoraError('LOCKED', 'The vault is locked. A person has to run: remora unlock');
  }
  for (let left = 3; ; left -= 1) {
    try {
      await ask('unlock', { passphrase: await question('Passphrase: ', true) });
      return;
    } catch (error) {
      if (left <= 1 || (error as Error).message === 'Called off.') throw error;
      say((error as Error).message);
    }
  }
}

/** Looks at something. Where agents need a token, a person shows who they are instead. */
async function look<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!process.env.REMORA_AGENT_TOKEN) {
    const vault = await ask<VaultState>('vault');
    if (
      vault.unlocked &&
      vault.passphrase &&
      (await ask<{ requireAgent: boolean }>('settings')).requireAgent
    ) {
      if (given !== undefined || interactive())
        return ask<T>(cmd, { ...args, passphrase: await passphrase() });
    }
  }
  return ask<T>(cmd, args);
}

/** Runs something only a person may do: with the passphrase, when there is one. */
async function asPerson<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const vault = await ask<VaultState>('vault');
  if (!vault.exists) throw new RemoraError('LOCKED', 'There is no vault yet. Run: remora setup');
  if (vault.passphrase) return ask<T>(cmd, { ...args, passphrase: await passphrase() });
  return ask<T>(cmd, args);
}

// ---- Signing in ----

interface Saved {
  id: string;
  kind: Kind;
  label: string;
  api?: ApiConfig;
  mcp?: McpConfig;
  web?: WebConfig;
  user?: string;
  oauth?: { clientId: string; scope?: string };
}

const loginOptions = {
  as: text,
  key: flag,
  oauth: flag,
  device: flag,
  mcp: { type: 'string' } as const,
  web: flag,
  api: { type: 'string' } as const,
  header: text,
  'query-key': text,
  user: text,
  check: text,
  'no-check': flag,
  graphql: text,
  env: text,
  host: many,
  command: text,
  'client-id': text,
  'client-secret-stdin': flag,
  scope: text,
  authorize: text,
  'token-url': text,
  'device-url': text,
  read: text,
  write: text,
  headless: flag,
  'token-stdin': flag,
  json: flag,
} as const;

/** `--mcp` and `--api` may stand alone, for a known service, or take an address. */
function bareFlags(args: string[]): { args: string[]; bare: Set<string> } {
  const bare = new Set<string>();
  const rest = args.filter((arg, i) => {
    if ((arg === '--mcp' || arg === '--api') && !/^https?:\/\//.test(args[i + 1] ?? '')) {
      bare.add(arg.slice(2));
      return false;
    }
    return true;
  });
  return { args: rest, bare };
}

/** Splits a command at its spaces, except inside quotes. A backslash is only a backslash. */
function words(command: string): string[] {
  return [...command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map(([word]) =>
    word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'),
  );
}

function headerAuth(value: string): Auth {
  const at = value.indexOf(':');
  if (at < 1 || !value.includes('{token}')) {
    throw usage(`--header looks like this: --header 'X-Api-Key: {token}'`);
  }
  return { type: 'header', name: value.slice(0, at).trim(), value: value.slice(at + 1).trim() };
}

async function login(raw: string[]): Promise<void> {
  const { args, bare } = bareFlags(raw);
  const { values, positionals } = parse(args, loginOptions, 1);
  const what = positionals[0]!;
  const isAddress = /^https?:\/\//i.test(what) || (what.includes('.') && !CATALOG[what]);
  const entry: CatalogEntry | undefined = CATALOG[what.toLowerCase()];
  const fromKeyboard = !values['token-stdin'] && !values['client-secret-stdin'];
  if (given !== undefined && !fromKeyboard)
    throw usage('Only one thing can come from standard input.');
  await open();

  // Something that was signed in to before keeps its address and its rules.
  const known = (values.as ?? what).toLowerCase();
  const status = await look<{ services: { id: string }[] }>('status');
  const saved = status.services.some((one) => one.id === known)
    ? await look<Saved>('config', { id: known })
    : undefined;

  let service: Partial<Service> & { id: string; kind: Kind; label: string };
  let method: string;
  let oauth: OAuthEntry | undefined = entry?.oauth;
  let userName = entry?.userName;

  const customApi = values.api;
  const customMcp = values.mcp;
  const wantsNew = customApi || customMcp || values.command || values.web || bare.size > 0;

  if (saved && !wantsNew) {
    const { id, kind, label, api, mcp, web } = saved;
    service = { id, kind, label, ...(api && { api }), ...(mcp && { mcp }), ...(web && { web }) };
    method =
      kind === 'web' ? 'web' : kind === 'mcp' && !mcp?.auth && !mcp?.command ? 'browser' : 'key';
    if (service.web) {
      const { web } = service;
      service.web = {
        ...web,
        hosts: [...new Set([...web.hosts, ...(values.host ?? [])])],
        ...(values.check ? { check: values.check } : {}),
      };
    }
    if (saved.oauth) {
      method = values.device || (api?.oauth && !api.oauth.authorize) ? 'device' : 'oauth';
      values['client-id'] ??= saved.oauth.clientId;
      if (saved.oauth.scope) values.scope ??= saved.oauth.scope;
      oauth = api?.oauth ?? oauth;
      if (!oauth)
        throw usage(`Sign in again with the options you used at first, or: remora logout ${id}`);
    }
    if (saved.user !== undefined) userName ??= 'User name';
  } else if (customApi || (!entry && values.authorize)) {
    if (!customApi) throw usage('--api <address> is missing.');
    const base = new URL(customApi).origin;
    const auth: Auth = values.header
      ? headerAuth(values.header)
      : values['query-key']
        ? { type: 'query', name: values['query-key'] }
        : values.user !== undefined
          ? { type: 'basic', user: '{user}', pass: '{token}' }
          : { type: 'header', name: 'Authorization', value: 'Bearer {token}' };
    const api: ApiConfig = {
      base,
      hosts: [new URL(base).host, ...(values.host ?? [])].map((host) => ({ host })),
      auth,
    };
    if (values.check) api.check = values.check;
    if (values.graphql) api.graphql = values.graphql;
    if (values.env) api.env = values.env.split(',');
    service = { id: known, kind: 'api', label: what, api };
    method = 'key';
    if (values.authorize && values['token-url']) {
      oauth = { authorize: values.authorize, token: values['token-url'] };
    }
    if (values['device-url'] && values['token-url']) {
      oauth = { ...oauth, device: values['device-url'], token: values['token-url'] };
    }
    if (oauth) {
      api.oauth = oauth;
      method = values.device || !oauth.authorize ? 'device' : 'oauth';
    }
  } else if (customMcp || values.command) {
    const mcp: McpConfig = {};
    if (values.command) {
      const [command, ...rest] = words(values.command);
      Object.assign(mcp, { command, args: rest });
      if (values.env) mcp.env = values.env;
    } else {
      mcp.url = customMcp!;
      if (values.header) mcp.auth = headerAuth(values.header);
      else if (values.key || values['token-stdin']) {
        mcp.auth = { type: 'header', name: 'Authorization', value: 'Bearer {token}' };
      }
    }
    service = { id: known, kind: 'mcp', label: what, mcp };
    method = mcp.auth || mcp.env ? 'key' : mcp.command ? 'none' : 'browser';
  } else if (isAddress || values.web) {
    const url = new URL(/^https?:\/\//i.test(what) ? what : `https://${what}`);
    const host = url.hostname.replace(/^www\./, '');
    const web: WebConfig = {
      start: url.href,
      hosts: [host, ...(values.host ?? [])],
      loads: [],
      headless: values.headless ?? false,
    };
    if (values.check) web.check = values.check;
    service = { id: (values.as ?? host).toLowerCase(), kind: 'web', label: host, web };
    method = 'web';
  } else if (entry) {
    const usual = entry.prefer ?? (entry.api ? 'api' : 'mcp');
    const kind = bare.has('mcp')
      ? 'mcp'
      : bare.has('api') || values.key || values.oauth || values.device
        ? 'api'
        : usual;
    const config = entry[kind];
    if (!config)
      throw usage(`${entry.label} has no ${kind === 'api' ? 'API' : 'MCP server'} in the list.`);
    const id = known === what.toLowerCase() && kind !== usual ? `${known}-${kind}` : known;
    service = { id, kind, label: entry.label, [kind]: config };
    method = kind === 'mcp' ? (entry.mcp!.auth ? 'key' : 'browser') : 'key';
    const other = kind === 'mcp' ? 'api' : 'mcp';
    say(
      `${entry.label}: your agents will use its ${THING[kind]}.` +
        (entry[other]
          ? ` For its ${THING[other]} instead: remora login ${what.toLowerCase()} --${other}`
          : ''),
    );
    if (kind === 'api' && (values.oauth || values['client-id'] || !entry.keyPage)) {
      if (entry.oauth) method = values.device ? 'device' : 'oauth';
    }
    if (values.device) method = 'device';
  } else {
    const close = Object.keys(CATALOG).filter((id) =>
      id.startsWith(what.slice(0, 3).toLowerCase()),
    );
    throw usage(
      `"${oneLine(what, 40)}" isn't in the list.${close.length > 0 ? ` Did you mean ${close.join(' or ')}?` : ''}\n` +
        `For a website, give its address: remora login example.com\n` +
        `For another API: remora login ${oneLine(what, 40)} --api https://api.example.com\n` +
        `For another MCP server: remora login ${oneLine(what, 40)} --mcp https://mcp.example.com/mcp`,
    );
  }
  if ((values.oauth || values.device) && !oauth)
    throw usage(`${service.label} has no OAuth in the list.`);

  const request: Record<string, unknown> = { service, method, check: !values['no-check'] };
  if (values.scope) request.scope = values.scope;
  const { requireAgent } = await ask<{ requireAgent: boolean }>('settings');
  const wider = saved?.web && service.web?.hosts.some((host) => !saved.web!.hosts.includes(host));
  if (requireAgent || wider) request.passphrase = await passphrase();
  if (values.read || values.write) {
    const permissions: Partial<Permissions> = {};
    if (values.read) permissions.read = values.read as Permissions['read'];
    if (values.write) permissions.write = values.write as Permissions['write'];
    request.permissions = permissions;
    if ((await ask<VaultState>('vault')).passphrase) request.passphrase = await passphrase();
  }

  if (method === 'web') {
    const note = siteNote(new URL(service.web!.start).hostname);
    if (note) {
      say(
        `${onErr('yellow', 'Before you go on:')} ${note.note}${note.link ? `\n${note.link}` : ''}\n`,
      );
      if (interactive() && !/^y/i.test(await question('Go on? [y/N] '))) {
        throw new RemoraError('ERROR', 'Nothing changed.');
      }
    }
  } else if (method === 'oauth' || method === 'device') {
    request.oauth = oauth;
    request.clientId = values['client-id'];
    if (!request.clientId) {
      say(
        `${service.label} wants to know which app is asking, so you need an OAuth client of your own.`,
      );
      say(
        'docs/SERVICES.md says how to make one. Its callback address is http://127.0.0.1/callback\n',
      );
      request.clientId = await question('Client id: ');
    }
    if (values['client-secret-stdin']) request.clientSecret = await firstLine();
    else if (interactive() && method === 'oauth') {
      request.clientSecret = await question('Client secret (Enter if there is none): ', true);
    }
  } else if (method === 'key') {
    if (userName) request.user = values.user || (await question(`${userName}: `));
    else if (values.user !== undefined) request.user = values.user;
    if (values['token-stdin']) {
      request.token = (await firstLine()).trim();
    } else {
      if (!interactive()) {
        throw new RemoraError(
          'NEEDS_LOGIN',
          `A person has to run this in a terminal, because it asks for a key: remora login ${raw.join(' ')}`,
        );
      }
      if (entry?.keyPage) {
        say(
          `Make a key here, with as few rights as you need:\n${onErr('underline', entry.keyPage)}\n`,
        );
      }
      request.token = (
        await question(`${service.label} ${entry?.keyName ?? 'key'}: `, true)
      ).trim();
    }
  }

  let stopKeys: (() => void) | undefined;
  const running = await start('login', request, (event) => {
    if (typeof event.open === 'string') {
      say(
        event.code
          ? `Open this page and type the code ${onErr('bold', String(event.code))}\n${event.open}`
          : `Sign in on this page. It should open by itself:\n${event.open}`,
      );
      openPage(event.open);
    } else if (event.window) {
      say(`A browser window is opening. Sign in to ${service.label} there, as you always do.`);
      say(
        interactive()
          ? // On a Mac, an app goes on after its last window.
            `When you see your account, ${process.platform === 'darwin' ? '' : 'close the window, or '}press Enter here. Remora can't see what you type.`
          : "When you see your account, close the window. Remora can't see what you type.",
      );
      if (interactive()) {
        stopKeys = keys((key) => {
          if (key === '\r' || key === '\n') running.more({ finish: true });
          if (key === '\x03') {
            stopKeys?.();
            running.close();
          }
        });
      }
    } else if (event.saving) {
      say('Saving the login. This takes half a minute.');
    } else if (event.checking) {
      say('Checking that it worked…');
    }
  });
  let view: View;
  try {
    view = (await running.result) as View;
  } finally {
    stopKeys?.();
    running.close();
  }
  if (values.json) return json(view);
  if (view.state === 'needs_login') {
    say(`${onErr('yellow', 'Not signed in.')} ${view.label} still shows its sign-in page.`);
    say(`Try again: remora login ${view.id}`);
    say(
      'If you did sign in: some sites forget a login when the window closes. For those, use: ' +
        `remora web handoff ${view.id}`,
    );
    process.exitCode = EXIT.NEEDS_LOGIN;
    return;
  }
  say(
    `${onErr('green', 'Signed in to')} ${onErr('bold', view.id)}.` +
      (view.state === 'unsure' ? " Remora couldn't tell for sure that the login works." : ''),
  );
  const { read, write } = view.permissions;
  say(`Reading: ${read}. Changing things: ${write}. To change that: remora rules ${view.id}`);
  say(`Try it: ${tryIt(view)}`);
}

const tryIt = ({ id, kind }: View) =>
  ({
    api: `remora call ${id} ${CATALOG[id]?.api?.check ?? '/'}`,
    mcp: `remora tools ${id}`,
    web: `remora web open ${id}`,
  })[kind];

// ---- Looking ----

interface View {
  id: string;
  kind: Kind;
  label: string;
  state: string;
  permissions: Permissions;
  where: string;
  checkedAt?: number;
  hosts?: string[];
  loads?: string[];
  refused?: string[];
  headless?: boolean;
}

const STATE: Record<string, string> = {
  ok: 'ok',
  needs_login: 'needs login',
  unsure: 'not sure',
  locked: 'locked',
};

async function status(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { json: flag }, 0, 1);
  if (positionals[0]) {
    const view = await look<View>('show', { id: positionals[0] });
    if (values.json) return json(view);
    out(`${onOut('bold', view.id)}  ${view.label}, ${view.kind}, ${STATE[view.state]}`);
    out(`At: ${view.where}`);
    printRules(view);
    if (view.hosts) {
      out(`Window: ${view.headless ? 'hidden' : 'visible'}`);
      out(`The agent may visit: ${view.hosts.join(', ')}`);
      out(`Pages may also load from ${view.loads!.length} other hosts`);
      if (view.refused!.length > 0) out(`Refused since it opened: ${view.refused!.join(', ')}`);
    }
    return;
  }
  const all = await look<{
    exists: boolean;
    locked?: boolean;
    waiting?: number;
    services: (View & { state: string })[];
  }>('status');
  if (values.json) return json(all);
  if (!all.exists) return out('Nothing here yet. Start with: remora login github');
  if (all.locked) {
    out(
      `Locked, with ${all.services.length} connection${all.services.length === 1 ? '' : 's'}. A person can run: remora unlock`,
    );
    process.exitCode = EXIT.LOCKED;
    return;
  }
  if (all.services.length === 0) return out('No connections yet. Start with: remora login github');
  out(
    table([
      ['NAME', 'KIND', 'LOGIN', 'READ', 'WRITE', 'AT'],
      ...all.services.map((one) => [
        one.id,
        one.kind,
        STATE[one.state] ?? one.state,
        one.permissions.read,
        one.permissions.write + (one.permissions.rules.length > 0 ? '*' : ''),
        one.where.length > 60 ? `${one.where.slice(0, 57)}…` : one.where,
      ]),
    ]),
  );
  if (all.services.some((one) => one.permissions.rules.length > 0)) {
    out('* has exceptions: remora rules <name>');
  }
  if (all.waiting) out(`\n${all.waiting} waiting for you: remora approve`);
}

function printRules({ id, kind, permissions }: View): void {
  out(`Reading: ${permissions.read}`);
  out(`Changing things: ${permissions.write}`);
  for (const rule of permissions.rules) out(`  ${rule.effect.padEnd(5)}  ${rule.pattern}`);
  if (permissions.rules.length === 0) {
    const example = { api: 'POST /repos/**', mcp: 'create_*', web: 'click' }[kind];
    out(`No exceptions. To add one: remora rule ${id} allow "${example}"`);
  }
}

async function rules(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { read: text, write: text, json: flag }, 1);
  const id = positionals[0]!;
  const changes = values.read || values.write;
  const view = changes
    ? await asPerson<View>('rules', { id, read: values.read, write: values.write })
    : await look<View>('show', { id });
  if (values.json) return json(view.permissions);
  printRules(view);
}

async function rule(args: string[]): Promise<void> {
  const { positionals } = parse(args, {}, 3);
  const [id, effect, pattern] = positionals as [string, string, string];
  const remove = effect === 'remove';
  if (!remove && !['allow', 'ask', 'never'].includes(effect)) {
    throw usage('Say allow, ask, never or remove.');
  }
  printRules(await asPerson<View>('rules', { id, pattern, ...(remove ? {} : { effect }) }));
}

async function hosts(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { load: flag }, 1, 3);
  const [id, action, host] = positionals;
  if (!action) {
    const view = await look<View>('show', { id });
    if (!view.hosts) throw usage(`${id} isn't a website.`);
    out(`The agent may visit:\n${view.hosts.map((one) => `  ${one}`).join('\n')}`);
    out(
      `Pages may load from:\n${view.loads!.map((one) => `  ${one}`).join('\n') || '  (nothing else)'}`,
    );
    return;
  }
  if (!host || !['add', 'remove'].includes(action))
    throw usage('Say: remora hosts <name> add <host>');
  const key = action === 'remove' ? 'removeHosts' : values.load ? 'addLoads' : 'addHosts';
  await asPerson('rules', { id, [key]: [host] });
  say('Done.');
}

async function log(args: string[]): Promise<void> {
  const { values, positionals } = parse(
    args,
    { json: flag, n: { type: 'string', short: 'n' } },
    0,
    1,
  );
  const events = await look<LogEvent[]>('log', {
    limit: Number(values.n ?? 50),
    service: positionals[0],
  });
  if (values.json) return json(events);
  if (events.length === 0) return out('Nothing has happened yet.');
  out(
    table(
      events.map((one) => [
        new Date(one.at).toLocaleString('sv-SE'),
        one.agent,
        one.service,
        one.result,
        plain(one.action, 140),
      ]),
    ),
  );
}

// ---- Using ----

interface Reply {
  status: number;
  headers: [string, string][];
  body: string;
}

function printReply(reply: Reply, include: boolean, file?: string): void {
  const good = reply.status < 400;
  if (include)
    out(`HTTP ${reply.status}\n${reply.headers.map((pair) => pair.join(': ')).join('\n')}\n`);
  else say(onErr(good ? 'dim' : 'yellow', `HTTP ${reply.status}`));
  const body = Buffer.from(reply.body, 'base64');
  if (file) {
    writeFileSync(file, body);
    say(`${body.length} bytes in ${file}`);
  } else {
    process.stdout.write(body);
    if (body.length > 0 && body.at(-1) !== 10) process.stdout.write('\n');
  }
  if (reply.status === 401) {
    say('NEEDS_LOGIN The service did not accept the credential.');
    process.exitCode = EXIT.NEEDS_LOGIN;
  } else if (!good) process.exitCode = EXIT.ERROR;
}

async function callApi(args: string[]): Promise<void> {
  const { values, positionals } = parse(
    args,
    {
      method: { type: 'string', short: 'X' },
      data: { type: 'string', short: 'd' },
      header: { type: 'string', short: 'H', multiple: true },
      query: { type: 'string', short: 'q', multiple: true },
      include: { type: 'boolean', short: 'i' },
      output: { type: 'string', short: 'o' },
      wait: text,
    },
    2,
    3,
  );
  const id = positionals[0]!;
  // Both `call github /user` and `call github GET /user` read well.
  const spelled = positionals.length === 3 ? positionals[1] : undefined;
  let body: Buffer | undefined;
  if (values.data !== undefined) {
    body =
      values.data === '@-'
        ? await everything()
        : values.data.startsWith('@')
          ? readFileSync(values.data.slice(1))
          : Buffer.from(values.data);
  }
  const pair = (one: string, by: string): [string, string] => {
    const at = one.indexOf(by);
    if (at < 1) throw usage(`"${oneLine(one, 60)}" needs a "${by}".`);
    return [one.slice(0, at).trim(), one.slice(at + 1).trim()];
  };
  const headers = (values.header ?? []).map((one) => pair(one, ':'));
  if (body && !headers.some(([name]) => name.toLowerCase() === 'content-type')) {
    const looksJson = /^\s*[[{]/.test(body.toString('utf8', 0, 20));
    headers.push([
      'content-type',
      looksJson ? 'application/json' : 'application/x-www-form-urlencoded',
    ]);
  }
  const reply = await ask<Reply>('call', {
    id,
    method: values.method ?? spelled ?? (body ? 'POST' : 'GET'),
    target: positionals.at(-1),
    headers,
    query: (values.query ?? []).map((one) => pair(one, '=')),
    body: body?.toString('base64'),
    wait: seconds(values.wait),
  });
  printReply(reply, values.include ?? false, values.output);
}

interface ToolResult {
  content?: { type: string; text?: string; data?: string; mimeType?: string; uri?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

function printTool(result: ToolResult, asJson: boolean): void {
  if (asJson) json(result);
  else {
    for (const part of result.content ?? []) {
      if (part.type === 'text') out(part.text ?? '');
      else if (part.data)
        out(
          `[${part.mimeType ?? part.type}, ${part.data.length} characters of base64: use --json]`,
        );
      else out(JSON.stringify(part));
    }
    if (!result.content?.length && result.structuredContent) json(result.structuredContent);
  }
  if (result.isError) process.exitCode = EXIT.ERROR;
}

async function tools(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { json: flag }, 1, 2);
  const all = await ask<
    { name: string; description: string; decision: string; inputSchema: unknown }[]
  >('tools', { id: positionals[0] });
  const [, name] = positionals;
  if (name) {
    const one = all.find((tool) => tool.name === name);
    if (!one) throw usage(`There is no tool "${oneLine(name, 60)}".`);
    if (values.json) return json(one);
    out(`${onOut('bold', one.name)} (${one.decision})\n${plain(one.description)}\n`);
    return json(one.inputSchema);
  }
  if (values.json) return json(all);
  out(table(all.map((t) => [t.name, t.decision, oneLine(t.description.split('\n')[0]!, 100)])));
}

async function use(args: string[]): Promise<void> {
  const { values, positionals } = parse(
    args,
    { data: { type: 'string', short: 'd' }, wait: text, json: flag },
    2,
    3,
  );
  const raw = values.data ?? positionals[2] ?? '{}';
  const source =
    raw === '@-' || raw === '-'
      ? (await everything()).toString('utf8')
      : raw.startsWith('@')
        ? readFileSync(raw.slice(1), 'utf8')
        : raw;
  let input: unknown;
  try {
    input = JSON.parse(source);
  } catch {
    throw usage(
      `The input has to be JSON: remora use ${positionals[0]} ${positionals[1]} '{"name": "value"}'`,
    );
  }
  const [id, tool] = positionals;
  printTool(
    await ask<ToolResult>('use', { id, tool, input, wait: seconds(values.wait) }),
    values.json ?? false,
  );
}

async function web(args: string[]): Promise<void> {
  const { values, positionals } = parse(
    args,
    {
      diff: flag,
      full: flag,
      reason: text,
      timeout: text,
      wait: text,
      headless: flag,
      visible: flag,
    },
    2,
    4,
  );
  const [action, id, ...rest] = positionals as [string, string, ...string[]];
  if (action === 'window') {
    if (!values.headless && !values.visible) throw usage('Say --headless or --visible.');
    await asPerson('rules', { id, headless: values.headless === true });
    return say('Done.');
  }
  const send: Record<string, unknown> = { id, action, wait: seconds(values.wait) };
  const [first, second] = rest;
  switch (action) {
    case 'fill':
    case 'select':
      if (first === undefined || second === undefined)
        throw usage(`Say: remora web ${action} ${id} e12 "text"`);
      Object.assign(send, { ref: first, value: second });
      break;
    case 'press':
      Object.assign(send, second === undefined ? { value: first } : { ref: first, value: second });
      if (first === undefined) throw usage(`Say: remora web press ${id} Enter`);
      break;
    case 'click':
    case 'follow':
    case 'html':
    case 'screenshot':
      send.ref = first;
      break;
    case 'tabs':
      if (first !== undefined) send.tab = Number(first);
      break;
    default:
      send.target = first;
  }
  if (values.diff) send.diff = true;
  if (values.full) send.full = true;
  if (values.reason) send.reason = values.reason;
  if (values.timeout) send.seconds = Number(values.timeout);
  out(String(await ask('web', send)));
}

async function wait(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { wait: text, json: flag }, 1);
  const result = await ask<unknown>('wait', {
    id: Number(positionals[0]),
    wait: seconds(values.wait),
  });
  if (typeof result === 'string') return out(result);
  const value = result as Reply & ToolResult;
  if (typeof value.body === 'string') return printReply(value, false);
  printTool(value, values.json ?? false);
}

async function run(args: string[]): Promise<void> {
  const split = args.indexOf('--');
  const before = split < 0 ? [] : args.slice(0, split);
  const command = split < 0 ? args : args.slice(split + 1);
  const { values } = parse(before, { only: text, strict: flag });
  if (command.length === 0 || (split < 0 && command[0]!.startsWith('-'))) {
    throw usage('Say: remora run [--only github] -- <command>');
  }
  let ready: (env: Record<string, string>) => void;
  const env = new Promise<Record<string, string>>((resolve) => (ready = resolve));
  const relay = await start(
    'run',
    { only: values.only?.split(','), strict: values.strict },
    (event) => {
      if (event.env) ready(event.env as Record<string, string>);
      if (event.waiting) {
        say(
          `remora: waiting for a person: ${String(event.title)}\nremora: they can run: remora approve ${String(event.waiting)}`,
        );
      }
    },
  );
  const extra = await Promise.race([env, relay.result.then(() => ({}))]);
  const inherited = { ...process.env };
  delete inherited.REMORA_AGENT_TOKEN;
  const child = spawn(command[0]!, command.slice(1), {
    stdio: 'inherit',
    env: { ...inherited, ...extra, ...gitOnWindows(inherited) },
  });
  relay.result.catch(() => {});
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => void child.kill(signal));
  }
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'ENOENT'
          ? new RemoraError('ERROR', `There is no command "${oneLine(command[0]!, 80)}".`)
          : error,
      );
    });
    child.once('exit', (code, signal) =>
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)),
    );
  }).finally(() => relay.close());
}

// ---- Approving ----

interface JobView {
  id: number;
  askedAt: number;
  agent: string;
  service: string;
  kind: string;
  title: string;
  detail: string;
}

function printJob(job: JobView): void {
  const agent = job.agent === 'you' ? 'A program on this computer' : job.agent;
  const who = `${agent}${job.kind === 'handoff' ? ' needs you in' : ' wants to use'} ${job.service}`;
  out(`\n${onOut('bold', `#${job.id}  ${who}`)}  ${onOut('dim', ago(job.askedAt))}`);
  out(`  ${job.title}`);
  if (job.detail)
    out(
      job.detail
        .split('\n')
        .map((line) => onOut('dim', `  ${line}`))
        .join('\n'),
    );
}

async function approve(args: string[]): Promise<void> {
  const { values, positionals } = parse(
    args,
    { yes: flag, no: flag, while: flag, watch: flag, list: flag },
    0,
    1,
  );
  if (values.list) {
    const only = positionals[0] ? Number(positionals[0]) : undefined;
    const jobs = (await look<JobView[]>('asking', { full: only !== undefined })).filter(
      (job) => only === undefined || job.id === only,
    );
    if (jobs.length === 0) return out('Nothing is waiting.');
    return jobs.forEach(printJob);
  }
  const id = positionals[0];
  const answer = values.yes ? 'yes' : values.no ? 'no' : values.while ? 'while' : undefined;
  if (answer) {
    if (!id) throw usage(`Say which one: remora approve 3 --${answer}`);
    const job = await asPerson<JobView>('approve', { id: Number(id), answer });
    return say(`${answer === 'no' ? 'Refused' : 'Approved'}: ${job.title}`);
  }
  if (!interactive()) {
    throw new RemoraError(
      'REFUSED',
      'Only a person can approve. They run it in a terminal of their own.',
    );
  }
  const vault = await ask<VaultState>('vault');
  if (!values.watch && (await look<JobView[]>('asking')).length === 0)
    return out('Nothing is waiting.');
  const secret = vault.passphrase ? await passphrase() : undefined;

  let jobs: JobView[] = [];
  let shown = 0;
  let finished: () => void = () => {};
  const over = new Promise<void>((resolve) => (finished = resolve));
  const next = () => {
    const job = jobs.find((one) => one.id === Number(id)) ?? jobs[0];
    if (!job) {
      if (shown === 0 && values.watch)
        out(onOut('dim', 'Waiting for something to ask. Press q to stop.'));
      if (shown > 0 && !values.watch) finished();
      shown = values.watch ? -1 : shown;
      return;
    }
    if (job.id === shown) return;
    shown = job.id;
    if (values.watch) process.stdout.write('\x07');
    printJob(job);
    out(
      job.kind === 'handoff'
        ? `  ${onOut('bold', 'y')} I'm done   ${onOut('bold', 'n')} I can't   ${onOut('bold', 'q')} later`
        : `  ${onOut('bold', 'y')} yes   ${onOut('bold', 'n')} no   ${onOut('bold', 'w')} yes to all of ${job.service} for 15 minutes   ${onOut('bold', 'q')} later`,
    );
  };
  const watching = await start('approve', { passphrase: secret }, (event) => {
    if (event.asking) {
      jobs = event.asking as JobView[];
      next();
    }
    if (event.problem) say(String(event.problem));
  });
  const stop = keys((key) => {
    if (key === 'q' || key === '\x03' || key === '\x04') return finished();
    const what = { y: 'yes', n: 'no', w: 'while' }[key];
    if (!what || shown <= 0 || !jobs.some((job) => job.id === shown)) return;
    out(
      what === 'no'
        ? onOut('red', '  no')
        : onOut('green', what === 'yes' ? '  yes' : '  yes, for 15 minutes'),
    );
    watching.more({ id: shown, answer: what });
  });
  try {
    await Promise.race([over, watching.result]);
  } finally {
    stop();
    watching.close();
  }
}

// ---- Agents, settings, the rest ----

async function agents(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { only: text, days: text, json: flag }, 0, 2);
  const [action = 'list', name] = positionals;
  if (action === 'list') {
    const all =
      await asPerson<{ id: string; only?: string[]; expiresAt?: number; createdAt: number }[]>(
        'agents',
      );
    if (values.json) return json(all);
    if (all.length === 0)
      return out('No agents yet. Add one: remora agents add claude --only github');
    return out(
      table([
        ['NAME', 'MAY USE', 'UNTIL'],
        ...all.map((one) => [
          one.id,
          one.only?.join(', ') ?? 'everything',
          one.expiresAt ? new Date(one.expiresAt).toLocaleDateString('sv-SE') : 'no end',
        ]),
      ]),
    );
  }
  if (action === 'require') {
    if (name !== 'on' && name !== 'off') throw usage('Say: remora agents require on');
    await asPerson('settings', { requireAgent: name === 'on' });
    return say(
      name === 'on'
        ? 'From now on, only agents with a token get in.'
        : 'Anyone on this computer may ask again.',
    );
  }
  if (!name) throw usage(`Say: remora agents ${action} <name>`);
  if (action === 'remove') {
    await asPerson('agents.remove', { id: name });
    return say(`${name} is gone, and its token stops working now.`);
  }
  if (action !== 'add') throw usage('Say list, add, remove or require.');
  const { token } = await asPerson<{ token: string }>('agents.add', {
    id: name,
    only: values.only?.split(','),
    days: values.days ? Number(values.days) : undefined,
  });
  say(`This token is shown once. Give it to ${name} as REMORA_AGENT_TOKEN:`);
  out(token);
}

async function settings(args: string[]): Promise<void> {
  const { values } = parse(args, { 'lock-after': text, json: flag });
  const change = values['lock-after'];
  let next: Record<string, unknown> = {};
  if (change !== undefined) {
    const match = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(change);
    if (change !== 'never' && !match) throw usage('--lock-after takes 30m, 12h, 7d or never.');
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match?.[2] ?? 'm']!;
    next = { lockAfterMs: match ? Number(match[1]) * unit : 0 };
  }
  const now = await (change === undefined
    ? ask<{ lockAfterMs: number; requireAgent: boolean }>('settings')
    : asPerson<{ lockAfterMs: number; requireAgent: boolean }>('settings', next));
  if (values.json) return json(now);
  out(
    `Locks: ${now.lockAfterMs ? `after ${now.lockAfterMs / 3_600_000} hours without use` : 'never by itself'}`,
  );
  out(`Agents need a token: ${now.requireAgent ? 'yes' : 'no'}`);
}

const skillFile = fileURLToPath(new URL('../skill/SKILL.md', import.meta.url));

async function skill(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { dir: text }, 0, 1);
  if (positionals[0] === undefined) return out(readFileSync(skillFile, 'utf8').trimEnd());
  if (positionals[0] !== 'install') throw usage('Say: remora skill install');
  const places = values.dir
    ? [values.dir]
    : ['.claude', '.codex', '.cursor', '.agents']
        .map((name) => join(homedir(), name))
        .filter((path) => existsSync(path))
        .map((path) => join(path, 'skills'));
  if (places.length === 0)
    throw usage('No agent was found in your home folder. Give a folder with --dir.');
  for (const place of places) {
    const folder = join(place, 'remora');
    mkdirSync(folder, { recursive: true });
    cpSync(skillFile, join(folder, 'SKILL.md'));
    say(`Installed in ${folder}`);
  }
}

async function doctor(): Promise<void> {
  const found = await ask<Record<string, string | boolean | undefined>>('doctor');
  const rows: [string, string][] = [
    ['Remora', String(found.version)],
    ['Node', String(found.node)],
    ['System', String(found.platform)],
    ['Folder', String(found.folder)],
    ['Vault', String(found.vault)],
    ['Browser', String(found.chrome ?? 'none found: needed for websites only')],
    ['Screen', found.display ? 'yes' : 'no: you need one to sign in to websites'],
    ['Proxy', String(found.proxy ?? 'none')],
    ['Log', join(String(found.folder), 'daemon.log')],
  ];
  out(table(rows));
}

const THING = { api: 'API', mcp: 'MCP server' };

function list(): void {
  out(
    table([
      ['NAME', 'AGENTS USE', 'YOU SIGN IN WITH', 'OR', 'APP'],
      ...Object.entries(CATALOG).map(([id, one]) => {
        const usual = one.prefer ?? (one.api ? 'api' : 'mcp');
        const other = usual === 'api' ? 'mcp' : 'api';
        const page = usual === 'mcp' && !one.mcp!.auth;
        const own = usual === 'api' && one.oauth && !one.keyPage;
        return [
          id,
          `its ${THING[usual]}`,
          page ? 'its sign-in page' : own ? 'an OAuth client you make' : 'a key',
          one[other] ? `--${other}` : '',
          one.label,
        ];
      }),
    ]),
  );
  out(`
These are the names Remora knows the address of: remora login github
Anything else, by its address:
  A website      remora login example.com
  An API         remora login acme --api https://api.acme.com
  An MCP server  remora login acme --mcp https://mcp.acme.com/mcp`);
}

const COMMANDS: Record<string, (args: string[]) => Promise<void> | void> = {
  setup: async (args) => {
    const { values } = parse(args, { 'no-passphrase': flag });
    await setup(values['no-passphrase']);
  },
  unlock: async (args) => {
    parse(args, {});
    await open();
    say('Open.');
  },
  lock: async (args) => {
    parse(args, {});
    await ask('lock');
    say('Locked. Every browser that Remora had open is closed.');
  },
  passphrase: async (args) => {
    const { values } = parse(args, { remove: flag });
    const now = await passphrase('Passphrase now: ');
    let next: string | undefined;
    if (!values.remove) {
      next = await question('New passphrase: ', true);
      if (next.length < 8) throw usage('A passphrase needs at least 8 characters.');
      if ((await question('Once more:      ', true)) !== next)
        throw usage("Those weren't the same.");
    }
    await ask('passphrase', { passphrase: now, next });
    say('Changed.');
  },
  login,
  logout: async (args) => {
    const { positionals } = parse(args, {}, 1);
    await asPerson('logout', { id: positionals[0] });
    say(`${positionals[0]} is gone from this computer.`);
    say(
      'The service may still accept that login. To end it there too, sign out or revoke the key on its own site.',
    );
  },
  status,
  list,
  check: async (args) => {
    const { positionals } = parse(args, {}, 1);
    const { id, state } = await look<{ id: string; state: string }>('check', {
      id: positionals[0],
    });
    out(`${id}: ${STATE[state]}`);
    if (state === 'needs_login') process.exitCode = EXIT.NEEDS_LOGIN;
  },
  rules,
  rule,
  hosts,
  log,
  call: callApi,
  tools,
  use,
  web,
  run,
  wait,
  approve,
  done: async (args) => {
    const { positionals } = parse(args, {}, 1);
    await ask('done', { id: positionals[0] });
    say('Thanks. The agent has it again.');
  },
  agents,
  settings,
  skill,
  mcp: async (args) => {
    const { positionals } = parse(args, {}, 0, 50);
    const { serve } = await import('./gateway.ts');
    await serve(positionals);
  },
  doctor,
  stop: async (args) => {
    parse(args, {});
    say((await stopDaemon()) ? 'Stopped.' : "It wasn't running.");
  },
  daemon: async () => {
    process.umask(0o077);
    const { Daemon } = await import('./daemon.ts');
    const { keepLocalDirect } = await import('./outside.ts');
    keepLocalDirect();
    const daemon = new Daemon();
    if (!(await daemon.listen())) process.exit(0);
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      process.on(signal, () => void daemon.stop());
    }
    // One broken connection must not lose everyone else's.
    process.on('uncaughtException', (error) => console.error(new Date().toISOString(), error));
    process.on('unhandledRejection', (error) => console.error(new Date().toISOString(), error));
  },
  version: () => out(VERSION),
};

async function main(): Promise<void> {
  const [name = 'help', ...args] = process.argv.slice(2);
  if (name === '--version' || name === '-v') return out(VERSION);
  if (['help', '--help', '-h'].includes(name)) return out(help(args[0]));
  const command = COMMANDS[name];
  if (!command) throw usage(`There is no "${oneLine(name, 40)}". See: remora help`);
  const end = args.indexOf('--');
  const own = end < 0 ? args : args.slice(0, end);
  if (own.some((arg) => arg === '--help' || arg === '-h')) return out(help(name));
  const at = own.indexOf('--passphrase-stdin');
  if (at >= 0) {
    args.splice(at, 1);
    given = await firstLine();
  }
  await command(args);
}

process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  // The reader has had enough, as with "| head".
  if (error.code === 'EPIPE') process.exit(0);
});

main().then(
  () => {
    // Standard input may still be open, and would keep us here.
    if (!process.argv.includes('daemon')) process.stdin.destroy();
  },
  (error: unknown) => {
    const known = error instanceof RemoraError;
    const problem = known ? error.problem : 'ERROR';
    say(`${onErr('red', problem)} ${plain((error as Error).message)}`);
    if (!known && process.env.REMORA_DEBUG) console.error(error);
    if (problem === 'USAGE') {
      const name = process.argv[2] ?? '';
      if (HELP[name]) say(`See: remora help ${name}`);
    }
    process.exit(EXIT[problem]);
  },
);
