// make publish: puts the version that was released on npm. npm asks who you are.
import { execFileSync } from 'node:child_process';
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

const tag = `v${VERSION}`;
if (git('status', '--porcelain')) stop('Commit your changes first: git status shows them.');
if (!git('tag', '--points-at', 'HEAD').split('\n').includes(tag)) {
  stop(`This isn't ${tag}. Release first with make release, or go to it: git checkout ${tag}`);
}
if (!git('ls-remote', '--tags', 'origin', tag)) stop(`${tag} isn't on GitHub yet.`);

try {
  execFileSync('npm', ['whoami'], { cwd: root, stdio: 'ignore' });
} catch {
  stop('You are not signed in to npm. Run "npm login", then make publish again.');
}
show('make', 'pack');
// npm can't take a version back and use its number again.
show('npm', 'publish', `./remora-${VERSION}.tgz`, '--access', 'public');
console.log(
  `\n@sharkware/remora ${VERSION} is on npm: https://www.npmjs.com/package/@sharkware/remora`,
);
