/**
 * Fails when a change, compared with a base commit, removes a test or adds a skip or todo under tests/.
 *   npx tsx scripts/check-test-diff.ts [<base>]   (default: the merge base with main, else origin/main)
 * Exit 0: clean; 1: offending lines listed; 2: the base cannot be resolved in this clone.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const REMOVED_TEST = /\b(test|it|describe)\(/;
const ADDED_SKIP = /^(?!\+?\s*(?:const|let|var)\s*\{).*(?:\b(?:test|it|describe)\.skip\(|\bt\.skip\(|\{\s*(?:skip|todo)\s*[:},]|\.todo\()/;

export type GitRunner = (...args: string[]) => string;

const runGit: GitRunner = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

function tryGit(git: GitRunner, ...args: string[]): string | undefined {
  try {
    return git(...args).trim();
  } catch {
    return undefined;
  }
}

export function resolveBase(arg: string | undefined, git: GitRunner = runGit): string {
  if (arg) {
    const sha = tryGit(git, 'rev-parse', '--verify', `${arg}^{commit}`);
    if (!sha) throw new Error(`Base ${arg} is not a commit in this clone: fetch it first`);
    return sha;
  }
  for (const branch of ['main', 'origin/main']) {
    const sha = tryGit(git, 'merge-base', 'HEAD', branch);
    if (sha) return sha;
  }
  throw new Error('Neither main nor origin/main is in this clone: fetch main or pass the base commit');
}

export function findProblems(diffText: string): string[] {
  const problems: string[] = [];
  let file = '';
  for (const line of diffText.split('\n')) {
    if (line.startsWith('--- a/') || line.startsWith('+++ b/')) file = line.slice(6);
    else if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    else if (line.startsWith('-') && REMOVED_TEST.test(line)) problems.push(`${file}: removed ${line.slice(1).trim()}`);
    else if (line.startsWith('+') && ADDED_SKIP.test(line)) problems.push(`${file}: added ${line.slice(1).trim()}`);
  }
  return problems;
}

function main(): void {
  let base: string;
  try {
    base = resolveBase(process.argv[2]);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
  const problems = findProblems(runGit('diff', '--no-color', '--unified=0', base, '--', 'tests'));
  for (const untracked of runGit('ls-files', '--others', '--exclude-standard', '--', 'tests')
    .split('\n')
    .filter(Boolean)) {
    for (const line of readFileSync(untracked, 'utf8').split('\n')) {
      if (ADDED_SKIP.test(line)) problems.push(`${untracked}: added ${line.trim()}`);
    }
  }
  if (problems.length) {
    console.error(`Tests removed or skipped since ${base.slice(0, 7)}:\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(`No test removed and no skip or todo added under tests/ since ${base.slice(0, 7)}`);
}

if (require.main === module) main();
