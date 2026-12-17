import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// NODE_TEST_CONTEXT would make the child report to this runner instead of printing its results.
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const { DATABASE_URL_TEST: _db, AUDIT_TEST_GLOBAL_SETUP: _marker, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  return { ...rest, ...extra };
};

void test('domain-lock test runs against a throwaway Postgres when DATABASE_URL_TEST is not set', () => {
  assert.notEqual(process.getuid?.(), 0, 'initdb refuses to run as root: run as another user');
  for (const bin of ['initdb', 'pg_ctl']) {
    assert.equal(spawnSync('which', [bin]).status, 0, `${bin} is not on PATH: install Postgres`);
  }
  const res = spawnSync(
    'npx',
    ['tsx', '--test', '--test-global-setup=tests/global-setup.ts', 'tests/platform/prospect-domain-lock.test.ts'],
    // Empty, not unset: an unset one is read from web/.env.local, and the throwaway cluster would then not start.
    { encoding: 'utf8', env: env({ DATABASE_URL_TEST: '' }) },
  );
  const output = res.stdout + res.stderr;
  assert.equal(res.status, 0, output);
  assert.match(output, /\bpass 3\b/);
});

void test('the global setup of the test script loads under tsx before the test files', () => {
  const script: string = JSON.parse(readFileSync('package.json', 'utf8')).scripts.test;
  const glob = "'tests/**/*.test.ts'";
  assert.ok(script.includes(glob), script);
  const res = spawnSync(script.replace(glob, 'tests/fixtures/global-setup-marker.check.ts'), {
    shell: true,
    encoding: 'utf8',
    env: env({ DATABASE_URL_TEST: 'postgres://unused@localhost:1/unused', PATH: `node_modules/.bin:${process.env.PATH}` }),
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /\bpass 1\b/);
});
