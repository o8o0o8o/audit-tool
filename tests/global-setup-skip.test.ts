import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A PATH holding only node: node's own folder may also hold initdb (Homebrew).
const binDir = mkdtempSync(path.join(os.tmpdir(), 'node-only-'));
symlinkSync(process.execPath, path.join(binDir, 'node'));

void test('without initdb on PATH the global setup skips the throwaway Postgres with a reason', () => {
  const { DATABASE_URL_TEST: _db, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  const script = `require(${JSON.stringify(path.resolve('tests/global-setup.ts'))})
  .globalSetup()
  .then(() => console.log('DATABASE_URL_TEST=' + process.env.DATABASE_URL_TEST));`;
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--eval', script], {
    encoding: 'utf8',
    // Empty, not unset: an unset one is read from web/.env.local.
    env: { ...rest, DATABASE_URL_TEST: '', PATH: binDir },
  });
  const output = res.stdout + res.stderr;
  assert.equal(res.status, 0, output);
  assert.match(res.stdout, /install Postgres \(initdb\/pg_ctl\) or set DATABASE_URL_TEST/);
  assert.match(res.stdout, /^DATABASE_URL_TEST=$/m);
});

void test('without initdb on PATH the throwaway-Postgres domain-lock test skips with a reason', () => {
  const { NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  const res = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-reporter=tap',
      '--test-name-pattern',
      'domain-lock',
      'tests/global-setup.test.ts',
    ],
    {
      encoding: 'utf8',
      env: { ...rest, DATABASE_URL_TEST: '', PATH: binDir },
    },
  );
  const output = res.stdout + res.stderr;
  assert.equal(res.status, 0, output);
  assert.match(output, /# SKIP initdb is not on PATH: install Postgres/);
  assert.match(output, /^# skipped 1$/m);
  assert.match(output, /^# fail 0$/m);
});
