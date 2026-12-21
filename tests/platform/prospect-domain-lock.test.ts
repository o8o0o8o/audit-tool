import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, eq, testDatabaseUrl, type TestDb } from './db-harness';
import { tryStartLocalPostgres, type LocalPostgres } from './local-postgres';
import { createTestDb as createTestDbAt } from '../../web/db/test-db';
import { prospects } from '../../web/db/schema';
import { CoreError } from '../../web/lib/core/errors';
import { patchProspect, upsertProspect } from '../../web/lib/core/prospects';
import type { Principal } from '../../web/lib/core/principal';

// It is the only proof of the lock, so without DATABASE_URL_TEST it starts a throwaway Postgres of its own,
// and skips only when none can be found or started; a failure after the start still fails.
let t: TestDb | undefined;
let local: LocalPostgres | undefined;
let skipReason: string | undefined;

before(async () => {
  if (testDatabaseUrl()) {
    t = await createTestDb();
    return;
  }
  const started = tryStartLocalPostgres();
  if ('skipReason' in started) {
    skipReason = started.skipReason;
    return;
  }
  local = started.local;
  try {
    t = await createTestDbAt(local.url);
  } catch (e) {
    throw new Error(`could not connect to or migrate the local Postgres from ${local.binDir}`, { cause: e });
  }
});
after(async () => {
  try {
    await t?.close();
  } finally {
    local?.stop();
  }
});

const internal: Principal = { kind: 'internal', label: 'internal' };
const code = (c: string) => (e: unknown) => e instanceof CoreError && e.code === c;

function db(): TestDb {
  if (!t) throw new Error('no test database');
  return t;
}

async function waitForAdvisoryWaiter(): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await db().pool.query<{ n: number }>(
      "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted",
    );
    if (rows[0]!.n > 0) return;
    if (Date.now() > deadline) throw new Error('the write never waited on the domain lock');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Holds the domain lock, starts `write`, and marks the sibling row only once `write` waits on the lock. */
async function markSiblingWhileWaiting(domain: string, siblingWebsite: string, write: () => Promise<unknown>) {
  const conn = await db().pool.connect();
  try {
    await conn.query('begin');
    await conn.query('select pg_advisory_xact_lock(hashtext($1))', [`prospect-domain:${domain}`]);
    const pending = write();
    pending.catch(() => {});
    await waitForAdvisoryWaiter();
    await conn.query("update prospects set do_not_contact = true, stage = 'do_not_contact' where website = $1", [
      siblingWebsite,
    ]);
    await conn.query('commit');
    return pending;
  } finally {
    conn.release();
  }
}

async function seed() {
  const domain = `lock-${randomUUID().slice(0, 8)}.com`;
  await upsertProspect(db().db, internal, { company: 'A', website: `www.${domain}`, stage: 'new' });
  await upsertProspect(db().db, internal, { company: 'A shop', website: `shop.${domain}`, stage: 'new' });
  return domain;
}

void test('the domain lock test runs against a database', (c) => {
  if (skipReason) return c.skip(skipReason);
  db();
});

void test('a sibling mark committed while a patch waits makes the patch refuse', async (c) => {
  if (skipReason) return c.skip(skipReason);
  const domain = await seed();
  const [row] = await db()
    .db.select()
    .from(prospects)
    .where(eq(prospects.website, `www.${domain}`));
  await assert.rejects(
    markSiblingWhileWaiting(domain, `shop.${domain}`, () =>
      patchProspect(db().db, internal, row!.id, { stage: 'selected' }),
    ),
    code('do_not_contact'),
  );
});

void test('a sibling mark committed while an upsert waits makes the upsert refuse', async (c) => {
  if (skipReason) return c.skip(skipReason);
  const domain = await seed();
  await assert.rejects(
    markSiblingWhileWaiting(domain, `shop.${domain}`, () =>
      upsertProspect(db().db, internal, { company: 'A', website: `www.${domain}`, stage: 'selected' }),
    ),
    code('do_not_contact'),
  );
});
