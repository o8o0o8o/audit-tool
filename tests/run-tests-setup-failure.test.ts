import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const asRoot = process.getuid?.() === 0;

// The fake binaries are shell scripts.
const onWindows = process.platform === 'win32';

// globalSetup never runs initdb as root: it says so and starts nothing.
function assertRootFallback(output: string): void {
  assert.match(output, /initdb refuses to run as root/);
  assert.doesNotMatch(output, /initdb broke/);
}

function envWithFakePostgres(initdbExit: number): { env: NodeJS.ProcessEnv; binDir: string } {
  const binDir = mkdtempSync(path.join(os.tmpdir(), 'fake-pg-'));
  writeFileSync(path.join(binDir, 'initdb'), `#!/bin/sh\necho initdb broke >&2\nexit ${initdbExit}\n`, { mode: 0o755 });
  writeFileSync(path.join(binDir, 'pg_ctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { AUDIT_TEST_GLOBAL_SETUP: _marker, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  return { env: { ...rest, DATABASE_URL_TEST: '', PATH: `${binDir}${path.delimiter}${process.env.PATH}` }, binDir };
}

void test('setup failure message names the domain-lock test and DATABASE_URL_TEST', () => {
  if (onWindows) return;
  const { env, binDir } = envWithFakePostgres(1);
  try {
    const res = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/run-tests.ts', 'tests/fixtures/global-setup-marker.check.ts'],
      { encoding: 'utf8', env },
    );
    if (asRoot) return assertRootFallback(res.stdout);
    assert.match(res.stdout, /prospect-domain-lock\.test\.ts will fail/);
    assert.match(res.stdout, /DATABASE_URL_TEST/);
    assert.doesNotMatch(res.stdout, /will skip/);
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});

void test('global setup adds no signal handlers', () => {
  if (onWindows) return;
  const { env, binDir } = envWithFakePostgres(0);
  const script = `
    const { globalSetup, globalTeardown } = require('./tests/global-setup');
    globalSetup().then(() => {
      const counts = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
      globalTeardown();
      console.log(JSON.stringify({ counts, url: Boolean(process.env.DATABASE_URL_TEST) }));
    });
  `;
  try {
    const res = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').pop()!);
    if (asRoot) {
      assertRootFallback(res.stdout);
      assert.equal(out.url, false);
      return;
    }
    assert.ok(out.url, 'the fake cluster did not start, so nothing was checked');
    assert.deepEqual(out.counts, [0, 0, 0]);
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});
