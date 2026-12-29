import { randomBytes } from 'node:crypto';
import { createServer, request as plainRequest, type IncomingMessage } from 'node:http';
import { request as secureRequest } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { TLSSocket, type ConnectionOptions } from 'node:tls';
import { Authority } from './certificate.ts';
import { sameText } from './crypto.ts';
import { addAuth, authFor, cleanHeaders, MAX_BODY, type Credential } from './http.ts';
import { outside, reach, sendPlain } from './outside.ts';
import { decide, describeRequest } from './policy.ts';
import type { ApiConfig, Decision, Service } from './types.ts';
import { RemoraError } from './types.ts';

export interface RelayHooks {
  /** The connection as it is now. Rules may change while a command runs. */
  service: (id: string) => Service;
  credential: (service: Service, fresh?: boolean) => Promise<Credential>;
  gate: (
    service: Service,
    decision: Decision,
    title: string,
    action: string,
    detail: string,
    gone: AbortSignal,
  ) => Promise<void>;
  record: (service: string, action: string, result: string) => void;
  needsLogin: (service: Service) => void;
}

export interface Relay {
  port: number;
  token: string;
  /** The certificate that programs have to trust for the length of the run. */
  cert: string;
  hosts: string[];
  close(): void;
}

const hostKey = (host: string, port: string | number) => `${host.toLowerCase()}:${port}`;

/**
 * The proxy behind `remora run`. It opens the encryption only for hosts that belong to a
 * connection, adds the credential there, and passes everything else through unread.
 */
