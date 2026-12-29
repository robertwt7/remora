import { randomBytes } from 'node:crypto';

/** Text from outside may hold codes that move the cursor or recolour a terminal. */
export function plain(text: string, limit = Infinity): string {
  const clean = text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, '')
    // Control characters, and the ones that turn the direction of text around.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  return clean.length > limit ? `${clean.slice(0, limit)}… (${clean.length - limit} more)` : clean;
}

export const oneLine = (text: string, limit = 200) =>
  plain(text, limit).replace(/\s+/g, ' ').trim();

/**
 * Marks text that a stranger wrote. The number is new every time, so the text can't close the mark
 * itself and go on as if it were us.
 */
export function fromStranger(source: string, text: string): string {
  const id = randomBytes(6).toString('hex');
  return `<from-the-web id="${id}" source="${oneLine(source).replaceAll('"', '')}">\n${plain(text)}\n</from-the-web id="${id}">`;
}

export function ago(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return 'just now';
  const [n, unit] =
    seconds < 3600
      ? [seconds / 60, 'minute']
      : seconds < 86_400
        ? [seconds / 3600, 'hour']
        : [seconds / 86_400, 'day'];
  const whole = Math.floor(n as number);
  return `${whole} ${unit}${whole === 1 ? '' : 's'} ago`;
}
