import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { platform } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import type { OAuthEntry } from './catalog.ts';
import { findChrome, hasDisplay } from './chrome.ts';
import { Desk, type Answer, type JobView } from './desk.ts';
import { apiUrl, authFor, cleanHeaders, sendApi, type ApiReply, type Credential } from './http.ts';
import { openSocket, proofFor, receive, send, type ToDaemon } from './ipc.ts';
import { isOpen, McpServers, signInToMcp } from './mcp.ts';
import { notify } from './notify.ts';
import { refresh, signInWithBrowser, signInWithCode, type Client } from './oauth.ts';
import { dataDir, keyPath, privateDir, proofPath, socketPath, vaultPath } from './paths.ts';
import { describeProxy } from './outside.ts';
import { decide, describeRequest } from './policy.ts';
import { relayEnv, startRelay, type Relay } from './relay.ts';
import { oneLine, plain } from './text.ts';
import { DEFAULT_PERMISSIONS, RemoraError } from './types.ts';
import type { Agent, Decision, Permissions, Service, Settings } from './types.ts';
import { Vault } from './vault.ts';
import { VERSION } from './version.ts';
import { Browsers, GAVE_UP, SAVE_MS } from './web.ts';

type Args = Record<string, unknown>;

interface Context {
  /** Who this is, for the rules and the record. */
  agent: string;
  known?: Agent;
  /** Has shown the passphrase on this connection. */
  trusted: boolean;
  event: (event: Record<string, unknown>) => void;
  onMore: (listener: (more: Args) => void) => void;
  gone: AbortSignal;
}

const ID = /^[a-z0-9](?:[a-z0-9-]|\.(?=[a-z0-9])){0,60}$/;
const DECISIONS = new Set(['allow', 'ask', 'never']);

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value === '') throw new RemoraError('USAGE', `Missing: ${what}`);
  return value;
};
const maybe = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one) => typeof one === 'string') : [];

function checkId(id: string): string {
  if (!ID.test(id)) {
    throw new RemoraError(
      'USAGE',
      `"${oneLine(id, 40)}" can't be a name. Use a-z, 0-9, "-" and ".".`,
    );
  }
  return id;
}

const isLocal = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/** Credentials only ever travel encrypted, except to this computer itself. */
function checkUrl(value: string): void {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && isLocal(url)))) {
    throw new RemoraError('USAGE', `This has to be an https address: ${oneLine(value, 100)}`);
  }
}

export class Daemon {
  readonly #vault: Vault;
  readonly #desk = new Desk();
  readonly #browsers = new Browsers();
  readonly #mcp: McpServers;
  readonly #relays = new Set<Relay>();
  readonly #refreshing = new Map<string, Promise<void>>();
  readonly #sockets = new Set<Socket>();
  readonly #proof = randomBytes(32).toString('hex');
  #server: Server | undefined;
  #watchers = 0;
  #busy = 0;
  #lastUse = Date.now();
  #guess: Promise<unknown> = Promise.resolve();
  #stopping: Promise<void> | undefined;

