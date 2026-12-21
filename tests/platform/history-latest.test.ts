/** A report's History and a site's score trend hold the latest audits once there are more than the limit. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, eq, SKIP_DB, type TestDb } from './db-harness';
import { drizzle } from '../../web/node_modules/drizzle-orm/pg-proxy';
import type { Db } from '../../web/db/client';
import * as schema from '../../web/db/schema';
import { auditDocuments, audits, scores } from '../../web/db/schema';
import { auditHistory, auditHistoryIds, renderScriptArgs } from '../../web/lib/core/render-report';
import { scoringVersion } from '../../web/lib/core/rescore';
import { getSite } from '../../web/lib/core/results';
import { internalPrincipal } from '../../web/lib/core/principal';
import { findOrCreateSite } from '../../web/lib/core/sites';

let t: TestDb;
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => t?.close());

async function seeder() {
  const site = await findOrCreateSite(t.db, `l${randomUUID().slice(0, 8)}.example`);
  const version = scoringVersion();
  return async (finishedAt: Date | null, source = 'internal') => {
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
      finishedAt,
      scoringVersion: version,
    });
    await t.db
      .insert(auditDocuments)
      .values({ auditId: id, modelVersion: '1', bytes: 0, document: { counts: { total: 0, bySeverity: {} } } });
    await t.db.insert(scores).values({ auditId: id, category: 'overall', score: 50 });
    return (await t.db.select().from(audits).where(eq(audits.id, id)))[0]!;
  };
}

void test('history ids: ordered newest first before the limit, no database needed', async () => {
  const queries: string[] = [];
  const db = drizzle(
    async (query) => {
      queries.push(query);
      return { rows: [] };
    },
    { schema },
  ) as unknown as Db;
  const current = { id: randomUUID(), siteId: randomUUID(), comparableKey: 'same', finishedAt: day(50) };
  await auditHistoryIds(db, current as Parameters<typeof auditHistoryIds>[1]);
  assert.match(queries[0]!, /order by "audits"\."finished_at" desc, "audits"\."id" desc limit \$\d+$/);
});

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000);

void test('history: the newest 30 earlier audits, oldest first, public scans left out', { skip: SKIP_DB }, async () => {
  const add = await seeder();
  const earlier = [];
  for (let i = 0; i < 32; i++) earlier.push(await add(day(i)));
  await add(day(40), 'public');
  const current = await add(day(50));

  const expected = earlier.slice(2);
  assert.deepEqual(
    (await auditHistory(t.db, current)).map((h) => h.date),
    expected.map((a) => a.finishedAt!.toISOString()),
  );
  assert.deepEqual((await auditHistoryIds(t.db, current)).sort(), expected.map((a) => a.id).sort());
});

void test('trend: the newest 50 audits, oldest first, none without a finish time', { skip: SKIP_DB }, async () => {
  const add = await seeder();
  const all = [];
  for (let i = 0; i < 52; i++) all.push(await add(day(i)));
  await add(null);

  const site = await getSite(t.db, internalPrincipal(), { audit_id: all.at(-1)!.id });
  assert.deepEqual(
    site.score_trend.map((s) => s.audit_id),
    all.slice(2).map((a) => a.id),
  );
});

void test('fallback history reads stored scoring version', { skip: SKIP_DB }, async () => {
  const add = await seeder();
  const earlier = [];
  for (let i = 0; i < 31; i++) earlier.push(await add(day(i)));
  const current = await add(day(50));

  const history = await auditHistory(t.db, current, { storedScores: true });
  assert.deepEqual(
    history.map((h) => h.date),
    earlier.slice(1).map((a) => a.finishedAt!.toISOString()),
  );
  assert.ok(history.every((h) => h.scoringVersion === current.scoringVersion && !h.scoredWithCurrentRules));
});

void test('internal render args carry --with-history', () => {
  const files = { runDir: '/run', out: '/out.html', historyFile: '/h.json' };
  assert.ok(renderScriptArgs('/root', files, {}, true, true).includes('--with-history'));
  assert.ok(!renderScriptArgs('/root', files, {}, true).includes('--with-history'));
});
