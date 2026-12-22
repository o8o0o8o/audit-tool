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
  assert.equal(res.status, 0, output);
  if (fallback) {
    // The setup says why it started no cluster; the domain-lock test then starts its own Postgres or skips.
    assert.match(output, fallback);
    return;
  }
  assert.match(output, /\bpass 3\b/);
});

void test('a DATABASE_URL_TEST on this machine that nothing answers falls back to a throwaway Postgres', () => {
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/run-tests.ts', 'tests/platform/sites.test.ts'],
    // Port 1 is reserved, so nothing listens there.
    { encoding: 'utf8', env: env({ DATABASE_URL_TEST: 'postgres://audit:audit@localhost:1/audit_test' }) },
  );
  const output = res.stdout + res.stderr;
  assert.match(output, /DATABASE_URL_TEST takes no login/);
  if (fallback) {
    assert.match(output, fallback);
    return;
  }
  assert.equal(res.status, 0, output);
  assert.match(output, /\bfail 0\b/);
  assert.match(output, /\bskipped 0\b/);
});
