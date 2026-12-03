import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPartialCrawl, stopOnAbort } from '../lib/crawler/page-cap';
import { LinkDepthAnalyzer } from '../lib/analyzers/site-wide/link-depth-analyzer';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import type { PageInfo } from '../lib/types';

const o = 'https://x.com';
const notMasked = () => false;

void describe('crawl stopped on an abort', () => {
  void it('a crawl stopped by the pagination guard with URLs queued is partial', () => {
    const loaded = [`${o}/`, `${o}/page/1`];
    const masked = `${o}/masked`;
    const pageData = { processedPages: new Set(loaded), urlsLeftUnloaded: undefined as number | undefined };
    const rest = [`${o}/page/1`, `${o}/about/`, `${o}/contact/`, masked];
    assert.equal(
      stopOnAbort(pageData, rest, true, (u) => u === masked),
      true,
    );
    assert.equal(pageData.urlsLeftUnloaded, 2);

    const running = { processedPages: new Set(loaded), urlsLeftUnloaded: undefined as number | undefined };
    assert.equal(stopOnAbort(running, rest, false, notMasked), false);
    assert.equal(running.urlsLeftUnloaded, undefined);

    const sampledCrawl = isPartialCrawl({
      lead: false,
      sitemapUrlsHeld: 0,
      urlsLeftUnloaded: pageData.urlsLeftUnloaded,
      frontierLost: false,
    });
    assert.equal(sampledCrawl, true);

    const found: string[] = [];
    const orphanPages = { [`${o}/b/`]: { foundIn: 'sitemap', hasIncomingLinks: false } } as unknown as Record<
      string,
      PageInfo
    >;
    AuditOrchestrator.reportOrphanedPages(orphanPages, (message) => void found.push(message), { sampledCrawl });
    assert.deepEqual(found, []);

    const pages = { [`${o}/`]: { status: 200 }, [`${o}/b/`]: { status: 200 } } as unknown as Record<string, PageInfo>;
    const r = LinkDepthAnalyzer.analyze(pages, {}, o, { sampledCrawl });
    assert.deepEqual(
      [...r.issues, ...r.warnings].filter((i) => /^Orphan page|^Page unreachable/.test(i.message ?? '')),
      [],
    );

    const crawler = readFileSync(join(__dirname, '..', 'lib', 'crawler', 'crawler-engine.ts'), 'utf8');
    assert.ok(
      crawler.includes(
        'stopOnAbort(results.pageData, pagesToCrawl.slice(batchStart), abortRequested || forceQuit, isMaskedUrl)',
      ),
    );
    assert.ok(crawler.includes('stopOnAbort(results.pageData, pagesToCrawl.slice(batchEnd), forceQuit, isMaskedUrl)'));
  });
});
