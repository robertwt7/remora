import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { styleText } from 'node:util';
import { RemoraError } from './types.ts';

export const out = (text: string) => void process.stdout.write(`${text}\n`);
export const say = (text: string) => void process.stderr.write(`${text}\n`);

/** Whether a person is there to answer a question. */
export const interactive = () => Boolean(process.stdin.isTTY && process.stderr.isTTY);

type Style = Parameters<typeof styleText>[0];
const paint = (stream: NodeJS.WriteStream, style: Style, text: string) =>
  stream.isTTY && !process.env.NO_COLOR ? styleText(style, text, { validateStream: false }) : text;
export const onOut = (style: Style, text: string) => paint(process.stdout, style, text);
export const onErr = (style: Style, text: string) => paint(process.stderr, style, text);

/** Reads one line. A secret isn't shown while it's typed. */
export async function question(prompt: string, secret = false): Promise<string> {
  if (!interactive()) throw new RemoraError('USAGE', `This needs an answer: ${prompt.trim()}`);
  const { stdin } = process;
  return new Promise((resolve, reject) => {
    let typed = '';
    const end = () => {
      stdin.off('data', read);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
    };
    const read = (chunk: Buffer) => {
      // Pasted text may arrive in marks that say it was pasted.
      const text = chunk.toString('utf8').replace(/\x1b\[20[01]~/g, '');
      if (text.startsWith('\x1b')) return;
      for (const c of text) {
        if (c === '\r' || c === '\n') {
          end();
          return resolve(typed);
        }
        if (c === '\x03' || (c === '\x04' && typed === '')) {
          end();
          return reject(new RemoraError('ERROR', 'Called off.'));
        }
        if (c === '\x7f' || c === '\b') {
          if (typed && !secret) process.stderr.write('\b \b');
          typed = [...typed].slice(0, -1).join('');
        } else if (c >= ' ') {
          typed += c;
          if (!secret) process.stderr.write(c);
        }
      }
    };
    // Before the prompt: whoever types as soon as they see it must not see their secret as well.
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', read);
    process.stderr.write(prompt);
  });
}

/** Calls back for each key, until the returned function is called. */
export function keys(each: (key: string) => void): () => void {
  const { stdin } = process;
  const read = (chunk: Buffer) => each(chunk.toString('utf8'));
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', read);
  return () => {
    stdin.off('data', read);
    stdin.setRawMode(false);
    stdin.pause();
  };
}

export async function firstLine(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.includes('\n')) break;
  }
  return text.split(/\r?\n/)[0]!;
}

export async function everything(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

/** Opens a page in the person's usual browser. The address is an argument, never part of a command. */
export function openPage(url: string): void {
  if (!/^https?:\/\//.test(url) || process.env.REMORA_NO_OPEN) return;
  const windows = '/mnt/c/Windows/System32/rundll32.exe';
  const [command, args] =
    platform() === 'darwin'
      ? ['open', [url]]
      : platform() === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : existsSync(windows)
          ? [windows, ['url.dll,FileProtocolHandler', url]]
          : ['xdg-open', [url]];
  const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows
    .map((row) =>
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  '),
    )
    .join('\n');
}
