import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

// NODE_TEST_CONTEXT would make the child report to this runner instead of printing its results.
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const { DATABASE_URL_TEST: _db, AUDIT_TEST_GLOBAL_SETUP: _marker, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  return { ...rest, ...extra };
};

const onPath = (bin: string): boolean =>
  (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir !== '' && existsSync(path.join(dir, bin)));

const missingPostgres = ['initdb', 'pg_ctl'].some((bin) => !onPath(bin));
const fallback =
  process.getuid?.() === 0
    ? /initdb refuses to run as root/
    : missingPostgres && /install Postgres \(initdb\/pg_ctl\) or set DATABASE_URL_TEST/;

void test('domain-lock test runs against a throwaway Postgres when DATABASE_URL_TEST is not set', () => {
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/run-tests.ts', 'tests/platform/prospect-domain-lock.test.ts'],
    {
      encoding: 'utf8',
      // Empty, not unset: an unset one is read from web/.env.local, and the throwaway cluster would then not start.
      env: env({ DATABASE_URL_TEST: '' }),
    },
  );
  const output = res.stdout + res.stderr;
  if (fallback) {
    // Without a cluster the domain-lock test fails, and the setup says why.
    assert.match(output, fallback);
    assert.notEqual(res.status, 0, output);
    return;
  }
  assert.equal(res.status, 0, output);
  assert.match(output, /\bpass 3\b/);
});
