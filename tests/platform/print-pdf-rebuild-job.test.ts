/**
 * An audit with no print report (run before it shipped) but with its raw archive: the client PDF can
 * be requested, its job carries the archive and the audit's report settings, and the print report the
 * job rebuilt is stored next to the PDF.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, createTestDb, SKIP_DB, eq, sql, type TestDb } from './db-harness';
import { tempStore } from './helpers';
import { loadedAuditWithPrintReport } from './fixture-audit';
import { artifacts, audits, jobs } from '../../web/db/schema';
import { finishJob, RAW_ARCHIVE_PATH, registerJob, requestPdf } from '../../web/lib/core/jobs';
import type { Principal } from '../../web/lib/core/principal';

let t: TestDb;
const files = tempStore();
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
  files.cleanup();
});

const internal: Principal = { kind: 'internal', label: 'internal' };
const identity = { verify: async () => ({ runId: '1', runAttempt: 1 }) };
const live = (id: string, kind: string) =>
  t.db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.auditId, id), eq(artifacts.kind, kind), sql`${artifacts.deletedAt} is null`));

void test('an audit without a print report gets one rebuilt from its raw archive', { skip: SKIP_DB }, async () => {
  const id = await loadedAuditWithPrintReport(t.db, files.store, 'rebuild-job.example');
  // As an audit from before the print report: none stored, the raw archive kept.
  await t.db.delete(artifacts).where(and(eq(artifacts.auditId, id), eq(artifacts.kind, 'report_print_html')));
  const archiveKey = `audits/${id}/1/model/raw-archive.tar.gz`;
  await t.db
    .insert(artifacts)
    .values({ auditId: id, kind: 'raw_archive', blobKey: archiveKey, bytes: 1, sha256: 'a'.repeat(64) });
  await t.db
    .update(audits)
    .set({ status: 'succeeded', options: { preset: 'sales' } })
    .where(eq(audits.id, id));

  const queued = await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' }, () => false);
  assert.equal(queued.status, 'queued');

  const nonce = randomUUID();
  await t.db
    .update(jobs)
    .set({ status: 'dispatched', dispatchNonce: nonce, tries: 1 })
    .where(eq(jobs.id, queued.job_id!));
  const reg = await registerJob(t.db, identity, 'tok', { job_id: queued.job_id, attempt: 1, nonce });
  assert.deepEqual(reg.job.regenerate, { preset: 'sales', sections: [] });
  assert.deepEqual(
    reg.job.files.filter((f) => f.kind === 'raw_archive'),
    [{ key: archiveKey, kind: 'raw_archive', path: RAW_ARCHIVE_PATH }],
  );

  const session = { jobId: reg.job.job_id, auditId: id, attempt: 1, kind: 'report_print_pdf' as const };
  const art = (name: string) => ({ key: `audits/${id}/1/${name}`, bytes: 10, sha256: 'b'.repeat(64) });
  await assert.rejects(
    finishJob(t.db, session, {
      status: 'done',
      artifact: art('audit-report.print.pdf'),
      source: { ...art('x'), key: `audits/${randomUUID()}/1/x` },
    }),
    { code: 'invalid_input' },
  );
  await finishJob(t.db, session, {
    status: 'done',
    artifact: art('audit-report.print.pdf'),
    source: art('audit-report.print.html'),
  });
  assert.deepEqual(
    (await live(id, 'report_print_html')).map((r) => r.blobKey),
    [`audits/${id}/1/audit-report.print.html`],
  );
  assert.equal((await live(id, 'report_print_pdf')).length, 1);
});

void test('a PDF job other than the client PDF cannot send a rebuilt source', { skip: SKIP_DB }, async () => {
  const session = { jobId: randomUUID(), auditId: randomUUID(), attempt: 1, kind: 'pdf' as const };
  const a = { key: `audits/${session.auditId}/1/a`, bytes: 1, sha256: 'c'.repeat(64) };
  await assert.rejects(finishJob(t.db, session, { status: 'done', artifact: a, source: a }), { code: 'invalid_input' });
});