  constructor() {
    privateDir(dataDir());
    this.#vault = new Vault(vaultPath(), keyPath());
    this.#mcp = new McpServers((service) => this.#keepSecret(service));
    rmSync(join(dataDir(), 'run'), { recursive: true, force: true });
    let seen = 0;
    this.#desk.on('changed', () => {
      const asking = this.#desk.asking();
      const newest = asking.at(-1);
      if (newest && newest.id > seen) {
        seen = newest.id;
        if (this.#watchers === 0) notify(newest.service);
      }
    });
  }

  // ---- Starting, stopping, listening ----

  /** Returns false when another daemon is already there. */
  async listen(): Promise<boolean> {
    const path = socketPath();
    const server = createServer((socket) => this.#welcome(socket));
    const tryOnce = () =>
      new Promise<NodeJS.ErrnoException | undefined>((done) => {
        server.once('error', done);
        server.listen(path, () => {
          server.off('error', done);
          writeFileSync(proofPath(), this.#proof, { mode: 0o600 });
          done(undefined);
        });
      });
    let problem = await tryOnce();
    if (problem?.code === 'EADDRINUSE') {
      const other = await openSocket(path).catch(() => undefined);
      if (other) {
        other.destroy();
        return false;
      }
      if (platform() !== 'win32') rmSync(path, { force: true });
      problem = await tryOnce();
    }
    if (problem) throw problem;
    this.#server = server;
    const inode = platform() === 'win32' ? undefined : statSync(path).ino;
    setInterval(() => this.#tick(path, inode), 20_000).unref();
    return true;
  }

  #tick(path: string, inode: number | undefined): void {
    // Two that started together: the one whose door was replaced goes.
    if (inode !== undefined) {
      const now = statSync(path, { throwIfNoEntry: false })?.ino;
      if (now !== inode) return void this.stop(false);
    }
    if (this.#busy > 0 || this.#relays.size > 0) this.#lastUse = Date.now();
    const quiet = Date.now() - this.#lastUse;
    if (this.#vault.unlocked) {
      const { lockAfterMs } = this.#vault.settings();
      if (lockAfterMs > 0 && quiet > lockAfterMs) void this.#lock();
    } else if (quiet > 30 * 60_000) {
      void this.stop();
    }
  }

  async #lock(): Promise<void> {
    this.#desk.clear();
    for (const relay of this.#relays) relay.close();
    this.#relays.clear();
    await Promise.all([this.#browsers.closeAll(), this.#mcp.closeAll()]);
    this.#vault.lock();
  }

  /** Done once the browsers and the vault are closed, so that another daemon can take over. */
  stop(hasSocket = true): Promise<void> {
    return (this.#stopping ??= this.#end(hasSocket));
  }

  async #end(hasSocket: boolean): Promise<void> {
    // Closing removes the socket, whoever's it is by now. So only the one that still has it closes.
    if (hasSocket) this.#server?.close();
    await this.#lock().catch(() => {});
    for (const socket of this.#sockets) socket.destroySoon();
    this.#vault.close();
    rmSync(join(dataDir(), 'run'), { recursive: true, force: true });
    setTimeout(() => process.exit(0), 100);
  }

  #welcome(socket: Socket): void {
    this.#sockets.add(socket);
    const gone = new AbortController();
    const listeners: ((more: Args) => void)[] = [];
    let started = false;
    socket.on('error', () => {});
    socket.once('close', () => {
      this.#sockets.delete(socket);
      gone.abort();
    });
    send(socket, { hello: VERSION });
    receive(socket, (raw) => {
      const message = raw as ToDaemon;
      if ('prove' in message) {
        return send(socket, { proof: proofFor(this.#proof, String(message.prove)) });
      }
      if ('more' in message) return listeners.forEach((listener) => listener(message.more));
      if (started) return;
      started = true;
      this.#busy += 1;
      this.#lastUse = Date.now();
      const context: Omit<Context, 'agent'> = {
        trusted: false,
        event: (event) => send(socket, { event }),
        onMore: (listener) => void listeners.push(listener),
        gone: gone.signal,
      };
      this.#run(message, context)
        .then(
          (result) => send(socket, { result: result ?? null }),
          (error: unknown) => {
            const known = error instanceof RemoraError;
            // Details of a mistake of ours go to the log on this computer, not to an agent.
            if (!known) console.error(new Date().toISOString(), message.cmd, error);
            send(socket, {
              error: {
                problem: known ? error.problem : 'ERROR',
                message: known
                  ? error.message
                  : `Something went wrong in Remora. See: remora doctor`,
              },
            });
          },
        )
        .finally(() => {
          this.#busy -= 1;
          this.#lastUse = Date.now();
          socket.end();
        });
    });
  }

  async #run(
    message: Extract<ToDaemon, { cmd: string }>,
    base: Omit<Context, 'agent'>,
  ): Promise<unknown> {
    const { cmd, args } = message;
    const handler = this.#commands[cmd];
    if (!handler) throw new RemoraError('USAGE', `Unknown command: ${oneLine(cmd, 40)}`);
    // Without a passphrase there's nobody to wait for.
    if (this.#vault.exists && !this.#vault.hasPassphrase && !this.#vault.unlocked) {
      await this.#vault.unlock();
    }
    const label = maybe(message.label)
      ?.toLowerCase()
      .replace(/[^a-z0-9-]/g, '')
      .slice(0, 32);
    const context: Context = { ...base, agent: label || 'you' };
    if (message.token) {
      if (!this.#vault.unlocked) this.#vault.services(); // Says that it's locked.
      const known = this.#vault.findAgent(message.token);
      if (!known || (known.expiresAt && known.expiresAt < Date.now())) {
        throw new RemoraError('REFUSED', 'This agent token is not valid, or has run out.');
      }
      context.known = known;
      context.agent = known.id;
    } else if (
      maybe(args?.passphrase) &&
      this.#vault.unlocked &&
      this.#vault.settings().requireAgent
    ) {
      // Without a token, only the person may look around.
      await this.#asPerson(args, context);
    }
    return handler(args ?? {}, context);
  }

  // ---- Who may do what ----

  async #prove(passphrase: unknown): Promise<void> {
    // One guess at a time, and a wrong one costs a second.
    const turn = this.#guess.then(async () => {
      const right = await this.#vault.knows(maybe(passphrase));
      if (!right) await new Promise((done) => setTimeout(done, 1000));
      return right;
    });
    this.#guess = turn.catch(() => {});
    if (!(await turn)) throw new RemoraError('REFUSED', 'That is not the passphrase.');
  }

  /** Anything that loosens a rule comes from the person, who knows the passphrase. */
  async #asPerson(args: Args, context: Context): Promise<void> {
    if (context.known) throw new RemoraError('REFUSED', 'Only a person can do this, not an agent.');
    if (context.trusted) return;
    if (this.#vault.hasPassphrase) {
      if (!maybe(args.passphrase)) {
        throw new RemoraError('REFUSED', 'Only a person can do this. Run it in a terminal.');
      }
      await this.#prove(args.passphrase);
      if (!this.#vault.unlocked) await this.#vault.unlock(maybe(args.passphrase));
    }
    context.trusted = true;
  }

  #service(id: unknown, context: Context, kind?: Service['kind']): Service {
    const name = checkId(text(id, 'the name of a connection'));
    this.#checkAgent(context);
    if (context.known?.only && !context.known.only.includes(name)) {
      throw new RemoraError('REFUSED', `${context.agent} may not use ${name}.`);
    }
    const service = this.#vault.service(name);
    if (!service) {
      throw new RemoraError(
        'NEEDS_LOGIN',
        `There is no ${name}. A person can run: remora login ${name}`,
      );
    }
    if (kind && service.kind !== kind) {
      const how = {
        api: `remora call ${name} /path`,
        mcp: `remora tools ${name}`,
        web: `remora web open ${name}`,
      }[service.kind];
      throw new RemoraError('USAGE', `${name} is used in another way. Try: ${how}`);
    }
    return service;
  }

  #checkAgent(context: Context): void {
    if (!context.known && !context.trusted && this.#vault.settings().requireAgent) {
      throw new RemoraError(
        'REFUSED',
        'Agents need a token here, in REMORA_AGENT_TOKEN. A person can make one: remora agents add <name>',
      );
    }
  }

  // ---- Credentials ----

  /** Saves what changed in a secret, on top of the rules as they are now. */
  #keepSecret(service: Service): void {
    if (!this.#vault.unlocked) return;
    const now = this.#vault.service(service.id);
    if (!now || now.createdAt !== service.createdAt) return;
    now.secret = service.secret;
    this.#vault.saveService(now);
  }

  #mark(id: string, state: Service['state']): void {
    const service = this.#vault.service(id);
    if (!service) return;
    if (service.state === state && Date.now() - (service.checkedAt ?? 0) < 60_000) return;
    service.state = state;
    service.checkedAt = Date.now();
    this.#vault.saveService(service);
  }

  async #credential(service: Service, renew = false): Promise<Credential> {
    const { secret } = service;
    if (!secret.oauth) {
      if (!secret.token) throw this.#needsLogin(service.id);
      return secret.user ? { token: secret.token, user: secret.user } : { token: secret.token };
    }
    const { expiresAt } = secret.oauth;
    if (renew || (expiresAt && expiresAt < Date.now() + 60_000)) {
      // A refresh token often works once, so everyone waits for the same renewal.
      let work = this.#refreshing.get(service.id);
      if (!work) {
        work = this.#renew(service).finally(() => this.#refreshing.delete(service.id));
        this.#refreshing.set(service.id, work);
      }
      await work;
      return { token: this.#vault.service(service.id)!.secret.oauth!.access };
    }
    return { token: secret.oauth.access };
  }

  async #renew(service: Service): Promise<void> {
    const next = await refresh(service.secret.oauth!);
    if (!next) {
      this.#mark(service.id, 'needs_login');
      throw this.#needsLogin(service.id);
    }
    service.secret.oauth = next;
    this.#keepSecret(service);
  }

  #needsLogin = (id: string) =>
    new RemoraError(
      'NEEDS_LOGIN',
      `The login for ${id} has expired. A person has to run: remora login ${id}`,
    );

  // ---- What it can do ----

  readonly #commands: Record<string, (args: Args, context: Context) => Promise<unknown>> = {
    ping: async () => ({ version: VERSION, pid: process.pid }),

    // Whoever asked hears nothing until it's done, and then the connection closes.
    stop: () => this.stop(),

    vault: async () => ({
      exists: this.#vault.exists,
      unlocked: this.#vault.unlocked,
      passphrase: this.#vault.exists && this.#vault.hasPassphrase,
    }),

    setup: async ({ passphrase }) => {
      await this.#vault.create(maybe(passphrase));
    },

    unlock: async (args) => {
      await this.#prove(args.passphrase);
      await this.#vault.unlock(maybe(args.passphrase));
    },

    lock: async () => {
      if (!this.#vault.hasPassphrase) {
        throw new RemoraError('ERROR', 'This vault has no passphrase, so locking it does nothing.');
      }
      await this.#lock();
    },

    passphrase: async (args, context) => {
      await this.#asPerson(args, context);
      await this.#vault.changePassphrase(maybe(args.next));
    },

    status: async (_args, context) => {
      if (!this.#vault.exists) return { exists: false, services: [] };
      if (!this.#vault.unlocked) {
        return {
          exists: true,
          locked: true,
          services: this.#vault.serviceIds().map((id) => ({ id, state: 'locked' })),
        };
      }
      this.#checkAgent(context);
      const only = context.known?.only;
      const asking = this.#desk
        .asking()
        .filter((job) => !context.known || job.agent === context.agent);
      return {
        exists: true,
        locked: false,
        agent: context.agent,
        waiting: asking.length,
        services: this.#vault
          .services()
          .filter((service) => !only || only.includes(service.id))
          .map((service) => this.#view(service)),
      };
    },

    show: async ({ id }, context) => this.#view(this.#service(id, context)),

    /** What's needed to sign in to it again. Holds no secret. */
    config: async ({ id }, context) => {
      const service = this.#service(id, context);
      const { kind, label, api, mcp, web, secret } = service;
      const oauth = secret.oauth && { clientId: secret.oauth.clientId, scope: secret.oauth.scope };
      return { id: service.id, kind, label, api, mcp, web, user: secret.user, oauth };
    },

    login: (args, context) => this.#login(args, context),

    logout: async (args, context) => {
      await this.#asPerson(args, context);
      const id = checkId(text(args.id, 'the name of a connection'));
      if (!this.#vault.serviceIds().includes(id))
        throw new RemoraError('ERROR', `There is no ${id}.`);
      await this.#browsers.run(id, () => this.#browsers.forget(id));
      await this.#mcp.close(id);
      this.#vault.removeService(id);
      this.#vault.record({ agent: 'you', service: id, action: 'logout', result: 'ok' });
    },

    rules: async (args, context) => {
      await this.#asPerson(args, context);
      const service = this.#vault.service(checkId(text(args.id, 'the name of a connection')));
      if (!service) throw new RemoraError('ERROR', `There is no ${String(args.id)}.`);
      const { permissions } = service;
      for (const what of ['read', 'write'] as const) {
        const value = maybe(args[what]);
        if (!value) continue;
        if (!DECISIONS.has(value)) throw new RemoraError('USAGE', 'Say allow, ask or never.');
        permissions[what] = value as Decision;
      }
      const pattern = maybe(args.pattern);
      if (pattern) {
        permissions.rules = permissions.rules.filter((rule) => rule.pattern !== pattern);
        const effect = maybe(args.effect);
        if (effect) {
          if (!DECISIONS.has(effect)) throw new RemoraError('USAGE', 'Say allow, ask or never.');
          permissions.rules.push({ effect: effect as Decision, pattern });
        }
      }
      const { web } = service;
      if (web) {
        if (typeof args.headless === 'boolean') web.headless = args.headless;
        for (const host of list(args.addHosts))
          web.hosts = [...new Set([...web.hosts, checkHost(host)])];
        for (const host of list(args.addLoads))
          web.loads = [...new Set([...web.loads, checkHost(host)])];
        for (const host of list(args.removeHosts)) {
          web.hosts = web.hosts.filter((one) => one !== host);
          web.loads = web.loads.filter((one) => one !== host);
        }
        if (web.hosts.length === 0)
          throw new RemoraError('USAGE', 'A site needs at least one host.');
        if (typeof args.headless === 'boolean') await this.#browsers.close(service.id);
      }
      this.#vault.saveService(service);
      this.#vault.record({ agent: 'you', service: service.id, action: 'rules', result: 'changed' });
      return this.#view(service);
    },

    check: async ({ id }, context) => {
      const service = this.#service(id, context);
      const state = await this.#check(service);
      this.#mark(service.id, state);
      return { id: service.id, state };
    },

    call: (args, context) => this.#call(args, context),

    tools: async ({ id }, context) => {
      const service = this.#service(id, context, 'mcp');
      const tools = await this.#mcpWork(service, () => this.#mcp.tools(service));
      return tools.map((tool) => {
        const reads = tool.annotations?.readOnlyHint === true;
        return {
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          decision: decide(service.permissions, [tool.name], reads),
        };
      });
    },

    use: async (args, context) => {
      const service = this.#service(args.id, context, 'mcp');
      const name = text(args.tool, 'the name of a tool');
      const input = (args.input ?? {}) as Record<string, unknown>;
      const tool = (await this.#mcpWork(service, () => this.#mcp.tools(service))).find(
        (one) => one.name === name,
      );
      if (!tool) {
        throw new RemoraError(
          'USAGE',
          `${service.id} has no tool "${oneLine(name, 60)}". See: remora tools ${service.id}`,
        );
      }
      const reads = tool.annotations?.readOnlyHint === true;
      return this.#gated(
        context,
        service,
        decide(service.permissions, [name], reads),
        name,
        JSON.stringify(input, null, 2),
        Number(args.wait),
        name,
        async () => {
          const result = await this.#mcpWork(service, () => this.#mcp.call(service, name, input));
          return { result, outcome: result.isError ? 'tool error' : 'ok' };
        },
      );
    },

    web: (args, context) => this.#web(args, context),

    wait: async ({ id, wait }, context) => {
      const job = this.#desk.find(Number(id), context.agent);
      return this.#desk.wait(job, waitMs(Number(wait)));
    },

    approve: async (args, context) => {
      await this.#asPerson(args, context);
      const answer = (more: Args) => {
        const what = String(more.answer) as Answer;
        if (!['yes', 'no', 'while'].includes(what)) return;
        try {
          const job = this.#desk.answer(Number(more.id), what);
          this.#vault.record({
            agent: job.agent,
            service: job.service,
            action: job.action,
            result:
              what === 'no'
                ? 'you said no'
                : what === 'while'
                  ? 'you said yes, 15 minutes'
                  : 'you said yes',
          });
          context.event({ answered: job.id });
        } catch (error) {
          context.event({ problem: (error as Error).message });
        }
      };
      if (args.id !== undefined) {
        const job = this.#desk.asking().find((one) => one.id === Number(args.id));
        if (!job)
          throw new RemoraError('ERROR', `Nothing with the number ${Number(args.id)} is waiting.`);
        answer(args);
        return job;
      }
      const show = () => context.event({ asking: this.#desk.asking().map((job) => cleanJob(job)) });
      this.#watchers += 1;
      this.#desk.on('changed', show);
      context.onMore(answer);
      show();
      await new Promise<void>((done) => {
        if (context.gone.aborted) done();
        else context.gone.addEventListener('abort', () => done(), { once: true });
      });
      this.#desk.off('changed', show);
      this.#watchers -= 1;
      return null;
    },

    asking: async (args, context) => {
      if (this.#vault.unlocked) this.#checkAgent(context);
      const all = this.#desk
        .asking()
        .filter((job) => !context.known || job.agent === context.agent);
      return args.full === true
        ? all.map((job) => cleanJob(job, Infinity))
        : all.map((job) => cleanJob(job));
    },

    /** Ends a handover. It only gives the browser back, so it needs no passphrase. */
    done: async ({ id }) => {
      const job = this.#desk.asking().find((one) => one.kind === 'handoff' && one.service === id);
      if (!job)
        throw new RemoraError(
          'ERROR',
          `Nobody is waiting for you with ${oneLine(String(id), 60)}.`,
        );
      this.#desk.answer(job.id, 'yes');
    },

    run: (args, context) => this.#relay(args, context),

    agents: async (args, context) => {
      await this.#asPerson(args, context);
      return this.#vault
        .agents()
        .map(({ id, only, expiresAt, createdAt }) => ({ id, only, expiresAt, createdAt }));
    },

    'agents.add': async (args, context) => {
      await this.#asPerson(args, context);
      const id = checkId(text(args.id, 'a name for the agent'));
      if (id === 'you') throw new RemoraError('USAGE', 'That name is taken by you.');
      const only = args.only === undefined ? undefined : list(args.only);
      const days = Number(args.days);
      const expiresAt = days > 0 ? Date.now() + days * 86_400_000 : undefined;
      return { token: this.#vault.addAgent(id, only, expiresAt) };
    },

    'agents.remove': async (args, context) => {
      await this.#asPerson(args, context);
      const id = checkId(text(args.id, 'the name of an agent'));
      if (!this.#vault.removeAgent(id)) throw new RemoraError('ERROR', `There is no agent ${id}.`);
    },

    settings: async (args, context) => {
      const now = this.#vault.settings();
      if (args.requireAgent === undefined && args.lockAfterMs === undefined) return now;
      await this.#asPerson(args, context);
      const next: Settings = { ...now };
      if (typeof args.requireAgent === 'boolean') next.requireAgent = args.requireAgent;
      if (typeof args.lockAfterMs === 'number' && args.lockAfterMs >= 0)
        next.lockAfterMs = args.lockAfterMs;
      this.#vault.saveSettings(next);
      return next;
    },

    log: async ({ limit, service }, context) => {
      if (context.known) throw new RemoraError('REFUSED', 'The record is for people.');
      this.#checkAgent(context);
      return this.#vault.events(Math.min(Math.max(Number(limit) || 50, 1), 5000), maybe(service));
    },

    doctor: async () => ({
      version: VERSION,
      node: process.version,
      platform: `${platform()} ${process.arch}`,
      folder: dataDir(),
      proxy: describeProxy(),
      chrome: findChrome(),
      display: hasDisplay(),
      vault: this.#vault.exists
        ? `${this.#vault.hasPassphrase ? 'passphrase' : 'key file'}, ${this.#vault.unlocked ? 'open' : 'locked'}`
        : 'none yet',
    }),
  };

  #view(service: Service) {
    const { id, kind, label, state, permissions, checkedAt, createdAt, api, mcp, web } = service;
    const where = api
      ? api.hosts.map((one) => one.host).join(', ')
      : (mcp?.url ?? (mcp ? `local: ${mcp.command}` : web!.start));
    return {
      id,
      kind,
      label,
      state,
      permissions,
      checkedAt,
      createdAt,
      where,
      ...(api ? { base: api.base } : {}),
      ...(web
        ? {
            hosts: web.hosts,
            loads: web.loads,
            headless: web.headless,
            refused: this.#browsers.refused(id),
          }
        : {}),
    };
  }

  async #gated<T>(
    context: Context,
    service: Service,
    decision: Decision,
    title: string,
    detail: string,
    wait: number,
    action: string,
    run: () => Promise<{ result: T; outcome: string }>,
  ): Promise<T> {
    const record = (result: string) =>
      this.#vault.record({ agent: context.agent, service: service.id, action, result });
    try {
      return await this.#desk.gate(
        decision,
        {
          agent: context.agent,
          service: service.id,
          kind: 'approval',
          ...asked(title, detail),
          action,
        },
        waitMs(wait),
        async () => {
          try {
            const { result, outcome } = await run();
            record(outcome);
            return result;
          } catch (error) {
            record(error instanceof RemoraError ? error.problem.toLowerCase() : 'error');
            throw error;
          }
        },
      );
    } catch (error) {
      if (decision === 'never') record('refused');
      throw error;
    }
  }

  // ---- Signing in ----

  async #login(args: Args, context: Context): Promise<unknown> {
    if (context.known) throw new RemoraError('REFUSED', 'Only a person can add a connection.');
    this.#checkAgent(context);
    const wanted = args.service as Service;
    const id = checkId(text(wanted?.id, 'the name of a connection'));
    const { kind } = wanted;
    const config = wanted[kind];
    if (!['api', 'mcp', 'web'].includes(kind) || !config)
      throw new RemoraError('USAGE', 'Unknown kind.');
    if (wanted.api) {
      checkUrl(wanted.api.base);
      if (!wanted.api.hosts.some((one) => one.host === new URL(wanted.api!.base).host)) {
        throw new RemoraError('USAGE', 'The address has to be one of the hosts.');
      }
    }
    if (wanted.mcp?.url) checkUrl(wanted.mcp.url);
    if (wanted.web) {
      checkUrl(wanted.web.start);
      wanted.web.hosts.forEach(checkHost);
    }

    const old = this.#vault.service(id);
    if (old) {
      const address = (s: Service) =>
        JSON.stringify([s.kind, s.api, s.mcp, s.web && [new URL(s.web.start).origin]]);
      if (address(old) !== address(wanted)) {
        throw new RemoraError(
          'ERROR',
          `${id} already exists and goes somewhere else. Pick another name with --as, or run: remora logout ${id}`,
        );
      }
    }
    // Where an agent may go is a rule as well.
    const wider = old?.web && wanted.web!.hosts.some((host) => !old.web!.hosts.includes(host));
    if (args.permissions || wider) await this.#asPerson(args, context);
    const permissions: Permissions =
      old?.permissions ??
      ({ ...DEFAULT_PERMISSIONS, rules: [], ...(args.permissions as object) } as Permissions);
    if (![permissions.read, permissions.write].every((one) => DECISIONS.has(one))) {
      throw new RemoraError('USAGE', 'Say allow, ask or never.');
    }
    const service: Service = {
      id,
      kind,
      label: oneLine(wanted.label || id, 60),
      permissions,
      secret: {},
      // Also tells an old login's late renewal apart from this one.
      createdAt: Date.now(),
      state: 'ok',
      [kind]: config,
    };
    const show = (url: string, code?: string) =>
      context.event({ open: url, ...(code ? { code } : {}) });
    const token = maybe(args.token);
    const user = maybe(args.user);

    if (kind === 'web') {
      const web = service.web!;
      if (old?.web) {
        web.hosts = [...new Set([...old.web.hosts, ...web.hosts])];
        web.loads = old.web.loads;
        web.headless = old.web.headless;
      }
      const finish = new AbortController();
      context.onMore((more) => {
        if (!more.finish || finish.signal.aborted) return;
        if (SAVE_MS > 0) context.event({ saving: true });
        finish.abort();
      });
      context.gone.addEventListener('abort', () => finish.abort(GAVE_UP), { once: true });
      const loads = await this.#browsers.run(id, async () => {
        context.event({ window: true });
        return this.#browsers.signIn(service, finish.signal);
      });
      if (context.gone.aborted) throw new RemoraError('NEEDS_LOGIN', 'The sign-in was called off.');
      web.loads = [...new Set([...web.loads, ...loads])].slice(0, 500);
      context.event({ checking: true });
    } else if (args.method === 'oauth' || args.method === 'device') {
      const entry = args.oauth as OAuthEntry;
      [entry.authorize, entry.device, entry.token].forEach((url) => url && checkUrl(url));
      const client: Client = { id: text(args.clientId, 'a client id') };
      const secret = maybe(args.clientSecret);
      if (secret) client.secret = secret;
      service.secret.oauth =
        args.method === 'device'
          ? await signInWithCode(entry, client, maybe(args.scope), show, context.gone)
          : await signInWithBrowser(entry, client, maybe(args.scope), show);
    } else if (kind === 'mcp' && args.method === 'browser') {
      // A few servers are open to all, and have no sign-in page to show.
      if (!(await isOpen(service))) await signInToMcp(service, maybe(args.scope), show);
    } else if (token) {
      service.secret.token = token;
      if (user) service.secret.user = user;
    } else if (args.method !== 'none') {
      throw new RemoraError('USAGE', 'Missing: a key');
    }

    service.state = args.check === false ? 'unsure' : await this.#check(service);
    if (service.state === 'needs_login' && kind === 'api') {
      throw new RemoraError(
        'NEEDS_LOGIN',
        `${service.label} didn't accept this key, so it wasn't saved. If you know that it works, add --no-check.`,
      );
    }
    if (service.state === 'needs_login' && kind === 'mcp') {
      throw new RemoraError(
        'NEEDS_LOGIN',
        `${service.label} didn't accept this login, so it wasn't saved.`,
      );
    }
    service.checkedAt = Date.now();
    await this.#mcp.close(id);
    this.#vault.saveService(service);
    this.#vault.record({
      agent: context.agent,
      service: id,
      action: 'login',
      result: service.state,
    });
    return this.#view(service);
  }

  /** Tries a connection out without changing anything. */
  async #check(service: Service): Promise<Service['state']> {
    if (service.kind === 'mcp') {
      try {
        await this.#mcp.tools(service);
        return 'ok';
      } catch (error) {
        if (error instanceof RemoraError && error.problem === 'NEEDS_LOGIN') return 'needs_login';
        throw error;
      }
    }
    if (service.kind === 'web') {
      try {
        const { health } = await this.#browsers.run(service.id, () =>
          this.#browsers.open(service, service.web!.check),
        );
        return health === 'ok' ? 'ok' : 'unsure';
      } catch (error) {
        if (error instanceof RemoraError && error.problem === 'NEEDS_LOGIN') return 'needs_login';
        if (error instanceof RemoraError && ['BLOCKED', 'REFUSED'].includes(error.problem))
          return 'unsure';
        throw error;
      }
    }
    const api = service.api!;
    if (!api.check) return 'unsure';
    const url = apiUrl(service, api.check);
    let credential: Credential;
    try {
      credential = this.#vault.service(service.id)
        ? await this.#credential(service)
        : {
            token: service.secret.oauth?.access ?? service.secret.token ?? '',
            ...(service.secret.user ? { user: service.secret.user } : {}),
          };
    } catch (error) {
      if (error instanceof RemoraError && error.problem === 'NEEDS_LOGIN') return 'needs_login';
      throw error;
    }
    const headers = cleanHeaders([], api, api.auth);
    const { status, body } = await sendApi(api, credential, 'GET', url, headers, undefined);
    if (status >= 200 && status < 300) {
      // Slack says no with a 200.
      return /^\s*\{\s*"ok"\s*:\s*false/.test(body.toString('utf8', 0, 200)) ? 'needs_login' : 'ok';
    }
    return [400, 401, 422].includes(status) ? 'needs_login' : 'unsure';
  }

  // ---- APIs ----

  async #call(args: Args, context: Context): Promise<unknown> {
    const service = this.#service(args.id, context, 'api');
    const api = service.api!;
    const method = (maybe(args.method) ?? 'GET').toUpperCase();
    if (!/^[A-Z]{3,10}$/.test(method) || ['CONNECT', 'TRACE'].includes(method)) {
      throw new RemoraError('USAGE', `Unknown method: ${oneLine(method, 20)}`);
    }
    const pairs = (value: unknown) => (Array.isArray(value) ? (value as [string, string][]) : []);
    const url = apiUrl(service, text(args.target, 'a path'), pairs(args.query));
    const body = maybe(args.body) ? Buffer.from(args.body as string, 'base64') : undefined;
    if (body && ['GET', 'HEAD'].includes(method)) {
      throw new RemoraError(
        'USAGE',
        `A ${method} has no contents. Add -X POST, or another method.`,
      );
    }
    let headers: Headers;
    try {
      headers = cleanHeaders(pairs(args.headers), api, authFor(api, url.host));
    } catch {
      throw new RemoraError('USAGE', 'One of the headers is not valid.');
    }
    const { subjects, reads, strict } = describeRequest(api, method, url, body);
    return this.#gated(
      context,
      service,
      decide(service.permissions, subjects, reads, strict),
      `${method} ${url.host}${url.pathname}${url.search}`,
      body ? body.toString('utf8') : '',
      Number(args.wait),
      `${method} ${url.pathname}`,
      async () => {
        let reply = await sendApi(api, await this.#credential(service), method, url, headers, body);
        if (reply.status === 401 && service.secret.oauth?.refresh) {
          const renewed = await this.#credential(this.#vault.service(service.id)!, true);
          reply = await sendApi(api, renewed, method, url, headers, body);
        }
        if (reply.status === 401) this.#mark(service.id, 'needs_login');
        else if (reply.status < 400) this.#mark(service.id, 'ok');
        return { result: forWire(reply), outcome: String(reply.status) };
      },
    );
  }

  async #mcpWork<T>(service: Service, work: () => Promise<T>): Promise<T> {
    try {
      const result = await work();
      this.#mark(service.id, 'ok');
      return result;
    } catch (error) {
      if (error instanceof RemoraError && error.problem === 'NEEDS_LOGIN') {
        this.#mark(service.id, 'needs_login');
      }
      throw error;
    }
  }

  // ---- Websites ----

  async #web(args: Args, context: Context): Promise<unknown> {
    const service = this.#service(args.id, context, 'web');
    const action = text(args.action, 'what to do');
    const ref = maybe(args.ref) ?? '';
    const browsers = this.#browsers;
    const reading: Record<string, () => Promise<unknown>> = {
      open: async () => {
        const { text: answer, health } = await browsers.open(service, maybe(args.target));
        this.#mark(service.id, health === 'ok' ? 'ok' : 'unsure');
        return health === 'unsure'
          ? `${answer}\nNote: this page offers a sign-in link, so the login may have expired.`
          : answer;
      },
      follow: async () => (await browsers.follow(service, text(args.ref, 'a reference'))).text,
      read: () => browsers.read(service),
      snapshot: () => browsers.snapshot(service, args.diff === true),
      screenshot: () => browsers.screenshot(service, maybe(args.ref), args.full === true),
      html: () => browsers.html(service, text(args.ref, 'a reference')),
      scroll: () => browsers.scroll(service, maybe(args.target) ?? 'down'),
      'wait-for': () =>
        browsers.waitFor(
          service,
          text(args.target, 'some text'),
          Math.min(Number(args.seconds) || 10, 60),
        ),
      back: () => browsers.back(service),
      tabs: () => browsers.tabs(service, args.tab === undefined ? undefined : Number(args.tab)),
      close: async () => {
        await browsers.close(service.id);
        return 'OK closed';
      },
    };

    if (action === 'handoff') return this.#handoff(service, args, context);
    const acting = ['click', 'fill', 'select', 'press'].includes(action);
    if (!acting && !reading[action]) {
      throw new RemoraError('USAGE', `Unknown action: ${oneLine(action, 40)}`);
    }
    const value = typeof args.value === 'string' ? args.value : '';
    if (acting && action !== 'press') text(args.ref, 'a reference, such as e12');
    const busy = this.#desk
      .asking()
      .find((job) => job.kind === 'handoff' && job.service === service.id);
    if (busy) {
      throw new RemoraError(
        'WAITING',
        `A person is using the window of ${service.id}.\nThen run: remora wait ${busy.id}`,
      );
    }
    const decision = decide(service.permissions, [action], !acting);
    const target = acting && decision !== 'never' ? browsers.target(service, ref) : undefined;
    const title = target
      ? `${action} ${target.what}${value && action !== 'click' ? ` with "${oneLine(value, 80)}"` : ''}`
      : action;
    const path = acting ? new URL(browsers.address(service) || service.web!.start).pathname : '';
    return this.#gated(
      context,
      service,
      decision,
      title,
      acting ? `On ${browsers.address(service)}${value ? `\n${value}` : ''}` : '',
      Number(args.wait),
      acting
        ? `${action} on ${path}`
        : `${action}${maybe(args.target) ? ` ${oneLine(String(args.target), 120)}` : ''}`,
      async () => {
        try {
          const result = await browsers.run(service.id, () =>
            target ? browsers.act(service, action, target, value) : reading[action]!(),
          );
          return { result, outcome: 'ok' };
        } catch (error) {
          if (error instanceof RemoraError && error.problem === 'NEEDS_LOGIN') {
            this.#mark(service.id, 'needs_login');
          }
          throw error;
        }
      },
    );
  }

  async #handoff(service: Service, args: Args, context: Context): Promise<unknown> {
    const reason = oneLine(maybe(args.reason) ?? 'The agent needs you', 200);
    if (this.#desk.asking().some((job) => job.kind === 'handoff' && job.service === service.id)) {
      throw new RemoraError('ERROR', `The window of ${service.id} is with a person already.`);
    }
    await this.#browsers.run(service.id, () => this.#browsers.handOver(service));
    const job = this.#desk.submit(
      {
        agent: context.agent,
        service: service.id,
        kind: 'handoff',
        title: reason,
        action: 'handoff',
        detail: `The window is open and nothing else controls it. When you're done, say yes here, or run: remora done ${service.id}`,
      },
      () => this.#browsers.run(service.id, () => this.#browsers.takeBack(service)),
    );
    // On a no, or when nobody came.
    job.settled.catch(() => this.#browsers.letGo(service.id));
    this.#vault.record({
      agent: context.agent,
      service: service.id,
      action: 'handoff',
      result: 'asked',
    });
    return this.#desk.wait(job, waitMs(Number(args.wait)));
  }

  // ---- Commands that go through the relay ----

  async #relay(args: Args, context: Context): Promise<unknown> {
    const only = args.only === undefined ? undefined : list(args.only);
    if (only) only.forEach((id) => this.#service(id, context, 'api'));
    this.#checkAgent(context);
    const may = context.known?.only;
    const services = this.#vault
      .services()
      .filter(
        (s) => s.kind === 'api' && (!only || only.includes(s.id)) && (!may || may.includes(s.id)),
      )
      // When two are for the same host, the first wins: the plain name before "github-work".
      .sort((a, b) => a.id.length - b.id.length);
    if (services.length === 0) {
      throw new RemoraError(
        'NEEDS_LOGIN',
        'There is no API connection for this. See: remora status',
      );
    }
    const relay = await startRelay(
      services,
      {
        service: (id) => this.#service(id, context, 'api'),
        credential: (service) => this.#credential(service),
        gate: async (service, decision, title, action, detail, gone) => {
          const request = {
            agent: context.agent,
            service: service.id,
            kind: 'approval' as const,
            ...asked(title, detail),
            action,
          };
          if (decision !== 'ask' || this.#desk.granted(context.agent, service.id)) {
            return this.#desk.gate(decision, request, 0, async () => {});
          }
          const job = this.#desk.submit(request, async () => {});
          context.event({ waiting: job.id, title: request.title });
          gone.addEventListener('abort', () => this.#desk.drop(job.id), { once: true });
          await job.settled;
        },
        record: (service, action, result) =>
          this.#vault.record({ agent: context.agent, service, action, result }),
        needsLogin: (service) => {
          if (service.secret.oauth?.refresh) void this.#credential(service, true).catch(() => {});
          else this.#mark(service.id, 'needs_login');
        },
      },
      args.strict === true,
    );
    this.#relays.add(relay);
    const dir = join(dataDir(), 'run');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cert = join(dir, `${relay.port}.pem`);
    const bundle = join(dir, `${relay.port}-all.pem`);
    writeFileSync(cert, [relay.cert.trim(), ...company(), ''].join('\n'), { mode: 0o600 });
    writeFileSync(bundle, `${[relay.cert, ...trusted()].join('\n')}\n`, { mode: 0o600 });
    context.event({
      env: relayEnv(relay, services, bundle, cert),
      services: services.map((s) => s.id),
    });
    await new Promise<void>((done) => {
      if (context.gone.aborted) done();
      else context.gone.addEventListener('abort', () => done(), { once: true });
    });
    relay.close();
    this.#relays.delete(relay);
    rmSync(cert, { force: true });
    rmSync(bundle, { force: true });
    return null;
  }
}

