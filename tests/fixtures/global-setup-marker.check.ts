import { test } from 'node:test';
import assert from 'node:assert/strict';

void test('the global setup ran before this file', () => {
  assert.equal(process.env.AUDIT_TEST_GLOBAL_SETUP, '1');
});
