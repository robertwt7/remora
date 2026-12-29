// Makes the package that people install, installs it in an empty folder, and runs it there.
// That finds what the tests can't: a file or a dependency left out of the package.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/version.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const file = join(root, `remora-cli-${VERSION}.tgz`);
execFileSync('corepack', ['yarn', 'pack', '--out', file], { cwd: root, stdio: 'inherit' });

const dir = mkdtempSync(join(tmpdir(), 'rem-'));
const env = { ...process.env, REMORA_HOME: join(dir, 'r'), REMORA_QUIET: '1' };
const remora = (...args: string[]) =>
  execFileSync(join(dir, 'node_modules', '.bin', 'remora'), args, {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
try {
  writeFileSync(join(dir, 'package.json'), '{ "private": true }');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', file], { cwd: dir, stdio: 'inherit' });
  const version = remora('version').trim();
  if (!version.includes(VERSION)) throw new Error(`It says ${version}, not ${VERSION}.`);
  // This starts the background process and opens a vault.
  remora('setup', '--no-passphrase');
  remora('status');
  remora('stop');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
console.log(`\nIt installs and runs. The package: ${file}`);
