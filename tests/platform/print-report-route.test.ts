/**
 * The rebuilt report's Report PDF opens audit-report.print.html relative to the report: under
 * /r/{token}/ it is the print report of the same render as the dashboard, the audit's artifact where
 * nothing renders, and once retention drops it the report links no print report at all
 * (web/lib/core/render-report.ts).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, eq, SKIP_DB, type TestDb } from './db-harness';
import { artifacts, auditRunData, audits } from '../../web/db/schema';
import { findOrCreateSite } from '../../web/lib/core/sites';
import { findArtifactByPath, servedByReportLink } from '../../web/lib/core/reports';
import { hasPrintReport, renderPrintReportHtml, renderReportHtml } from '../../web/lib/core/render-report';
import { tempStore } from './helpers';
import { loadedAuditWithPrintReport, OLD_SCORE, ringScore } from './fixture-audit';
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

void test('the token path serves the print report of the current render', { skip: SKIP_DB }, async () => {
  const files = tempStore();
  try {
    const id = await loadedAuditWithPrintReport(t.db, files.store, `fresh${randomUUID().slice(0, 8)}.example`);
    const dashboard = await renderReportHtml(t.db, files.store, id, { internal: true });
    const first = await renderPrintReportHtml(t.db, files.store, id, { internal: true });
    assert.ok(dashboard && first, 'renders where the audit tool is installed');
    assert.notEqual(ringScore(first.html), OLD_SCORE, 'not the stored print report');
    assert.match(first.key, new RegExp(`^renders/${id}/`));

    // A dashboard cached without a print report: rendered again, not the stored print report.
    await files.store.delete([first.key]);
    const rerendered = await renderPrintReportHtml(t.db, files.store, id, { internal: true });
    assert.ok(rerendered);
    assert.equal(rerendered.key, first.key);
    assert.notEqual(ringScore(rerendered.html), OLD_SCORE, 'not the stored print report');
    assert.ok(await files.store.get(first.key), 'rendered again');

    // Neither cached: both are rendered, print report included.
    await files.store.delete([first.key.replace(/\.print\.html$/, '.html')]);
    const again = await renderPrintReportHtml(t.db, files.store, id, { internal: true });
    assert.equal(again?.key, first.key);
    assert.ok(await files.store.get(first.key));

    // A render that wrote no print report: null, and not rendered again on the next call.
    await files.store.put(first.key, new Uint8Array(), { contentType: 'text/html' });
    assert.equal(await renderPrintReportHtml(t.db, files.store, id, { internal: true }), null);
    const marker = await files.store.get(first.key);
    assert.equal(marker && (await new Response(marker.body).text()), '', 'not rendered again');

    // Nothing to render (no run data): the route serves the stored artifact.
    await t.db.delete(auditRunData).where(eq(auditRunData.auditId, id));
    assert.equal(await renderPrintReportHtml(t.db, files.store, id, { internal: true }), null);
    assert.equal((await findArtifactByPath(t.db, id, [PRINT_REPORT_FILE]))?.kind, 'report_print_html');
  } finally {
    files.cleanup();
  }
});
