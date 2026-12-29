import { readFileSync } from 'node:fs';

/** From package.json, which sits one folder up both in the source and in the package. */
export const VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
