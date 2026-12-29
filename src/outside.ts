import { Agent as SecureAgent, request as secureRequest } from 'node:https';
import {
  request as plainRequest,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as secureConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { Agent, buildConnector, fetch as fetchThrough } from 'undici';
import { RemoraError } from './types.ts';

/**
 * The way out to the internet. In some companies that is a proxy, which programs find in
 * HTTPS_PROXY, HTTP_PROXY and NO_PROXY. Everything Remora sends to a service goes through here.
 */
const setting = (name: string) =>
  (process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || '').trim();

const LOCAL = ['localhost', '127.0.0.1', '::1'];
const bare = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, '');

function goesDirect(host: string, port: number): boolean {
  if (LOCAL.includes(host)) return true;
  return setting('no_proxy')
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((rule) => {
      if (rule === '*') return true;
      const at = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule);
      if (at && Number(at[2]) !== port) return false;
      const name = bare(at?.[1] ?? rule).replace(/^\*?\./, '');
      return host === name || (isIP(name) === 0 && host.endsWith(`.${name}`));
    });
}

function settingFor(secure: boolean): URL | undefined {
  const value = (secure ? setting('https_proxy') : setting('http_proxy')) || setting('all_proxy');
  if (!value) return undefined;
  const url = URL.canParse(value) && value.includes('://') ? value : `http://${value}`;
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new RemoraError(
      'ERROR',
      'The proxy in your settings has to be an http or https address. Look at HTTPS_PROXY and ALL_PROXY.',
    );
  }
  return new URL(url);
}

/** The proxy for a host, if there is one. This computer itself is always reached directly. */
export function proxyFor(host: string, port: number, secure: boolean): URL | undefined {
  return goesDirect(bare(host), port) ? undefined : settingFor(secure);
}

/** Where a proxy is, for a person to read. Without its password. */
export function describeProxy(): string | undefined {
  try {
    return (settingFor(true) ?? settingFor(false))?.host;
  } catch (error) {
    return (error as Error).message;
  }
}

function authorization(proxy: URL): OutgoingHttpHeaders {
  if (!proxy.username) return {};
  const [user, password] = [proxy.username, proxy.password].map(decodeURIComponent);
  const both = Buffer.from(`${user}:${password}`).toString('base64');
  return { 'proxy-authorization': `Basic ${both}` };
}

const place = (proxy: URL) => ({
  host: bare(proxy.hostname),
  port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
});

/**
 * Opens a connection to a host, through the proxy if there is one. `address` is where a direct
 * connection goes, for those who looked it up before.
 */
export function reach(
  host: string,
  port: number,
  { secure = true, address = bare(host) }: { secure?: boolean; address?: string } = {},
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const proxy = proxyFor(host, port, secure);
    if (!proxy) {
      const socket = connect(port, address, () => {
        socket.off('error', reject);
        resolve(socket);
      });
      socket.once('error', reject);
      return;
    }
    const target = `${isIP(bare(host)) === 6 ? `[${bare(host)}]` : host}:${port}`;
    const ask = (proxy.protocol === 'https:' ? secureRequest : plainRequest)({
      ...place(proxy),
      method: 'CONNECT',
      path: target,
      headers: { host: target, ...authorization(proxy) },
      agent: false,
      timeout: 30_000,
    });
    ask.once('connect', (reply: IncomingMessage, socket: Socket, head: Buffer) => {
      if (reply.statusCode === 200) {
        socket.setTimeout(0);
        if (head.length > 0) socket.unshift(head);
        return resolve(socket);
      }
      socket.destroy();
      reject(
        new Error(
          reply.statusCode === 407
            ? `The proxy ${proxy.host} wants a name and password. Put them in HTTPS_PROXY: http://name:password@${proxy.host}`
            : `The proxy ${proxy.host} said no (${reply.statusCode}).`,
        ),
      );
    });
    // Some answer a CONNECT as if it were a page.
    ask.once('response', (reply) => {
      reply.destroy();
      reject(new Error(`The proxy ${proxy.host} said no (${reply.statusCode}).`));
    });
    ask.once('timeout', () => ask.destroy(new Error(`The proxy ${proxy.host} didn't answer.`)));
    ask.once('error', reject);
    ask.end();
  });
}

/** Sends a request without encryption, which a proxy gets as a whole address. */
export function sendPlain(
  url: URL,
  options: { method?: string | undefined; headers: OutgoingHttpHeaders; address?: string },
  answer: (reply: IncomingMessage) => void,
): ClientRequest {
  const port = Number(url.port || 80);
  const proxy = proxyFor(url.hostname, port, false);
  const { method = 'GET', headers, address = bare(url.hostname) } = options;
  if (!proxy) {
    const path = url.pathname + url.search;
    return plainRequest({ host: address, port, path, method, headers }, answer);
  }
  return (proxy.protocol === 'https:' ? secureRequest : plainRequest)(
    {
      ...place(proxy),
      method,
      path: `${url.origin}${url.pathname}${url.search}`,
      headers: { ...headers, ...authorization(proxy) },
    },
    answer,
  );
}

/**
 * Since 22.24, 24.24 and 26.15, Node refuses a connection that has something to read before it was
 * used: "socket hang up". That is for old connections with leftovers, but it takes the greeting of
 * a new one for that as well. Ours are always new, so this turns the look off. Waiting until the
 * encryption is ready isn't enough. It can go when Node has fixed it: nodejs/node#68144.
 */
function unread(socket: TLSSocket): TLSSocket {
  const { _handle: handle } = socket as unknown as {
    _handle?: { hasPendingRead?: unknown } | null;
  };
  if (handle) handle.hasPendingRead = undefined;
  return socket;
}

/** For https requests made with Node's own module. The encryption goes all the way to the host. */
class Outside extends SecureAgent {
  override createConnection(
    options: ConnectionOptions & { host: string; port: number },
    done: (error: Error | null, socket?: Duplex) => void,
  ): undefined {
    reach(options.host, Number(options.port)).then(
      (socket) => done(null, unread(secureConnect({ ...options, socket }))),
      (error: Error) => done(error),
    );
  }
}
export const outside = new Outside();

const encrypt = buildConnector({});
const dispatcher = new Agent({
  connect: (options, done) => {
    const secure = options.protocol === 'https:';
    const port = Number(options.port || (secure ? 443 : 80));
    reach(options.hostname, port, { secure }).then(
      (socket) => {
        if (secure) encrypt({ ...options, httpSocket: socket }, done);
        else done(null, socket);
      },
      (error: Error) => done(error, null),
    );
  },
});

/** Like `fetch`, which doesn't look for a proxy by itself in every version of Node. */
export async function fetchOutside(input: string | URL, init?: RequestInit): Promise<Response> {
  const { hostname, port, protocol } = new URL(input);
  const secure = protocol === 'https:';
  if (!proxyFor(hostname, Number(port || (secure ? 443 : 80)), secure)) return fetch(input, init);
  return (await fetchThrough(input, { ...init, dispatcher } as never)) as unknown as Response;
}

/** Libraries look at the settings too, and must never ask a proxy for this computer. */
export function keepLocalDirect(): void {
  const all = [...new Set([...setting('no_proxy').split(/[\s,]+/), ...LOCAL])].filter(Boolean);
  process.env.NO_PROXY = process.env.no_proxy = all.join(',');
}
