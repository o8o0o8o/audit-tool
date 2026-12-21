/** Audits of one site with stored scores and a stored report_html, for the History view tests. */
import { randomUUID } from 'node:crypto';
import { eq, type TestDb } from './db-harness';
import { artifacts, auditDocuments, audits, scores } from '../../web/db/schema';
import type { FileStore } from '../../web/lib/platform/types';
import { findOrCreateSite } from '../../web/lib/core/sites';

export const STORED_REPORT = `<!doctype html><html><body><main>
<nav class="section-tabs" id="sectionTabs" aria-label="Report sections">
<a class="section-tab active" href="#executive-summary" data-target="executive-summary">Summary</a>
<a class="section-tab" href="#pages-table" data-target="pages-table">Pages</a>
<button type="button" class="section-tab section-tabs__toggle" id="togglePanels">Expand all</button>
</nav>
<details class="report-panel" id="panel-executive-summary" data-panel="executive-summary" open><summary>Summary</summary><div id="executive-summary"></div></details>
<details class="report-panel" id="panel-pages-table" data-panel="pages-table"><summary>All pages</summary><div id="pages-table"></div></details>
</main></body></html>`;

export const day = (n: number) => new Date(Date.UTC(2026, 0, n));

/** Adds succeeded audits of a fresh site; each stores an overall score and its report_html. */
export async function historySite(t: TestDb, files: FileStore) {
  const site = await findOrCreateSite(t.db, `ih${randomUUID().slice(0, 8)}.example`);
  return async (finishedAt: Date, opts: { source?: string; score?: number } = {}) => {
    const id = randomUUID();
    await t.db.insert(audits).values({
      id,
      siteId: site.id,
      mode: 'quick',
      targetUrl: `https://${site.host}`,
      profile: 'standard',
      profileHash: id,
      comparableKey: 'same',
      status: 'succeeded',
      source: opts.source ?? 'internal',
      currentAttempt: 1,
      finishedAt,
      scoringVersion: 'v1',
    });
    await t.db.insert(auditDocuments).values({
      auditId: id,
      modelVersion: '1',
      bytes: 0,
      document: { counts: { total: 7, bySeverity: { critical: 1, high: 2 } } },
    });
    await t.db.insert(scores).values({ auditId: id, category: 'overall', score: opts.score ?? 50 });
    const blobKey = `audits/${id}/1/report.html`;
    const stored = await files.put(blobKey, new TextEncoder().encode(STORED_REPORT));
    await t.db
      .insert(artifacts)
      .values({ auditId: id, kind: 'report_html', blobKey, bytes: stored.bytes, sha256: stored.sha256 });
    return (await t.db.select().from(audits).where(eq(audits.id, id)))[0]!;
  };
}
