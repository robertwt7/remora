import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline';
import { connect, type Socket } from 'node:net';
import type { Problem } from './types.ts';
import { RemoraError } from './types.ts';

/** One line of JSON for each message, both ways. */
export type ToDaemon =
  | {
      cmd: string;
      args: Record<string, unknown>;
      token?: string;
      label?: string;
      version: string;
    }
  | { prove: string }
  | { more: Record<string, unknown> };

export type FromDaemon =
  | { hello: string }
  | { proof: string }
  | { event: Record<string, unknown> }
  | { result: unknown }
  | { error: { problem: Problem; message: string } };

/** Only someone who can read the daemon's file knows the answer to a random question. */
export const proofFor = (secret: string, question: string) =>
  createHmac('sha256', secret).update(question).digest('hex');

export function send(socket: Socket, message: ToDaemon | FromDaemon): void {
  if (socket.writable) socket.write(`${JSON.stringify(message)}\n`);
}

export function receive(socket: Socket, each: (message: unknown) => void): void {
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  lines.on('line', (line) => {
    try {
      each(JSON.parse(line));
    } catch {
      socket.destroy();
    }
  });
  lines.on('error', () => {});
}

export interface Call {
  result: Promise<unknown>;
  more(message: Record<string, unknown>): void;
  close(): void;
}

export function openSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Sends one command. The connection stays open until it's answered, or until `close`. */
export function call(
  socket: Socket,
  message: Extract<ToDaemon, { cmd: string }>,
  onEvent: (event: Record<string, unknown>) => void = () => {},
): Call {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  receive(socket, (raw) => {
    const reply = raw as FromDaemon;
    if ('event' in reply) onEvent(reply.event);
    else if ('result' in reply) resolve(reply.result);
    else if ('error' in reply) reject(new RemoraError(reply.error.problem, reply.error.message));
  });
  socket.on('error', () => {});
  socket.on('close', () => reject(new RemoraError('ERROR', 'The background process stopped.')));
  send(socket, message);
  return {
    result: promise,
    more: (more) => send(socket, { more }),
    close: () => socket.destroy(),
  };
}