export async function startRelay(
  services: Service[],
  hooks: RelayHooks,
  strict: boolean,
  /** For tests, which have no real certificate. */
  upstream: ConnectionOptions = {},
): Promise<Relay> {
  const owners = new Map<string, string>();
  for (const service of services) {
    for (const { host } of service.api?.hosts ?? []) {
      const url = new URL(`${new URL(service.api!.base).protocol}//${host}`);
      const port = url.port || (url.protocol === 'https:' ? '443' : '80');
      const key = hostKey(url.hostname, port);
      if (!owners.has(key)) owners.set(key, service.id);
    }
  }
  const names = [...new Set([...owners.keys()].map((key) => key.replace(/:\d+$/, '')))];
  const authority = new Authority(names.length > 0 ? names : ['remora.invalid']);
  const token = randomBytes(24).toString('base64url');
  const targets = new WeakMap<object, { key: string; id: string }>();
  const sockets = new Set<Duplex>();
  const keep = (socket: Duplex) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };

  const allowed = (request: IncomingMessage) => {
    const [scheme, given] = (request.headers['proxy-authorization'] ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'basic' || !given) return false;
    const [, password = ''] = Buffer.from(given, 'base64').toString().split(':');
    return sameText(password, token);
  };

  /** Requests for hosts we have a credential for, after the encryption is opened. */
  const inner = createServer((request, response) => {
    const { key, id } = targets.get(request.socket)!;
    const fail = (status: number, problem: string, message: string) => {
      if (response.headersSent) return void response.destroy();
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ error: { type: `remora_${problem}`, message } }));
    };
    const origin = `https://${key.replace(/:443$/, '')}`;
    const path = request.url ?? '/';
    // Joined as text and compared: "//evil.com/" or a whole address must not become another host.
    const url = path.startsWith('/') && URL.canParse(origin + path) ? new URL(origin + path) : null;
    if (url?.origin !== origin) return fail(400, 'usage', 'This path is not valid.');
    handle(id, url, request, response).catch((error: unknown) => {
      const problem = error instanceof RemoraError ? error.problem.toLowerCase() : 'error';
      const status = problem === 'refused' || problem === 'waiting' ? 403 : 502;
      fail(problem === 'needs_login' ? 401 : status, problem, (error as Error).message);
    });
  });
  inner.on('upgrade', (_request, socket: Duplex) => {
    socket.end('HTTP/1.1 501 Not Implemented\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
  });
  inner.requestTimeout = 0;

  async function handle(
    id: string,
    url: URL,
    request: IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    const service = hooks.service(id);
    const api: ApiConfig = service.api!;
    const method = request.method ?? 'GET';
    // The rules may need the contents: GraphQL says what it does there, and a person wants to see it.
    let body: Buffer | undefined;
    const first = describeRequest(api, method, url, undefined);
    const usual = decide(service.permissions, first.subjects, first.reads, first.strict);
    if (usual === 'ask' || url.pathname === api.graphql) body = await collect(request);
    const what = describeRequest(api, method, url, body);
    const decision = decide(service.permissions, what.subjects, what.reads, what.strict);
    const title = `${method} ${url.host}${url.pathname}${url.search}`;
    const gone = new AbortController();
    response.once('close', () => gone.abort());
    try {
      await hooks.gate(
        service,
        decision,
        title,
        `${method} ${url.pathname}`,
        body?.toString('utf8') ?? '',
        gone.signal,
      );
    } catch (error) {
      hooks.record(id, `${method} ${url.pathname}`, 'refused');
      throw error;
    }

    const auth = authFor(api, url.host);
    const pairs = Object.entries(request.headersDistinct).flatMap(([name, values]) =>
      name.startsWith('proxy-') ? [] : [[name, values!.join(', ')] as const],
    );
    const headers = cleanHeaders(pairs, api, auth);
    const target = new URL(url);
    addAuth(auth, await hooks.credential(service), headers, target);
    const length = request.headers['content-length'];
    if (body) headers.set('content-length', String(body.length));
    else if (length) headers.set('content-length', length);
    else if (request.headers['transfer-encoding']) headers.set('transfer-encoding', 'chunked');
    headers.set('host', url.host);

    await new Promise<void>((resolve, reject) => {
      const secure = url.protocol === 'https:';
      const send = secure ? secureRequest : plainRequest;
      const way = secure ? { agent: outside } : {};
      const out = send(
        target,
        { method, headers: Object.fromEntries(headers), signal: gone.signal, ...way, ...upstream },
        (reply) => {
          const status = reply.statusCode ?? 502;
          if (status === 401) hooks.needsLogin(service);
          hooks.record(id, `${method} ${url.pathname}`, String(status));
          const back = { ...reply.headersDistinct } as Record<string, string[]>;
          for (const name of ['connection', 'keep-alive', 'transfer-encoding', 'alt-svc']) {
            delete back[name];
          }
          response.writeHead(status, reply.statusMessage, back);
          reply.pipe(response);
          reply.once('error', reject);
          response.once('close', resolve);
        },
      );
      out.once('error', (error) => {
        reject(new RemoraError('ERROR', `Couldn't reach ${url.host}: ${error.message}`));
      });
      if (body) out.end(body);
      else request.pipe(out);
    });
  }

  const outer = createServer((request, response) => {
    // Plain HTTP, with the whole address on the first line.
    if (!allowed(request)) {
      response.writeHead(407, { 'proxy-authenticate': 'Basic realm="remora"' }).end();
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? '');
    } catch {
      response.writeHead(400).end();
      return;
    }
    const id = owners.get(hostKey(url.hostname, url.port || 80));
    if (id && new URL(hooks.service(id).api!.base).protocol === 'http:') {
      handle(id, url, request, response).catch((error: Error) => {
        if (response.headersSent) response.destroy();
        else response.writeHead(403).end(error.message);
      });
      return;
    }
    if (strict || url.protocol !== 'http:') {
      response.writeHead(403).end('Remora: this host is not part of the run.');
      return;
    }
    const headers = { ...request.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const out = sendPlain(url, { method: request.method, headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    out.once('error', () =>
      response.headersSent ? response.destroy() : response.writeHead(502).end(),
    );
    request.pipe(out);
  });

  outer.on('connect', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    keep(socket);
    if (!allowed(request)) {
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="remora"\r\nconnection: close\r\ncontent-length: 0\r\n\r\n',
      );
      return;
    }
    const at = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(request.url ?? '');
    if (!at) return void socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const [, host, port] = at as unknown as [string, string, string];
    const key = hostKey(host, port);
    const id = owners.get(key);
    if (!id) {
      if (strict) return void socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
      reach(host, Number(port)).then(
        (out) => {
          keep(out);
          if (socket.destroyed) return void out.destroy();
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) out.write(head);
          out.pipe(socket).pipe(out);
          out.once('close', () => socket.destroy());
          socket.once('close', () => out.destroy());
        },
        () => socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n'),
      );
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) socket.unshift(head);
    const secure = new TLSSocket(socket, {
      isServer: true,
      ALPNProtocols: ['http/1.1'],
      ...authority.for(host.toLowerCase()),
    });
    keep(secure);
    targets.set(secure, { key, id });
    inner.emit('connection', secure);
  });

  await new Promise<void>((done, reject) => {
    outer.once('error', reject);
    outer.listen(0, '127.0.0.1', done);
  });
  return {
    port: (outer.address() as AddressInfo).port,
    token,
    cert: authority.cert,
    hosts: names,
    close: () => {
      outer.close();
      inner.close();
      outer.closeAllConnections();
      for (const socket of sockets) socket.destroy();
    },
  };
}

async function collect(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new RemoraError('REFUSED', 'This request is too big to ask about.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** What a command needs to go through the relay and trust it. */
export function relayEnv(
  relay: Relay,
  services: Service[],
  bundle: string,
  certOnly: string,
): Record<string, string> {
  const proxy = `http://remora:${relay.token}@127.0.0.1:${relay.port}`;
  const env: Record<string, string> = {};
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
    env[name] = proxy;
    env[name.toLowerCase()] = proxy;
  }
  const direct = ['localhost', '127.0.0.1', '::1'].filter((host) => !relay.hosts.includes(host));
  env.NO_PROXY = env.no_proxy = direct.join(',');
  // Node adds to what it trusts. The rest replace it, so they get everything in one file.
  env.NODE_EXTRA_CA_CERTS = certOnly;
  env.NODE_USE_ENV_PROXY = '1';
  for (const name of [
    'SSL_CERT_FILE',
    'CURL_CA_BUNDLE',
    'REQUESTS_CA_BUNDLE',
    'GIT_SSL_CAINFO',
    'AWS_CA_BUNDLE',
    'PIP_CERT',
    'CARGO_HTTP_CAINFO',
    'DENO_CERT',
  ]) {
    env[name] = bundle;
  }
  // Many tools refuse to start without a key. This one is worth nothing: the real one replaces it.
  for (const service of services) {
    for (const name of service.api?.env ?? []) env[name] = 'held-by-remora';
  }
  env.REMORA_RUN = '1';
  return env;
}
