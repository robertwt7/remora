import { spawn } from 'node:child_process';
import { closeSync, openSync, statSync, truncateSync } from 'node:fs';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { call, openSocket, receive, send, type Call } from './ipc.ts';
import { dataDir, logPath, privateDir, socketPath } from './paths.ts';
import { RemoraError } from './types.ts';
import { VERSION } from './version.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function startDaemon(): void {
  privateDir(dataDir());
  const path = logPath();
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) truncateSync(path);
  const log = openSync(path, 'a', 0o600);
  const entry = fileURLToPath(
    new URL(import.meta.url.endsWith('.ts') ? 'cli.ts' : 'cli.js', import.meta.url),
  );
  const env = { ...process.env };
  // These belong to whoever ran the command, not to the process that serves everyone.
  for (const name of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(name) && process.env.REMORA_RUN) delete env[name];
  }
  delete env.REMORA_AGENT_TOKEN;
  delete env.REMORA_RUN;
  delete env.NODE_OPTIONS;
  const child = spawn(
    process.execPath,
    [...process.execArgv, '--disable-warning=ExperimentalWarning', entry, 'daemon'],
    { detached: true, stdio: ['ignore', log, log], cwd: dataDir(), env, windowsHide: true },
  );
  child.on('error', () => {});
  child.unref();
  closeSync(log);
}

async function reach(start: boolean): Promise<Socket | undefined> {
  const path = socketPath();
  const first = await openSocket(path).catch(() => undefined);
  if (first || !start) return first;
  startDaemon();
  for (let i = 0; i < 100; i += 1) {
    await sleep(i < 20 ? 25 : 100);
    const socket = await openSocket(path).catch(() => undefined);
    if (socket) return socket;
  }
  throw new RemoraError('ERROR', `The background process didn't start. Its log: ${logPath()}`);
}

/** An older daemon can't be trusted to understand a newer command, so it's replaced. */
async function current(start: boolean): Promise<Socket | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const socket = await reach(start);
    if (!socket) return undefined;
    const version = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(''), 5000);
      socket.once('readable', () => {
        // The greeting is the first line. Everything after it is left for the caller.
        const chunk = socket.read() as Buffer | null;
        const text = chunk?.toString() ?? '';
        const end = text.indexOf('\n');
        if (end >= 0 && text.length > end + 1) socket.unshift(Buffer.from(text.slice(end + 1)));
        clearTimeout(timer);
        try {
          resolve((JSON.parse(text.slice(0, end)) as { hello: string }).hello);
        } catch {
          resolve('');
        }
      });
    });
    if (version === VERSION) return socket;
    send(socket, { cmd: 'stop', args: {}, version: VERSION });
    receive(socket, () => {});
    await sleep(500);
  }
  throw new RemoraError('ERROR', 'An older Remora is still running. Run: remora stop');
}

/** Which program is asking. Only a hint for the record: a token is what proves it. */
export function label(): string | undefined {
  const { env } = process;
  if (env.REMORA_AGENT) return env.REMORA_AGENT;
  if (env.CLAUDECODE) return 'claude-code';
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX) return 'codex';
  if (env.CURSOR_AGENT) return 'cursor';
  if (env.GEMINI_CLI) return 'gemini-cli';
  return undefined;
}

export async function start(
  cmd: string,
  args: Record<string, unknown> = {},
  onEvent?: (event: Record<string, unknown>) => void,
): Promise<Call> {
  const socket = (await current(true))!;
  const token = process.env.REMORA_AGENT_TOKEN;
  const name = label();
  return call(
    socket,
    { cmd, args, version: VERSION, ...(token ? { token } : {}), ...(name ? { label: name } : {}) },
    onEvent,
  );
}

export async function ask<T = unknown>(
  cmd: string,
  args: Record<string, unknown> = {},
  onEvent?: (event: Record<string, unknown>) => void,
): Promise<T> {
  const { result, close } = await start(cmd, args, onEvent);
  try {
    return (await result) as T;
  } finally {
    close();
  }
}

/** Stops the daemon if there is one. Never starts one just to stop it. */
export async function stopDaemon(): Promise<boolean> {
  const socket = await reach(false);
  if (!socket) return false;
  await call(socket, { cmd: 'stop', args: {}, version: VERSION }).result.catch(() => {});
  for (let i = 0; i < 150; i += 1) {
    const left = await openSocket(socketPath()).catch(() => undefined);
    if (!left) return true;
    left.destroy();
    await sleep(100);
  }
  return true;
}
