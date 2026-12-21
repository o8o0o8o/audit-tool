/** An internal link to a later audit shows History, also where the stored report is served. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, SKIP_DB, type TestDb } from './db-harness';
import { SECRET, tempStore } from './helpers';
import { day, historySite } from './history-fixture';
import { internalReportPath, reportTokenView } from '../../web/lib/core/reports';
import { reportLinkHtml } from '../../web/lib/core/report-history';
import { verifyToken } from '../../web/lib/core/tokens';

let t: TestDb;
let ran = false;
const files = tempStore();
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
  files.cleanup();
  if (!SKIP_DB) assert.ok(ran, 'internal view with history shows History did not run');
});

void test('internal view with history shows History', { skip: SKIP_DB }, async () => {
  ran = true;
  const add = await historySite(t, files.store);
  await add(day(1), { score: 41 });
  await add(day(2), { score: 47 });
  const current = await add(day(3), { score: 60 });

  const link = internalReportPath(current.id, SECRET);
  const [, r, token, file] = link.split('/');
  assert.equal(r, 'r');
  assert.equal(file, 'report.html');
  assert.equal(verifyToken<{ any?: boolean }>('report', token!, SECRET)?.any, true);
  const view = await reportTokenView(t.db, token!, SECRET);
  assert.deepEqual(view, { auditId: current.id, internal: true });

  const html = await reportLinkHtml(t.db, files.store, current.id, view!);
  assert.ok(html);
  assert.match(html, /<a class="section-tab" href="#history" data-target="history">History<\/a>/);
  assert.match(html, /id="panel-history"/);
  assert.ok(html.includes('2026-01-01') && html.includes('2026-01-02'), 'earlier audits listed');
  assert.ok(!html.includes('2026-01-03'), 'this audit is not a History row');
  assert.ok(html.indexOf('id="panel-history"') < html.indexOf('id="panel-pages-table"'), 'before Pages');

});
