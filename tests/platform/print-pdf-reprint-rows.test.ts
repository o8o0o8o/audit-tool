/**
 * A client PDF reprint uploads to the key of the stored one; the stored row goes, so the run page
 * lists one PDF and retention never deletes the file the newest row points to.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, createTestDb, eq, SKIP_DB, sql, type TestDb } from './db-harness';
import { tempStore } from './helpers';
import { artifacts, audits, jobs } from '../../web/db/schema';
import { finishJob } from '../../web/lib/core/jobs';
import { findArtifactByKind } from '../../web/lib/core/reports';
import { runRetention } from '../../web/lib/core/retention';
import { findOrCreateSite } from '../../web/lib/core/sites';
import { reportStatus } from '../../web/lib/core/worker';

let t: TestDb;
const files = tempStore();
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
  files.cleanup();
});

const DAY = 86400_000;
const printedAt = new Date('2026-06-01T10:00:00Z');
const at = (days: number) => new Date(printedAt.getTime() + days * DAY);
const sha = (c: string) => c.repeat(64);

/** A succeeded audit whose run uploaded the client PDF, as a worker reports it. */
async function auditWithRunPdf(): Promise<{ id: string; key: string }> {
  const site = await findOrCreateSite(t.db, `p${randomUUID().slice(0, 8)}.example`);
  const id = randomUUID();
  await t.db.insert(audits).values({
    id,
    siteId: site.id,
    mode: 'full',
    targetUrl: `https://${site.host}`,
    profile: 'standard',
    profileHash: id,
    comparableKey: 'k',
    status: 'running',
    source: 'api',
    currentAttempt: 1,
  });
  const key = `audits/${id}/1/audit-report.print.pdf`;
  await files.store.put(key, new TextEncoder().encode('%PDF-run'));
  const artifact = { kind: 'report_print_pdf', key, bytes: 8, sha256: sha('a') };
  await reportStatus(t.db, { auditId: id, attempt: 1 }, { status: 'succeeded', artifacts: [artifact] }, {}, printedAt);
  return { id, key };
}

async function reprint(id: string, key: string, now: Date, hash: string) {
  const [job] = await t.db
    .insert(jobs)
    .values({ type: 'render-pdf', auditId: id, kind: 'report_print_pdf', status: 'running', tries: 1 })
    .returning({ id: jobs.id });
  await files.store.put(key, new TextEncoder().encode(`%PDF-${hash}`));
  const session = { jobId: job!.id, auditId: id, attempt: 1, kind: 'report_print_pdf' as const };
  await finishJob(t.db, session, { status: 'done', artifact: { key, bytes: 6, sha256: sha(hash) } }, {}, now);
}

const liveRows = (id: string) =>
  t.db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.auditId, id), eq(artifacts.kind, 'report_print_pdf'), sql`${artifacts.deletedAt} is null`));

void test('reprint leaves one live row', { skip: SKIP_DB }, async () => {
  const { id, key } = await auditWithRunPdf();
  await reprint(id, key, at(10), 'b');
  await reprint(id, key, at(20), 'c');
  const live = await liveRows(id);
  assert.equal(live.length, 1);
  assert.equal(live[0]!.sha256, sha('c'));
  assert.equal(live[0]!.createdAt.getTime(), at(20).getTime());
  const all = await t.db.select().from(artifacts).where(eq(artifacts.auditId, id));
  assert.equal(all.length, 3);
});

void test('retention keeps the reprinted file', { skip: SKIP_DB }, async () => {
  const { id, key } = await auditWithRunPdf();
  await reprint(id, key, at(10), 'b');
  // Past the run upload's 180-day expiry, before the reprint's.
  await runRetention(t.db, files.store, at(185));
  assert.ok(await files.store.get(key), 'the reprinted file is still stored');
  const newest = await findArtifactByKind(t.db, id, 'report_print_pdf');
  assert.equal(newest?.sha256, sha('b'));
  assert.equal(newest?.blobKey, key);
});

void test('retention keeps a file another live row still points to', { skip: SKIP_DB }, async () => {
  const { id, key } = await auditWithRunPdf();
  await t.db.insert(artifacts).values({
    auditId: id,
    kind: 'report_print_pdf',
    blobKey: key,
    bytes: 6,
    sha256: sha('d'),
    createdAt: at(10),
    expiresAt: at(400),
  });
  await runRetention(t.db, files.store, at(185));
  assert.ok(await files.store.get(key), 'the file the newer row points to is still stored');
  const live = await liveRows(id);
  assert.equal(live.length, 1);
  assert.equal(live[0]!.sha256, sha('d'));
});
