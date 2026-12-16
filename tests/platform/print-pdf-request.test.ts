/**
 * The client PDF is printed again on every request, so a rescore reaches it; other PDFs are made once.
 * A reprint that cannot render a fresh print report fails and leaves the stored PDF in place.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, createTestDb, SKIP_DB, eq, type TestDb } from './db-harness';
import { tempStore } from './helpers';
import { loadedAuditWithPrintReport } from './fixture-audit';
import { artifacts, auditRunData, jobs } from '../../web/db/schema';
import { registerJob, requestPdf } from '../../web/lib/core/jobs';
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
const canRender = () => true;
const cannotRender = () => false;
const identity = { verify: async () => ({ runId: '1', runAttempt: 1 }) };

async function auditWithStoredPdfs(domain: string): Promise<string> {
  const id = await loadedAuditWithPrintReport(t.db, files.store, domain);
  const row = (kind: string) => ({
    auditId: id,
    kind,
    blobKey: `audits/${id}/1/${kind}`,
    bytes: 1,
    sha256: 'a'.repeat(64),
  });
  await t.db.insert(artifacts).values(['report_print_pdf', 'report_md', 'report_pdf'].map(row));
  return id;
}

async function dispatch(jobId: string) {
  const nonce = randomUUID();
  await t.db.update(jobs).set({ status: 'dispatched', dispatchNonce: nonce, tries: 1 }).where(eq(jobs.id, jobId));
  return { job_id: jobId, attempt: 1, nonce };
}

void test('a stored client PDF still queues a reprint; other kinds stay ready', { skip: SKIP_DB }, async () => {
  const id = await auditWithStoredPdfs('reprint-queues.example');
  const first = await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' }, canRender);
  assert.equal(first.status, 'queued');
  assert.ok(first.job_id);
  assert.deepEqual(await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' }, canRender), first);
  assert.deepEqual(await requestPdf(t.db, internal, { audit_id: id, kind: 'pdf' }), { status: 'ready', job_id: null });
});

void test('a stored client PDF is ready where the print report cannot be re-rendered', { skip: SKIP_DB }, async () => {
  const id = await loadedAuditWithPrintReport(t.db, files.store, 'no-render.example');
  const request = () => requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' }, cannotRender);
  const first = await request();
  assert.equal(first.status, 'queued');
  assert.ok(first.job_id);
  await t.db.update(jobs).set({ status: 'done' }).where(eq(jobs.id, first.job_id));
  await t.db.insert(artifacts).values({
    auditId: id,
    kind: 'report_print_pdf',
    blobKey: `audits/${id}/1/report_print_pdf`,
    bytes: 1,
    sha256: 'a'.repeat(64),
  });
  assert.deepEqual(await request(), { status: 'ready', job_id: null });
  assert.deepEqual(await request(), { status: 'ready', job_id: null });
  assert.equal((await t.db.select().from(jobs).where(eq(jobs.auditId, id))).length, 1);
});

void test('reprint fails without a fresh print render', { skip: SKIP_DB }, async () => {
  const id = await auditWithStoredPdfs('reprint-stale.example');
  await t.db.delete(auditRunData).where(and(eq(auditRunData.auditId, id), eq(auditRunData.name, 'manifest')));
  const storedBefore = await t.db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.auditId, id), eq(artifacts.kind, 'report_print_pdf')));
  const { job_id } = await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' });
  await assert.rejects(registerJob(t.db, identity, 'tok', await dispatch(job_id!), files.store), {
    message: 'print report cannot be re-rendered',
  });
  const [job] = await t.db.select().from(jobs).where(eq(jobs.id, job_id!));
  assert.equal(job!.status, 'failed');
  const storedAfter = await t.db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.auditId, id), eq(artifacts.kind, 'report_print_pdf')));
  assert.deepEqual(storedAfter, storedBefore);
});

void test('reprint fails when the print render throws', { skip: SKIP_DB }, async () => {
  const id = await auditWithStoredPdfs('reprint-throws.example');
  const broken = new Proxy(files.store, {
    get: () => () => Promise.reject(new Error('store down')),
  });
  const { job_id } = await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' });
  await assert.rejects(registerJob(t.db, identity, 'tok', await dispatch(job_id!), broken), {
    message: 'print report cannot be re-rendered',
  });
  const [job] = await t.db.select().from(jobs).where(eq(jobs.id, job_id!));
  assert.equal(job!.status, 'failed');
});

void test('a failed reprint does not block the next request', { skip: SKIP_DB }, async () => {
  const id = await auditWithStoredPdfs('reprint-again.example');
  const first = await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' });
  await t.db.update(jobs).set({ status: 'failed' }).where(eq(jobs.id, first.job_id!));
  const next = await requestPdf(t.db, internal, { audit_id: id, kind: 'report_print_pdf' });
  assert.equal(next.status, 'queued');
  assert.notEqual(next.job_id, first.job_id);
});
