import { createServer, type OutgoingHttpHeaders } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { underHost } from './catalog.ts';
import { publicAddress } from './net.ts';
import { proxyFor, reach, sendPlain } from './outside.ts';

/** Chrome's own warnings about dangerous sites come from here. */
const CHROME_NEEDS = ['safebrowsing.googleapis.com', 'safebrowsingohttpgateway.googleapis.com'];

export interface FenceRules {
  /** While a person signs in, any public host is fine and is remembered. */
  learning: boolean;
  /** Hosts whose subdomains are fine as well. */
  hosts: string[];
  /** Exactly these hosts. */
  loads: string[];
  /** A site on this computer, as `host:port`. The only private address that's ever allowed. */
  local?: string | undefined;
}

/**
 * The proxy a browser is started with. It never opens the encryption. It only knows which hosts a
 * site needs, and refuses the rest, so a page can't send what it sees to just anywhere.
 */
export class Fence {
  readonly #server;
  readonly #sockets = new Set<Duplex>();
  readonly learned = new Set<string>();
  readonly refused = new Set<string>();
  rules: FenceRules;
  port = 0;

  constructor(rules: FenceRules) {
    this.rules = rules;
    this.#server = createServer((request, response) => {
      const url = URL.canParse(request.url ?? '') ? new URL(request.url!) : undefined;
      if (!url || url.protocol !== 'http:') return void response.writeHead(400).end();
      void this.#address(url.hostname, Number(url.port || 80), false).then((address) => {
        if (!address) return void response.writeHead(403).end('Remora: this host is not allowed.');
        const headers: OutgoingHttpHeaders = { ...request.headers, host: url.host };
        delete headers['proxy-connection'];
        const out = sendPlain(url, { method: request.method, headers, address }, (reply) => {
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
        });
        out.once('error', () => {
          if (response.headersSent) response.destroy();
          else response.writeHead(502).end();
        });
        response.once('close', () => out.destroy());
        request.pipe(out);
      });
    });
    this.#server.on('connect', (request, socket: Socket, head: Buffer) => {
      this.#keep(socket);
      const at = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(request.url ?? '');
      if (!at) return void socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      const port = Number(at[2]);
      void this.#address(at[1]!, port)
        .then(async (address) => {
          if (!address)
            return void socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
          const out = await reach(at[1]!, port, { address });
          this.#keep(out);
          if (socket.destroyed) return void out.destroy();
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) out.write(head);
          out.pipe(socket).pipe(out);
          out.once('close', () => socket.destroy());
          socket.once('close', () => out.destroy());
        })
        .catch(() => socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n'));
    });
    this.#server.on('upgrade', (_request, socket) => socket.destroy());
  }

  #keep(socket: Duplex): void {
    this.#sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => this.#sockets.delete(socket));
  }

  async #address(host: string, port: number, secure = true): Promise<string | undefined> {
    const name = host.toLowerCase().replace(/\.$/, '');
    if (this.rules.local === `${name}:${port}`) return name.replace(/^\[|\]$/g, '');
    const { learning, hosts, loads } = this.rules;
    const known =
      hosts.some((one) => underHost(name, one)) ||
      loads.includes(name) ||
      CHROME_NEEDS.includes(name);
    const address =
      known || learning
        ? await publicAddress(name, proxyFor(name, port, secure) && name)
        : undefined;
    if (!address) {
      if (this.refused.size < 200) this.refused.add(name);
      return undefined;
    }
    if (learning && !CHROME_NEEDS.includes(name)) this.learned.add(name);
    return address;
  }

  async start(): Promise<void> {
    await new Promise<void>((done, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(0, '127.0.0.1', done);
    });
    this.port = (this.#server.address() as AddressInfo).port;
  }

  stop(): void {
    this.#server.close();
    this.#server.closeAllConnections();
    for (const socket of this.#sockets) socket.destroy();
  }
}
