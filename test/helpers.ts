import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
export const PASS = 'correct horse battery';

export interface Done {
  code: number;
  out: string;
  err: string;
}

export interface Started {
  child: ChildProcess;
  done: Promise<Done>;
  /** Resolves once this text was printed. */
  saw: (text: string | RegExp) => Promise<string>;
}

export interface Home {
  dir: string;
  env: Record<string, string>;
  start: (args: string[], options?: { input?: string; env?: Record<string, string> }) => Started;
  run: (
    args: string[],
    options?: { input?: string; env?: Record<string, string> },
  ) => Promise<Done>;
  /** As the person, who knows the passphrase. */
  person: (args: string[]) => Promise<Done>;
}

/** A Remora of its own, in a folder of its own, thrown away at the end. */
export async function home(setup: 'passphrase' | 'file' | 'none' = 'passphrase'): Promise<Home> {
  const dir = mkdtempSync(join(tmpdir(), 'rem-'));
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    // Windows programs don't start without some of these, and Chrome hangs with a made-up home.
    ...Object.fromEntries(
      [
        'USERPROFILE',
        'LOCALAPPDATA',
        'SystemRoot',
        'TEMP',
        'TMP',
        'PATHEXT',
        'ComSpec',
        'ProgramFiles',
        'ProgramFiles(x86)',
      ]
        .filter((name) => process.env[name])
        .map((name) => [name, process.env[name]!]),
    ),
    DISPLAY: process.env.DISPLAY ?? '',
    // A screen made by xvfb-run only opens for who knows this.
    ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
    REMORA_HOME: join(dir, 'r'),
    REMORA_QUIET: '1',
    REMORA_NO_OPEN: '1',
    NO_COLOR: '1',
    REMORA_CHROME: process.env.REMORA_CHROME ?? '',
    REMORA_CHROME_ARGS: process.env.REMORA_CHROME_ARGS ?? '',
  };
  const start: Home['start'] = (args, options = {}) => {
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args],
      { env: { ...env, ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    const watchers = new Set<() => void>();
    const more = () => watchers.forEach((look) => look());
    child.stdout!.on('data', (chunk) => ((out += chunk), more()));
    child.stderr!.on('data', (chunk) => ((err += chunk), more()));
    if (options.input !== undefined) child.stdin!.end(options.input);
    else child.stdin!.end();
    const done = new Promise<Done>((resolve) => {
      child.once('close', (code) => {
        resolve({ code: code ?? -1, out, err });
        more();
      });
    });
    const saw = (text: string | RegExp) =>
      new Promise<string>((resolve, reject) => {
        const look = () => {
          const all = out + err;
          const found =
            typeof text === 'string'
              ? all.includes(text)
                ? text
                : undefined
              : text.exec(all)?.[0];
          if (found !== undefined) resolve(found);
          else if (child.exitCode !== null) reject(new Error(`Ended without "${text}":\n${all}`));
          else return;
          watchers.delete(look);
        };
        watchers.add(look);
        look();
      });
    return { child, done, saw };
  };
  const run: Home['run'] = (args, options) => start(args, options).done;
  const person: Home['person'] = (args) =>
    run([args[0]!, '--passphrase-stdin', ...args.slice(1)], { input: `${PASS}\n` });
  after(async () => {
    await run(['stop']);
    // Windows keeps a folder until the last program in it has gone.
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  if (setup !== 'none') {
    const ready = await (setup === 'file' ? run(['setup', '--no-passphrase']) : person(['setup']));
    if (ready.code !== 0) throw new Error(`There is no vault to test with: ${ready.err}`);
  }
  return { dir, env, start, run, person };
}

export type Handler = (
  request: IncomingMessage & { body: string },
  response: ServerResponse,
) => void | Promise<void>;

export interface Site {
  url: string;
  port: number;
  server: Server;
  seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[];
}

export async function site(handler: Handler): Promise<Site> {
  const seen: Site['seen'] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { method = '', url = '', headers } = request;
      seen.push({ method, url, headers, body });
      void handler(Object.assign(request, { body }), response);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, server, seen };
}

export function reply(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}
