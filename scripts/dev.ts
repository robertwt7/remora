// A terminal where `remora` runs this source, with a vault of its own in .dev/.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dev = join(root, '.dev');
const bin = join(dev, 'bin');
const flags = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'];
const cli = join(root, 'src', 'cli.ts');
const env = { ...process.env, REMORA_HOME: join(dev, 'vault') };

if (process.argv[2] === 'reset') {
  if (existsSync(dev)) {
    // The background process has the vault open.
    spawnSync(process.execPath, [...flags, cli, 'stop'], { env, stdio: 'ignore' });
    rmSync(dev, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  console.log('The practice vault is empty.');
  process.exit();
}

mkdirSync(bin, { recursive: true, mode: 0o700 });
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
writeFileSync(
  join(bin, 'remora'),
  `#!/bin/sh\nexec ${[process.execPath, ...flags, cli].map(quote).join(' ')} "$@"\n`,
);
chmodSync(join(bin, 'remora'), 0o755);

console.log(`Here, "remora" is the code in this folder. Its vault is only for practice.

  remora login github        a key: https://github.com/settings/tokens
  remora call github /user   what an agent would run
  remora login linear        an MCP server, through its sign-in page
  remora login example.com   a website, in a browser window
  remora approve --watch     answer what agents ask (in a second "make dev")
  remora log                 what happened

After changing the code, run "remora stop": the background process still has the old code.
Type "exit" to leave. "make dev-reset" forgets everything.
`);

// Without anyone's own settings: they could put another remora first on the path.
const shell = spawnSync('bash', ['--noprofile', '--norc', '-i'], {
  stdio: 'inherit',
  env: { ...env, PATH: `${bin}${delimiter}${process.env.PATH}`, PS1: 'remora dev> ' },
});
if (shell.error) throw shell.error;
