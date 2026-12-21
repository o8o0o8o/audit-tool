/**
 * After a re-score the print report the platform serves and prints must show the score the
 * dashboard shows, not the one stored when the audit ran (web/lib/core/render-report.ts).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, SKIP_DB, type TestDb } from './db-harness';
import { tempStore } from './helpers';
import { dashboardScore, loadedAuditWithPrintReport, OLD_SCORE, ringScore } from './fixture-audit';
import { renderPrintReportHtml, renderReportHtml } from '../../web/lib/core/render-report';

let t: TestDb;
const files = tempStore();
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
  files.cleanup();
});

void test('score ring matches the dashboard', { skip: SKIP_DB }, async () => {
  const id = await loadedAuditWithPrintReport(t.db, files.store, 'ring.example');
  const dashboard = await renderReportHtml(t.db, files.store, id, { internal: true });
  const print = await renderPrintReportHtml(t.db, files.store, id, { internal: true });
  assert.ok(dashboard, 'the dashboard renders');
  assert.ok(print, 'the print report renders');
  const score = dashboardScore(dashboard);
  assert.ok(Number.isFinite(score));
  assert.equal(ringScore(print.html), score);
  assert.notEqual(score, OLD_SCORE);
});
