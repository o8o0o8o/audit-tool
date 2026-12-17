/**
 * Fails when a change, compared with the base commit, removes a test or adds a skip or todo under tests/.
 *   npx tsx scripts/check-test-diff.ts
 * Exit 0: clean; 1: offending lines listed; 2: the base commit is not in this clone.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BASE = '0731e9df2eaa098f504046fa658669abf185ec97';
const REMOVED_TEST = /\b(test|it|describe)\(/;
const ADDED_SKIP = /skip|\.todo/;

if (spawnSync('git', ['cat-file', '-e', `${BASE}^{commit}`]).status !== 0) {
  console.error(`Base commit ${BASE} is not in this clone: fetch it first`);
  process.exit(2);
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const problems: string[] = [];
let file = '';
for (const line of git('diff', '--no-color', '--unified=0', BASE, '--', 'tests').split('\n')) {
  if (line.startsWith('--- a/') || line.startsWith('+++ b/')) file = line.slice(6);
  else if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
  else if (line.startsWith('-') && REMOVED_TEST.test(line)) problems.push(`${file}: removed ${line.slice(1).trim()}`);
  else if (line.startsWith('+') && ADDED_SKIP.test(line)) problems.push(`${file}: added ${line.slice(1).trim()}`);
}
for (const untracked of git('ls-files', '--others', '--exclude-standard', '--', 'tests').split('\n').filter(Boolean)) {
  for (const line of readFileSync(untracked, 'utf8').split('\n')) {
    if (ADDED_SKIP.test(line)) problems.push(`${untracked}: added ${line.trim()}`);
  }
}

if (problems.length) {
  console.error(`Tests removed or skipped since ${BASE.slice(0, 7)}:\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`No test removed and no skip or todo added under tests/ since ${BASE.slice(0, 7)}`);
