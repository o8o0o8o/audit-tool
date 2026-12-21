/** The first audit of a site has no History, on an internal link too. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, SKIP_DB, testDatabaseUrl, type TestDb } from './db-harness';
import { SECRET, tempStore } from './helpers';
import { day, historySite, STORED_REPORT } from './history-fixture';
import { auditHistory } from '../../web/lib/core/render-report';
import { internalReportPath } from '../../web/lib/core/reports';
import { closeDb } from '../../web/db/client';

const APP_URL = 'http://127.0.0.1:9';
let t: TestDb;
let ran = false;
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
  if (!SKIP_DB) assert.ok(ran, 'internal first audit shows no History did not run');
});

void test('internal first audit shows no History', { skip: SKIP_DB }, async () => {
  ran = true;
  const add = await historySite(t, files.store);
  await add(day(1), { source: 'public' });
  const first = await add(day(2));
  assert.deepEqual(await auditHistory(t.db, first, { storedScores: true }), []);

  const [, , token] = internalReportPath(first.id, SECRET).split('/');
  const { GET } = await import('../../web/app/r/[token]/[...path]/route');
  const res = await GET(new Request(`${APP_URL}/r/${token}/report.html`), {
    params: Promise.resolve({ token: token!, path: ['report.html'] }),
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), STORED_REPORT);
});
