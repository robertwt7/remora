import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { delimiter, join } from 'node:path';
import { RemoraError } from './types.ts';

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    // On WSL, the folders of Windows are on the path too. Its Chrome can't be driven from here.
    if (!dir || dir.startsWith('/mnt/')) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

export function findChrome(): string | undefined {
  const custom = process.env.REMORA_CHROME;
  if (custom) return existsSync(custom) ? custom : undefined;
  if (platform() === 'darwin') {
    const apps = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Chromium.app/Contents/MacOS/Chromium',
    ];
    return ['/Applications', join(homedir(), 'Applications')]
      .flatMap((dir) => apps.map((app) => join(dir, app)))
      .find((path) => existsSync(path));
  }
  if (platform() === 'win32') {
    const { PROGRAMFILES, LOCALAPPDATA } = process.env;
    const apps = [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
      ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
    ];
    return [PROGRAMFILES, process.env['PROGRAMFILES(X86)'], LOCALAPPDATA]
      .filter((dir) => dir !== undefined)
      .flatMap((dir) => apps.map((app) => join(dir, ...app)))
      .find((path) => existsSync(path));
  }
  return [
    'google-chrome-stable',
    'google-chrome',
    'microsoft-edge-stable',
    'microsoft-edge',
    'brave-browser',
    'chromium',
    'chromium-browser',
  ]
    .map(onPath)
    .find((path) => path !== undefined);
}

export const hasDisplay = () =>
  platform() !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

export interface ChromeOptions {
  profile: string;
  proxyPort: number;
  /** Without one, nothing can control the browser. That's how a person signs in. */
  debugPort?: number;
  headless?: boolean;
  url?: string;
}

export interface Chrome {
  process: ChildProcess;
  exited: Promise<number | null>;
}

export function startChrome(options: ChromeOptions): Chrome {
  const path = findChrome();
  if (!path) {
    throw new RemoraError(
      'ERROR',
      process.env.REMORA_CHROME
        ? `There is no browser at ${process.env.REMORA_CHROME} (REMORA_CHROME).`
        : 'No Chrome, Edge, Brave or Chromium was found. Install one, or set REMORA_CHROME to its path.',
    );
  }
  if (!options.headless && !hasDisplay()) {
    throw new RemoraError('ERROR', 'This computer has no screen to show a browser window on.');
  }
  const args = [
    `--user-data-dir=${options.profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--proxy-server=http://127.0.0.1:${options.proxyPort}`,
    // Chrome goes around a proxy for this computer unless it's told not to.
    '--proxy-bypass-list=<-loopback>',
    // Calls and chats in a page would go around it too.
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Keeps logins that would otherwise end with the window.
    '--restore-last-session',
    '--hide-crash-restore-bubble',
    ...(options.debugPort ? [`--remote-debugging-port=${options.debugPort}`] : []),
    ...(options.headless ? ['--headless=new'] : []),
    ...(process.env.REMORA_CHROME_ARGS?.split(' ').filter(Boolean) ?? []),
    ...(options.url ? [options.url] : []),
  ];
  const child = spawn(path, args, { detached: true, stdio: 'ignore' });
  const exited = new Promise<number | null>((done) => {
    child.once('exit', (code) => done(code));
    child.once('error', () => done(-1));
  });
  return { process: child, exited };
}
