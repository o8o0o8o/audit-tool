import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandPatterns } from '../scripts/run-tests';

void test('leading ./ glob expands', () => {
  assert.ok(expandPatterns(['./tests/**/check-test-diff.test.ts']).includes('tests/check-test-diff.test.ts'));
});
