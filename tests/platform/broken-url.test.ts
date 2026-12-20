/** A site that cannot exist is refused when it is submitted, before any audit row is written. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, SKIP_DB, type TestDb } from './db-harness';
import { SECRET } from './helpers';
import { audits, rateEvents } from '../../web/db/schema';
import { startAudit } from '../../web/lib/core/audits';
import { CoreError } from '../../web/lib/core/errors';
import { internalPrincipal } from '../../web/lib/core/principal';
import { startPublicScan } from '../../web/lib/core/public';

let t: TestDb;
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => t?.close());
beforeEach(async () => {
  if (SKIP_DB) return;
  await t.db.delete(audits);
  await t.db.delete(rateEvents);
});

const notFound = (err: unknown) =>
  err instanceof CoreError && err.code === 'invalid_input' && /could not be found/.test(err.message);
const enotfound = async () => {
  throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
};
const resolves = async () => ({ address: '203.0.113.10', family: 4 });

let ip = 0;
const internal = (url: string, lookupHost: (host: string) => Promise<unknown>) =>
  startAudit(t.db, internalPrincipal(), { url, mode: 'quick' }, { lookupHost });
const publicScan = (url: string, lookupHost: (host: string) => Promise<unknown>) =>
  startPublicScan(
    t.db,
    { url, mode: 'quick', token: 'tok' },
    { ip: `198.51.100.${++ip}`, botCheck: async () => true, ipSecret: SECRET, lookupHost },
  );

const auditCount = async () => (await t.db.select().from(audits)).length;

void test(
  'no public suffix: https://bejamas is refused by the form and the public site',
  { skip: SKIP_DB },
  async () => {
    await assert.rejects(internal('https://bejamas', resolves), notFound);
    await assert.rejects(publicScan('https://bejamas', resolves), notFound);
    assert.equal(await auditCount(), 0);
  },
);

void test(
  'dns not found: a host with no DNS record is refused; localhost still runs in local mode',
  { skip: SKIP_DB },
  async () => {
    await assert.rejects(internal('https://no-such-host-xyz.example', enotfound), notFound);
    await assert.rejects(publicScan('https://no-such-host-xyz.example', enotfound), notFound);
    assert.equal(await auditCount(), 0);

    const mode = process.env.PLATFORM_MODE;
    process.env.PLATFORM_MODE = 'local';
    try {
      const res = await internal('http://localhost:4010', enotfound);
      assert.equal(res.reused, null);
    } finally {
      process.env.PLATFORM_MODE = mode;
    }
  },
);

void test('reserved test names start without DNS when no lookup is passed', { skip: SKIP_DB }, async () => {
  const res = await startAudit(t.db, internalPrincipal(), { url: 'https://fixture.example', mode: 'quick' });
  assert.equal(res.reused, null);
});

void test('blocked host starts: a site that refuses bots is never refused at submit', { skip: SKIP_DB }, async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('submit must not fetch the site');
  }) as typeof fetch;
  try {
    const res = await internal('https://blocked-site.example', resolves);
    assert.equal(res.reused, null);
    const pub = await publicScan('https://other-blocked.example', resolves);
    assert.equal(pub.reused, false);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(await auditCount(), 2);
});
