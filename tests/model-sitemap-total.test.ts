/**
 * The platform model reports how many URLs the sitemaps list, not how many the crawl selected:
 * `metadata.sitemaps.total` is the selection (page cap, --limit, lead scan choice).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildAuditModel, sitemapListedTotal } from '../lib/model/build/build-audit-model';
import { writeFixtureRun } from './platform/helpers';

const ID = '00000000-0000-4000-8000-000000000001';
const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://fixture.example/p${i}`);

function editMetadata(runDir: string, edit: (m: Record<string, unknown>) => void): void {
  const file = path.join(runDir, 'metadata.json.gz');
  const value = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as Record<string, unknown>;
  edit(value);
  writeFileSync(file, gzipSync(JSON.stringify(value)));
}

void describe('sitemap size in the model', () => {
  void it('a capped full audit reports the whole sitemap, not the selected count', () => {
    const run = writeFixtureRun();
    try {
      editMetadata(run.runDir, (m) => {
        m.sitemaps = { urls: {}, total: 36, allUrls: urls(1681) };
        m.pageCap = { cap: 40, pagesLoaded: 40, sitemapUrls: 1681, sitemapHeld: 1645 };
      });
      const doc = buildAuditModel({ runDir: run.runDir, auditId: ID });
      assert.equal(doc.sitemaps.total, 1681);
      assert.equal(doc.scanQuality.sitemapTotal, 1681);
    } finally {
      run.cleanup();
    }
  });

  void it('a lead scan reports the sitemap size it recorded, not its 25 chosen pages', () => {
    const run = writeFixtureRun({ lead: true });
    try {
      editMetadata(run.runDir, (m) => {
        m.sitemaps = { urls: {}, total: 24 };
        (m.leadScan as Record<string, unknown>).sitemapTotal = 900;
      });
      const doc = buildAuditModel({ runDir: run.runDir, auditId: ID });
      assert.equal(doc.sitemaps.total, 900);
      assert.equal(doc.scanQuality.sitemapTotal, 900);
    } finally {
      run.cleanup();
    }
  });

  void it('falls back to the cap record, then to sitemaps.total', () => {
    assert.equal(sitemapListedTotal({ sitemaps: { total: 36 }, pageCap: { sitemapUrls: 500 } }), 500);
    assert.equal(sitemapListedTotal({ sitemaps: { total: 12 } }), 12);
    assert.equal(sitemapListedTotal({ sitemaps: { total: 0, allUrls: [] } }), 0);
    assert.equal(sitemapListedTotal({}), null);
  });
});
