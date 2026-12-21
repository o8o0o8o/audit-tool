import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findProblems, resolveBase, type GitRunner } from '../scripts/check-test-diff';

// Built from parts so this file's own diff does not read as an added skip or todo.
const [SKIP, TODO] = ['skip', 'todo'];
const skippedTest = `test.${SKIP}('a', () => {});`;
const skippedIt = `void it('b', { ${SKIP}: true }, () => {});`;
const todoCall = `t.${TODO}('c');`;
const todoOption = `void test('d', { ${TODO}: true }, () => {});`;
const shorthandSkip = `void test('e', { ${SKIP} }, () => {});`;

const diff = (...lines: string[]) => ['--- a/tests/x.test.ts', '+++ b/tests/x.test.ts', ...lines].join('\n');

void test('comments and log text about skipping are not flagged', () => {
  assert.deepEqual(
    findProblems(diff('+// skip the slow ones', "+console.log('3 skipped');", '+const skipped = 0;')),
    [],
  );
});

void test('an added skip or todo is flagged', () => {
  assert.deepEqual(
    findProblems(diff(`+${skippedTest}`, `+${skippedIt}`, `+${todoCall}`, `+${todoOption}`, `+${shorthandSkip}`)),
    [
      `tests/x.test.ts: added ${skippedTest}`,
      `tests/x.test.ts: added ${skippedIt}`,
      `tests/x.test.ts: added ${todoCall}`,
      `tests/x.test.ts: added ${todoOption}`,
      `tests/x.test.ts: added ${shorthandSkip}`,
    ],
  );
});

void test('a removed test is flagged', () => {
  assert.deepEqual(findProblems(diff("-void test('a', () => {});")), [
    "tests/x.test.ts: removed void test('a', () => {});",
  ]);
});

const fakeGit =
  (answers: Record<string, string>): GitRunner =>
  (...args) => {
    const answer = answers[args.join(' ')];
    if (answer === undefined) throw new Error(`git ${args.join(' ')} failed`);
    return `${answer}\n`;
  };

void test('an invalid base is a clear error', () => {
  assert.throws(() => resolveBase('nope', fakeGit({})), /Base nope is not a commit/);
});

void test('a given base resolves to its commit', () => {
  assert.equal(resolveBase('abc', fakeGit({ 'rev-parse --verify abc^{commit}': 'abc123' })), 'abc123');
});

void test('without main or origin/main the base cannot be resolved', () => {
  assert.throws(() => resolveBase(undefined, fakeGit({})), /Neither main nor origin\/main/);
});

void test('the default base is the merge base with main, else origin/main', () => {
  assert.equal(resolveBase(undefined, fakeGit({ 'merge-base HEAD main': 'm1' })), 'm1');
  assert.equal(resolveBase(undefined, fakeGit({ 'merge-base HEAD origin/main': 'o1' })), 'o1');
});
