/** A public scan's report has no History, and public scans are in no other audit's History. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, eq, SKIP_DB, type TestDb } from './db-harness';
import { audits } from '../../web/db/schema';
import { auditHistory, auditHistoryIds, renderCacheKey } from '../../web/lib/core/render-report';
import { storedReportHtml } from '../../web/lib/core/report-history';
import { findOrCreateSite } from '../../web/lib/core/sites';
import { tempStore } from './helpers';
import { day, historySite, STORED_REPORT } from './history-fixture';

let t: TestDb;
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
const files = tempStore();
after(async () => {
  await t?.close();
  files.cleanup();
});

void test(
  'history: none for a public scan, and public scans are left out of the others',
  { skip: SKIP_DB },
  async () => {
    const site = await findOrCreateSite(t.db, `h${randomUUID().slice(0, 8)}.example`);
    const add = async (source: string, day: number) => {
      const id = randomUUID();
      await t.db.insert(audits).values({
        id,
        siteId: site.id,
        mode: 'quick',
        targetUrl: `https://${site.host}`,
        profile: 'standard',
        profileHash: id,
        comparableKey: 'same',
        status: 'succeeded',
        source,
        currentAttempt: 1,
        finishedAt: new Date(Date.UTC(2026, 0, day)),
      });
      return (await t.db.select().from(audits).where(eq(audits.id, id)))[0]!;
    };
    const internal1 = await add('internal', 1);
    const public1 = await add('public', 2);
    const api1 = await add('api', 3);
    const public2 = await add('public', 4);
    const internal2 = await add('internal', 5);

    assert.deepEqual(await auditHistoryIds(t.db, public2), []);
    assert.deepEqual(await auditHistory(t.db, public2), []);
    assert.deepEqual((await auditHistoryIds(t.db, internal2)).sort(), [internal1.id, api1.id].sort());
    assert.ok(!(await auditHistoryIds(t.db, internal2)).includes(public1.id));
  },
);

void test('public token view gets no history', { skip: SKIP_DB }, async () => {
  const add = await historySite(t, files.store);
  await add(day(1));
  const current = await add(day(2));
  assert.equal((await auditHistory(t.db, current, { storedScores: true })).length, 1);
  assert.equal(await storedReportHtml(t.db, files.store, current.id, { internal: false }), STORED_REPORT);
  assert.match(renderCacheKey(current.id, 'v', 0, 0, false, false), /-i0-p0\.html$/);
});

void test('internal view still excludes public scans', { skip: SKIP_DB }, async () => {
  const add = await historySite(t, files.store);
  await add(day(1));
  await add(day(2), { source: 'public' });
  const current = await add(day(3));
  const html = await storedReportHtml(t.db, files.store, current.id, { internal: true });
  assert.ok(html?.includes('2026-01-01'));
  assert.ok(!html?.includes('2026-01-02'), 'a public scan is never a History row');
});
