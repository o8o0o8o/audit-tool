import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { eq } from './db-harness';
import type { Db } from '../../web/db/client';
import { artifacts, audits, scores } from '../../web/db/schema';
import type { FileStore } from '../../web/lib/platform/types';
import { loadAudit } from '../../web/lib/core/loader';
import { scoringVersion } from '../../web/lib/core/rescore';
import { findOrCreateSite } from '../../web/lib/core/sites';
import { buildAuditModel, buildRowParts, readRun } from '../../lib/model/build/build-audit-model';
import { writeFixtureRun } from './helpers';

/** The overall score a stale stored print report carries; the current scorer never gives the fixture 3. */
export const OLD_SCORE = 3;

/**
 * A succeeded audit loaded from the fixture run, scored by older scoring code (overall OLD_SCORE),
 * with a stored print report showing that old score.
 */
export async function loadedAuditWithPrintReport(db: Db, store: FileStore, domain: string): Promise<string> {
  const id = randomUUID();
  const site = await findOrCreateSite(db, domain);
  await db.insert(audits).values({
    id,
    siteId: site.id,
    mode: 'full',
    targetUrl: `https://${domain}`,
    profile: 'standard',
    profileHash: randomUUID(),
    comparableKey: 'k',
    status: 'built',
    source: 'internal',
    currentAttempt: 1,
    finishedAt: new Date(),
  });
  const run = writeFixtureRun({ domain });
  try {
    const source = readRun(run.runDir);
    const prefix = `audits/${id}/1/model/`;
    await store.put(
      `${prefix}site.json.gz`,
      gzipSync(JSON.stringify(buildAuditModel({ runDir: run.runDir, auditId: id }, source))),
    );
    const rows = buildRowParts(run.runDir, source);
    await store.put(`${prefix}run-data.json.gz`, gzipSync(JSON.stringify(rows.runData)));
    await store.put(`${prefix}pages-0001.ndjson.gz`, gzipSync(rows.pages.map((r) => JSON.stringify(r)).join('\n')));
  } finally {
    run.cleanup();
  }
  const loaded = await loadAudit(db, store, id);
  if (loaded.outcome !== 'succeeded') throw new Error(`fixture audit did not load: ${loaded.outcome}`);
  await db.update(scores).set({ score: OLD_SCORE }).where(eq(scores.auditId, id));
  // Scoring versions are content hashes, not numbers: the version before the current one is any other hash.
  const current = scoringVersion();
  const previous = current.replace(/^./, (c) => (c === '0' ? '1' : '0'));
  await db.update(audits).set({ scoringVersion: previous }).where(eq(audits.id, id));
  const key = `audits/${id}/1/audit-report.print.html`;
  const stored = `<div class="ring"><div class="n"><b>${OLD_SCORE}</b></div></div>`;
  await store.put(key, new TextEncoder().encode(stored), { contentType: 'text/html' });
  await db
    .insert(artifacts)
    .values({ auditId: id, kind: 'report_print_html', blobKey: key, bytes: stored.length, sha256: 'a'.repeat(64) });
  return id;
}

/** The number in the print report's score ring. */
export const ringScore = (html: string) => Number(html.match(/class="ring"[\s\S]*?<b>(\d+)<\/b>/)?.[1]);
/** The overall score the dashboard's summary data carries. */
export const dashboardScore = (html: string) => Number(html.match(/"overallScore":(\d+)/)?.[1]);
