import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const setupModule = JSON.stringify(path.resolve('tests/global-setup.ts'));

function runSetup(binDir: string, beforeSetup = ''): { stdout: string; output: string; status: number | null } {
  const { DATABASE_URL_TEST: _db, AUDIT_TEST_GLOBAL_SETUP: _marker, NODE_TEST_CONTEXT: _ctx, ...rest } = process.env;
  const script = `${beforeSetup}
    require(${setupModule}).globalSetup().then(
      () => console.log('DATABASE_URL_TEST=' + process.env.DATABASE_URL_TEST),
      (err) => console.log('REJECTED ' + err.message),
    );`;
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--eval', script], {
    encoding: 'utf8',
    // Empty, not unset: an unset one is read from web/.env.local.
    env: { ...rest, DATABASE_URL_TEST: '', PATH: binDir, TMPDIR: binDir },
  });
  return { stdout: res.stdout, output: res.stdout + res.stderr, status: res.status };
}

// A folder holding only node and `which`, plus the given shell scripts. node's own folder may also hold initdb (Homebrew).
function binDirWith(scripts: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pg-fallback-'));
  symlinkSync(process.execPath, path.join(dir, 'node'));
  const which = ['/usr/bin/which', '/bin/which'].find(existsSync);
  if (which) symlinkSync(which, path.join(dir, 'which'));
  for (const [name, body] of Object.entries(scripts))
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return dir;
}

void test('without initdb/pg_ctl the setup says to install Postgres and leaves DATABASE_URL_TEST empty', () => {
  const binDir = binDirWith({});
  try {
    const res = runSetup(binDir);
    assert.equal(res.status, 0, res.output);
    assert.match(res.stdout, /install Postgres \(initdb\/pg_ctl\) or set DATABASE_URL_TEST/);
    assert.match(res.stdout, /^DATABASE_URL_TEST=$/m);
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});

void test('as root the setup says initdb refuses to run and leaves DATABASE_URL_TEST empty', () => {
  const binDir = binDirWith({ initdb: 'echo initdb ran; exit 1', pg_ctl: 'exit 1' });
  try {
    const res = runSetup(binDir, 'process.getuid = () => 0;');
    assert.equal(res.status, 0, res.output);
    assert.match(res.stdout, /initdb refuses to run as root/);
    assert.doesNotMatch(res.output, /initdb ran/);
    assert.match(res.stdout, /^DATABASE_URL_TEST=$/m);
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});

void test('a Postgres that fails to start rejects the setup and removes its data folder', () => {
  const binDir = binDirWith({ initdb: 'exit 0', pg_ctl: 'echo shmget failed >&2; exit 1' });
  try {
    const res = runSetup(binDir, 'process.getuid = () => 1000;');
    assert.equal(res.status, 0, res.output);
    assert.match(res.stdout, /REJECTED pg_ctl start failed: shmget failed/);
    assert.deepEqual(
      readdirSync(binDir).filter((name) => name.startsWith('pgt-')),
      [],
    );
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});
