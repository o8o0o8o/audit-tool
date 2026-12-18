import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildChildArgs, splitArgs } from '../scripts/run-tests';

const NODE_24_ONLY = /--test-global-setup|--test-isolation/;

void test('no Node 24-only test flag in the test script or the wrapper', () => {
  assert.doesNotMatch(JSON.parse(readFileSync('package.json', 'utf8')).scripts.test, NODE_24_ONLY);
  assert.doesNotMatch(readFileSync('scripts/run-tests.ts', 'utf8'), NODE_24_ONLY);
});

void test('the wrapper spawns tsx --test with the given flags and files only', () => {
  const [cli, ...rest] = buildChildArgs(['--test-only'], ['tests/a.test.ts']);
  assert.match(cli, /node_modules\/tsx\/dist\/cli\.mjs$/);
  assert.deepEqual(rest, ['--test', '--test-only', 'tests/a.test.ts']);
});

void test('arguments starting with - are flags, the rest are patterns, default glob when none', () => {
  assert.deepEqual(splitArgs(['--test-name-pattern=x', '--test-only']), {
    flags: ['--test-name-pattern=x', '--test-only'],
    patterns: ['tests/**/*.test.ts'],
  });
  assert.deepEqual(splitArgs(['tests/a.test.ts', '--test-reporter=tap']), {
    flags: ['--test-reporter=tap'],
    patterns: ['tests/a.test.ts'],
  });
});
