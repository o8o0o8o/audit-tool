import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tryStartLocalPostgres } from './local-postgres';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pg-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test('a missing Postgres gives a skip reason', (t) => {
  const r = tryStartLocalPostgres([tempDir(t)]);
  assert.ok('skipReason' in r);
  assert.match(r.skipReason, /initdb and pg_ctl not found/);
});

void test('a failed start leaves no temp dir', (t) => {
  const bin = tempDir(t);
  const fake = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\nexit 1\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  fake('initdb', 'mkdir -p "$2" && touch "$2/PG_VERSION"\necho "could not create shared memory segment" >&2');
  fake('pg_ctl', '');
  const name = `pgt-test-${randomUUID().slice(0, 8)}-`;

  const r = tryStartLocalPostgres([bin], path.join('/tmp', name));
  assert.ok('skipReason' in r);
  assert.match(r.skipReason, /shared memory/);
  assert.deepEqual(
    readdirSync('/tmp').filter((f) => f.startsWith(name)),
    [],
  );
});
