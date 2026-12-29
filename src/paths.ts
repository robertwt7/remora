import { createHash } from 'node:crypto';
import { homedir, platform, userInfo } from 'node:os';
import { join } from 'node:path';
import { chmodSync, mkdirSync } from 'node:fs';

export function dataDir(): string {
  const custom = process.env.REMORA_HOME;
  if (custom) return custom;
  if (platform() === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Remora');
  }
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Remora');
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'remora');
}

/** Makes a folder that only its owner can open, and closes one that others could. */
export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (platform() !== 'win32') chmodSync(path, 0o700);
  return path;
}

export const vaultPath = () => join(dataDir(), 'vault.db');
export const keyPath = () => join(dataDir(), 'vault.key');
/** What a daemon proves itself with. New each time one starts. */
export const proofPath = () => join(dataDir(), 'daemon.key');
export const logPath = () => join(dataDir(), 'daemon.log');
export const profileDir = (id: string) => join(dataDir(), 'browsers', id);
export const shotDir = () => join(dataDir(), 'screenshots');

export function socketPath(): string {
  if (platform() === 'win32') {
    const who = createHash('sha256').update(`${userInfo().username}\0${dataDir()}`).digest('hex');
    return `\\\\.\\pipe\\remora-${who.slice(0, 32)}`;
  }
  const path = join(dataDir(), 'daemon.sock');
  // A socket's path has a hard limit of about a hundred bytes.
  if (Buffer.byteLength(path) > 100) {
    throw new Error(
      `The folder ${dataDir()} has too long a path. Set REMORA_HOME to a shorter one.`,
    );
  }
  return path;
}
