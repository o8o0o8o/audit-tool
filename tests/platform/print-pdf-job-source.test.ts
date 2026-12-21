/**
 * A print report PDF job prints the print report of the current render when the app can render
 * one, and the stored one when it cannot; the job info names files by key, never carries HTML.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, createTestDb, SKIP_DB, eq, type TestDb } from './db-harness';
import { tempStore } from './helpers';
import { loadedAuditWithPrintReport } from './fixture-audit';
import { auditDocuments, auditRunData, audits, jobs, scores } from '../../web/db/schema';
import { jobFile, registerJob } from '../../web/lib/core/jobs';
import { renderPrintReportHtml } from '../../web/lib/core/render-report';

let t: TestDb;
const files = tempStore();
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
  files.cleanup();
});

const identity = { verify: async () => ({ runId: '1', runAttempt: 1 }) };

async function register(auditId: string, withFiles: boolean) {
  const nonce = randomUUID();
  const [job] = await t.db
    .insert(jobs)
    .values({
      type: 'render-pdf',
      auditId,
      kind: 'report_print_pdf',
      status: 'dispatched',
      dispatchNonce: nonce,
      tries: 1,
    })
    .returning();
  const body = { job_id: job!.id, attempt: 1, nonce };
  return registerJob(t.db, identity, 'tok', body, withFiles ? files.store : undefined);
}

void test('a print report PDF job prints the fresh render, else the stored file', { skip: SKIP_DB }, async () => {
  const id = await loadedAuditWithPrintReport(t.db, files.store, 'pdfjob.example');
  const [audit] = await t.db.select().from(audits).where(eq(audits.id, id));
  const earlier = randomUUID();
  await t.db.insert(audits).values({
    ...audit!,
    id: earlier,
    status: 'succeeded',
    finishedAt: new Date(audit!.finishedAt!.getTime() - 86_400_000),
  });
  await t.db.insert(auditDocuments).values({ auditId: earlier, modelVersion: '1', bytes: 0, document: {} });
  await t.db.insert(scores).values({ auditId: earlier, category: 'overall', score: 40 });

  const fresh = await register(id, true);
  const source = fresh.job.files.filter((f) => f.kind === 'report_print_html');
  assert.equal(source.length, 1);
  // The stored PDF is served to every report link, so its source is the public view: no History.
  const html = await new Response((await files.store.get(source[0]!.key))!.body).text();
  assert.ok(!html.includes('id="history"'), 'the PDF source has no History');
  assert.match(source[0]!.key, new RegExp(`^renders/${id}/.+\\.print\\.html$`));
  assert.equal((source[0] as { path?: string }).path, 'audit-report.print.html');
  assert.ok(!JSON.stringify(fresh.job).includes('<html'), 'no HTML in the job info');

  const session = { jobId: fresh.job.job_id, auditId: id, attempt: 1, kind: 'report_print_pdf' as const };
  assert.ok(await jobFile({ files: files.store }, session, source[0]!.key));
  const other = { ...session, auditId: randomUUID() };
  await assert.rejects(jobFile({ files: files.store }, other, source[0]!.key), { code: 'forbidden' });
  const escape = `renders/${id}/../../audits/${other.auditId}/1/audit-report.print.html`;
  await assert.rejects(jobFile({ files: files.store }, session, escape), { code: 'forbidden' });

  // One active job per audit and kind: the first one ends before the second is registered.
  await t.db.update(jobs).set({ status: 'done' }).where(eq(jobs.id, fresh.job.job_id));
  // Without its run data the audit cannot be rendered again: the job falls back to the stored file.
  await t.db.delete(auditRunData).where(and(eq(auditRunData.auditId, id), eq(auditRunData.name, 'manifest')));
  assert.equal(await renderPrintReportHtml(t.db, files.store, id, { internal: true }), null);
  const stored = await register(id, true);
  assert.deepEqual(
    stored.job.files.filter((f) => f.kind === 'report_print_html').map((f) => f.key),
    [`audits/${id}/1/audit-report.print.html`],
  );
});
