// For GitHub's checks: puts the errors of failed tests on the page of the run. The log itself can
// only be read by someone who is signed in.
import { readFileSync } from 'node:fs';

const log = readFileSync(process.argv[2]!, 'utf8').replace(/\r/g, '');
const at = log.indexOf('failing tests:');
const failed =
  at < 0
    ? [log.slice(-3000)]
    : log
        .slice(at)
        .split(/\n(?=test at )/)
        .slice(1);
// GitHub shows ten for each step.
for (const one of failed.slice(0, 10)) {
  const text = one.trim().slice(0, 30_000).replaceAll('%', '%25').replaceAll('\n', '%0A');
  console.log(`::error::${text}`);
}
