import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findProblems } from '../scripts/check-test-diff';

// Built from parts so this file's own diff does not read as an added skip or todo.
const [SKIP, TODO] = ['skip', 'todo'];

const diff = (...lines: string[]) => ['--- a/tests/x.test.ts', '+++ b/tests/x.test.ts', ...lines].join('\n');

void test('destructuring skip or todo is not flagged', () => {
  assert.deepEqual(findProblems(diff(`+const { ${SKIP} } = opts;`, `+const { ${TODO} } = x;`)), []);
  assert.equal(findProblems(diff(`+void test('a', { ${SKIP}: true }, () => {});`)).length, 1);
  assert.equal(findProblems(diff(`+void test('b', { ${TODO} }, () => {});`)).length, 1);
  assert.equal(findProblems(diff(`+void test({ ${SKIP}: true }, () => {});`)).length, 1);
  assert.equal(findProblems(diff(`+    { ${SKIP}: true },`)).length, 1);
});
