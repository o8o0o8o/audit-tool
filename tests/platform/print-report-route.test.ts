/**
 * The rebuilt report's Report PDF opens audit-report.print.html relative to the report: under
 * /r/{token}/ it must be served from the audit's artifact, and once retention drops it the report
 * links no print report at all (web/lib/core/render-report.ts).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, eq, SKIP_DB, type TestDb } from './db-harness';
import { artifacts, audits } from '../../web/db/schema';
import { findOrCreateSite } from '../../web/lib/core/sites';
import { findArtifactByPath, servedByReportLink } from '../../web/lib/core/reports';
import { hasPrintReport } from '../../web/lib/core/render-report';
import { wrapReport } from '../../web/lib/report-shell';
import { PRINT_REPORT_FILE } from '../../generateHTML';

let t: TestDb;
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
});

void test('serves the print report under the token path', { skip: SKIP_DB }, async () => {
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
    source: 'internal',
    status: 'succeeded',
    currentAttempt: 1,
  });
  const [art] = await t.db
    .insert(artifacts)
    .values({
      auditId: id,
      kind: 'report_print_html',
      blobKey: `audits/${id}/1/${PRINT_REPORT_FILE}`,
      bytes: 1,
      sha256: 'a'.repeat(64),
    })
    .returning();

  const token = 'tok';
  const page = wrapReport(
    '<html><head></head><body></body></html>',
    { header: '', footer: '', css: '', fontFaces: '' },
    `/r/${token}/`,
  );
  const base = page.match(/<base href="([^"]+)">/)![1]!;
  const link = new URL(PRINT_REPORT_FILE, new URL(base, `https://app.example/internal/audits/${id}/view`));
  assert.equal(link.pathname, `/r/${token}/${PRINT_REPORT_FILE}`);

  const found = await findArtifactByPath(t.db, id, link.pathname.split('/').slice(3));
  assert.equal(found?.id, art!.id);
  assert.ok(servedByReportLink(found!));
  assert.equal(await hasPrintReport(t.db, id), true);

  await t.db.update(artifacts).set({ deletedAt: new Date() }).where(eq(artifacts.id, art!.id));
  assert.equal(await findArtifactByPath(t.db, id, [PRINT_REPORT_FILE]), null);
  assert.equal(await hasPrintReport(t.db, id), false);
});
