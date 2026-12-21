/** A public link to an audit with earlier audits shows no History, and renders apart from internal ones. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, SKIP_DB, testDatabaseUrl, type TestDb } from './db-harness';
import { SECRET, tempStore } from './helpers';
import { day, historySite, STORED_REPORT } from './history-fixture';
import { loadedAuditWithPrintReport } from './fixture-audit';
import { makeReportToken, REPORT_TOKEN_TTL_SECONDS, reportTokenView } from '../../web/lib/core/reports';
import { renderCacheKey, renderReportHtml } from '../../web/lib/core/render-report';
import { storedReportHtml } from '../../web/lib/core/report-history';
import { closeDb } from '../../web/db/client';

const APP_URL = 'http://127.0.0.1:9';
let t: TestDb;
const ran = new Set<string>();
const files = tempStore(APP_URL);
before(async () => {
  if (SKIP_DB) return;
  t = await createTestDb();
  // The route reads the database and file store from the environment: point them at this test's.
  const url = new URL(testDatabaseUrl()!);
  url.searchParams.set('options', `-c search_path=${t.schemaName}`);
  Object.assign(process.env, {
    DATABASE_URL: url.toString(),
    PLATFORM_MODE: 'local',
    APP_URL,
    FILES_DIR: files.store.root,
    LOCAL_WORKER_SECRET: SECRET,
    REPORT_TOKEN_SECRET: SECRET,
  });
});
after(async () => {
  await closeDb();
  await t?.close();
  files.cleanup();
  if (!SKIP_DB) assert.equal(ran.size, 3, `only ${[...ran].join(', ')} ran`);
});

void test('public token shows no History: stored report', { skip: SKIP_DB }, async () => {
  ran.add('stored');
  const add = await historySite(t, files.store);
  await add(day(1));
  const publicScan = await add(day(2), { source: 'public' });
  const current = await add(day(3));

  const view = await reportTokenView(t.db, makeReportToken(current.id, SECRET), SECRET);
  assert.deepEqual(view, { auditId: current.id, internal: false });
  assert.equal(await storedReportHtml(t.db, files.store, current.id, view!), STORED_REPORT);
  assert.notEqual(
    renderCacheKey(current.id, 'v', 0, 0, true, false),
    renderCacheKey(current.id, 'v', 0, 0, true, true),
  );

  const publicView = await reportTokenView(t.db, makeReportToken(publicScan.id, SECRET), SECRET);
  assert.deepEqual(publicView, { auditId: publicScan.id, internal: false });
  assert.equal(await storedReportHtml(t.db, files.store, publicScan.id, publicView!), STORED_REPORT);
  const internalHtml = await storedReportHtml(t.db, files.store, current.id, { internal: true });
  assert.ok(internalHtml?.includes('2026-01-01'));
  assert.ok(!internalHtml?.includes('2026-01-02'), "a public scan never appears in another audit's History");
});

void test('public token shows no History: render is cached apart', { skip: SKIP_DB }, async () => {
  ran.add('render');
  const domain = `pr${randomUUID().slice(0, 8)}.example`;
  await loadedAuditWithPrintReport(t.db, files.store, domain);
  const current = await loadedAuditWithPrintReport(t.db, files.store, domain);

  const internal = await renderReportHtml(t.db, files.store, current, { internal: true });
  assert.ok(internal, 'renders where the audit tool is installed');
  assert.ok(internal.includes('id="history"'), 'internal render shows History');

  const publicHtml = await renderReportHtml(t.db, files.store, current, { internal: false });
  assert.ok(publicHtml);
  assert.ok(!publicHtml.includes('id="history"'), 'public render shows no History');

  const keys: string[] = [];
  for await (const f of files.store.list(`renders/${current}/`)) if (!f.key.endsWith('.print.html')) keys.push(f.key);
  assert.equal(keys.length, 2, 'public and internal renders are cached apart');
  assert.ok(keys.some((k) => k.includes('-h1-') && k.includes('-i1-')));
  assert.ok(keys.some((k) => k.includes('-h0-') && k.includes('-i0-')));
});

void test('public token shows no History: route shows it to internal tokens only', { skip: SKIP_DB }, async () => {
  ran.add('route');
  const add = await historySite(t, files.store);
  await add(day(1));
  const current = await add(day(2));
  const { GET } = await import('../../web/app/r/[token]/[...path]/route');
  const open = async (token: string) => {
    const res = await GET(new Request(`${APP_URL}/r/${token}/report.html`), {
      params: Promise.resolve({ token, path: ['report.html'] }),
    });
    assert.equal(res.status, 200);
    return res.text();
  };

  const publicHtml = await open(makeReportToken(current.id, SECRET));
  assert.ok(!publicHtml.includes('id="history"'), 'public token shows no History');
  const internalHtml = await open(makeReportToken(current.id, SECRET, Date.now(), REPORT_TOKEN_TTL_SECONDS, true));
  assert.ok(internalHtml.includes('id="history"'), 'internal token shows History');
});
