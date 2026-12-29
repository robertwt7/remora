import { spawn } from 'node:child_process';
import { platform } from 'node:os';

/** A quiet word on the desktop. The text is ours alone: nothing from an agent or a page goes in. */
export function notify(service: string): void {
  if (process.env.REMORA_QUIET || !/^[a-z0-9.-]+$/.test(service)) return;
  const text = `${service} needs you. Run: remora approve`;
  const [command, args] =
    platform() === 'darwin'
      ? ['osascript', ['-e', `display notification "${text}" with title "Remora"`]]
      : ['notify-send', ['--app-name=Remora', 'Remora', text]];
  if (platform() === 'win32') return;
  const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}
