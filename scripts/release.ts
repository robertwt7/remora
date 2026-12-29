// make release VERSION=0.2.0
// Checks everything, writes the version, commits, tags and pushes. The tag starts
// .github/workflows/release.yml, which checks it on three systems and makes the release.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/version.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const show = (command: string, ...args: string[]) =>
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

const version = process.argv[2] ?? '';
const tag = `v${version}`;
const parts = (text: string) => text.split('.').map(Number) as [number, number, number];
const older = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  const at = x.findIndex((part, i) => part !== y[i]);
  return at >= 0 && x[at]! < y[at]!;
};

if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) {
  stop(`Say which version: make release VERSION=0.2.0. The code says ${VERSION} now.`);
}
if (older(version, VERSION)) stop(`${version} is older than ${VERSION}.`);
if (git('branch', '--show-current') !== 'main') stop('Releases are made from main.');
if (git('status', '--porcelain')) stop('Commit your changes first: git status shows them.');
if (!git('remote').split('\n').includes('origin')) {
  stop('There is no remote yet: git remote add origin <address>');
}
show('git', 'fetch', '--quiet', '--tags', 'origin');
if (git('tag', '--list', tag)) stop(`${tag} exists already. Choose a newer version.`);
const theirs = git('ls-remote', '--heads', 'origin', 'main') ? 'origin/main' : undefined;
if (theirs && Number(git('rev-list', '--count', `HEAD..${theirs}`)) > 0) {
  stop('GitHub has commits that you do not: git pull first.');
}

show('make', 'check', 'pack');

const last = git('tag', '--list', 'v*', '--sort=-v:refname').split('\n')[0];
console.log(`\nIn ${tag}, ${last ? `since ${last}` : 'the first release'}:\n`);
console.log(git('log', '--format=- %s', last ? `${last}..HEAD` : 'HEAD'));
const ask = createInterface({ input: process.stdin, output: process.stdout });
const answer = await ask.question(
  `\nPush main and ${tag} to ${git('remote', 'get-url', 'origin')}? [y/N] `,
);
ask.close();
if (!/^y(es)?$/i.test(answer.trim())) stop('Nothing changed.');

if (version !== VERSION) {
  const path = `${root}/package.json`;
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace(`"version": "${VERSION}"`, `"version": "${version}"`));
  git('commit', '--quiet', '-m', `Release ${version}`, '--', 'package.json');
}
git('tag', '-a', tag, '-m', `Remora ${version}`);
try {
  show('git', 'push', '--atomic', 'origin', 'main', tag);
} catch {
  stop(
    `\n${tag} is ready here, but was not pushed. To try again: git push --atomic origin main ${tag}`,
  );
}
console.log(`\nPushed. GitHub now checks ${tag} on Linux, macOS and Windows, then makes the release.
Watch it under Actions. When it's there: make publish`);
