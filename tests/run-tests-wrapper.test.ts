import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const testScript = (): string => JSON.parse(readFileSync('package.json', 'utf8')).scripts.test;

void test('the test script runs the wrapper, not the Node 24 global-setup flag', () => {
  const script = testScript();
  assert.doesNotMatch(script, /--test-global-setup/);
  assert.match(script, /^tsx scripts\/run-tests\.ts\b/);
});

void test('a file argument that matches nothing fails without running tests', () => {
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-tests.ts', 'tests/no-such-file.test.ts'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /no test files match tests\/no-such-file\.test\.ts/);
});

void test('the wrapper runs the global setup before the test files', () => {
  const { AUDIT_TEST_GLOBAL_SETUP: _marker, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  const env = { ...rest, DATABASE_URL_TEST: 'postgres://unused@localhost:1/unused' };
  const fixture = 'tests/fixtures/global-setup-marker.check.ts';
  const wrapped = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-tests.ts', fixture], {
    encoding: 'utf8',
    env,
  });
  assert.equal(wrapped.status, 0, wrapped.stdout + wrapped.stderr);
  assert.match(wrapped.stdout, /\bpass 1\b/);
  assert.match(wrapped.stdout, /\bfail 0\b/);

  const bare = spawnSync(process.execPath, ['--import', 'tsx', '--test', fixture], { encoding: 'utf8', env });
  assert.notEqual(bare.status, 0, 'the marker is set without the global setup');
  assert.match(bare.stdout, /\bfail 1\b/);
});

void test('node test-runner flags reach tsx --test instead of being read as files', () => {
  const { AUDIT_TEST_GLOBAL_SETUP: _marker, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  const env = { ...rest, DATABASE_URL_TEST: 'postgres://unused@localhost:1/unused' };
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/run-tests.ts', '--test-reporter=tap', 'tests/fixtures/global-setup-marker.check.ts'],
    { encoding: 'utf8', env },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.doesNotMatch(res.stderr, /no test files match/);
  assert.match(res.stdout, /^TAP version 13$/m);
});
