import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync, truncateSync } from 'node:fs';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { call, openSocket, proofFor, receive, send, type Call } from './ipc.ts';
import { dataDir, logPath, privateDir, proofPath, socketPath } from './paths.ts';
import { RemoraError } from './types.ts';
import { VERSION } from './version.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Says when the process has ended, which it does at once if another one was sooner. */
function startDaemon(): { ended?: number } {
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
    if (/^(https?|all|no)_proxy$|_CERTS?$|_BUNDLE$/i.test(name) && process.env.REMORA_RUN) {
      delete env[name];
    }
  }
  delete env.REMORA_AGENT_TOKEN;
  delete env.REMORA_RUN;
  delete env.NODE_OPTIONS;
  // Keys only ever go to a server that has proven who it is.
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  const child = spawn(
    process.execPath,
    [...process.execArgv, '--disable-warning=ExperimentalWarning', entry, 'daemon'],
    { detached: true, stdio: ['ignore', log, log], cwd: dataDir(), env, windowsHide: true },
  );
  const state: { ended?: number } = {};
  child.on('error', () => (state.ended ??= Date.now()));
  child.on('exit', () => (state.ended ??= Date.now()));
  child.unref();
  closeSync(log);
  return state;
}

async function reach(start: boolean): Promise<Socket | undefined> {
  const path = socketPath();
  const first = await openSocket(path).catch(() => undefined);
  if (first || !start) return first;
  const daemon = startDaemon();
  // A busy computer can take many seconds. One that ended won't answer any more, but if another
  // was sooner, that one will.
  let until = Date.now() + 30_000;
  for (let i = 0; Date.now() < until; i += 1) {
    await sleep(i < 20 ? 25 : 100);
    const socket = await openSocket(path).catch(() => undefined);
    if (socket) return socket;
    if (daemon.ended) until = Math.min(until, daemon.ended + 5000);
  }
  throw new RemoraError('ERROR', `The background process didn't start. Its log: ${logPath()}`);
}

/** The next line that the daemon says. Whatever comes after it is left for the caller. */
function hear<T>(socket: Socket): Promise<T | undefined> {
  return new Promise((resolve) => {
    let text = '';
    const end = (answer?: T) => {
      clearTimeout(timer);
      socket.off('readable', look);
      socket.off('close', gone);
      resolve(answer);
    };
    const gone = () => end();
    const timer = setTimeout(gone, 5000);
    const look = () => {
      text += (socket.read() as Buffer | null)?.toString() ?? '';
      const at = text.indexOf('\n');
      if (at < 0) return void (text.length > 10_000 && end());
      if (text.length > at + 1) socket.unshift(Buffer.from(text.slice(at + 1)));
      try {
        end(JSON.parse(text.slice(0, at)) as T);
      } catch {
        end();
      }
    };
    socket.on('readable', look);
    socket.once('close', gone);
  });
}

/**
 * On Windows, anyone on the computer can take the name of a pipe that isn't in use, and wait for a
 * passphrase. The daemon's file can only be read by its owner, so knowing it tells the two apart.
 */
async function genuine(socket: Socket): Promise<boolean> {
  const question = randomBytes(32).toString('hex');
  send(socket, { prove: question });
  const answer = await hear<{ proof?: string }>(socket);
  try {
    return answer?.proof === proofFor(readFileSync(proofPath(), 'utf8'), question);
  } catch {
    return false;
  }
}

/** An older daemon can't be trusted to understand a newer command, so it's replaced. */
async function current(start: boolean): Promise<Socket | undefined> {
  let strange = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const socket = await reach(start);
    if (!socket) return undefined;
    socket.on('error', () => {});
    const greeting = await hear<{ hello?: string }>(socket);
    if (greeting?.hello === VERSION) {
      if (await genuine(socket)) return socket;
      strange = true;
      socket.destroy();
    } else {
      send(socket, { cmd: 'stop', args: {}, version: VERSION });
      receive(socket, () => {});
    }
    await sleep(500);
  }
  throw new RemoraError(
    'ERROR',
    strange
      ? "Another program answers in the place of Remora's background process. Nothing was sent to it."
      : 'An older Remora is still running. Run: remora stop',
  );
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