function trusted(): string[] {
  const roots = new Set(tls.rootCertificates);
  // Companies add their own. Node can read those from 22.15 on.
  const get = (tls as { getCACertificates?: (kind: string) => string[] }).getCACertificates;
  try {
    for (const cert of get?.('system') ?? []) roots.add(cert.trim());
  } catch {
    // The ones that come with Node will do.
  }
  return [...roots, ...company()];
}

/** The certificate of a company that checks encrypted traffic, if Node was told where it is. */
function company(): string[] {
  const { NODE_EXTRA_CA_CERTS: path } = process.env;
  try {
    return path ? [readFileSync(path, 'utf8').trim()] : [];
  } catch {
    return [];
  }
}

/** A long title is cut, and then goes in full with the details. */
const asked = (title: string, detail: string) => ({
  title: oneLine(title, 300),
  detail: title.length > 300 ? `${title}\n${detail}` : detail,
});

const waitMs = (seconds: number) =>
  Math.min(Math.max(Number.isFinite(seconds) ? seconds : 100, 0), 1800) * 1000;

/** Nothing that was left out may go unsaid: a person decides on what they see here. */
const cleanJob = (job: JobView, limit = 4000) => ({
  ...job,
  title: oneLine(job.title, 400),
  detail:
    plain(job.detail, limit) +
    (job.detail.length > limit ? `\nTo see it all: remora approve ${job.id} --list` : ''),
});

const forWire = (reply: ApiReply) => ({ ...reply, body: reply.body.toString('base64') });

function checkHost(host: string): string {
  const name = host.toLowerCase();
  const ok = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name);
  // "com" would let an agent go almost anywhere.
  if (!ok || (!name.includes('.') && name !== 'localhost')) {
    throw new RemoraError('USAGE', `This isn't a host: ${oneLine(host, 80)}`);
  }
  return name;
}
