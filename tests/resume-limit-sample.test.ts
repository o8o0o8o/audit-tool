/**
 * A resumed `--limit` crawl still knows which sitemap URLs the limit left out: they are read from
 * the whole sitemap list, not from `sitemaps.urls` (already the selection after a restore), so the
 * crawl stays partial (no orphan claims) and the left-out URLs are still sampled for 404s.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SEOData, sitemapUrlsLeftOut } from '../lib/seo-data';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import type { PageInfo } from '../lib/types';

const ORIGIN = 'https://limit.example';
const URLS = ['/a', '/b', '/c', '/d', '/e'].map((p) => ORIGIN + p);

type Ctx = Parameters<typeof AuditOrchestrator.analyzePages>[0];
type SiteWideOptions = { sitemapUrlsBeyondLimit?: string[]; sampledCrawl?: boolean };

void describe('--limit on resume', () => {
  void it('the URLs the limit left out are the same on a fresh run and on --proceed', async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-limit-'));
    const sitemap = path.join(base, 'sitemap.xml');
    fs.writeFileSync(sitemap, `<urlset>${URLS.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline');
    });
    t.mock.method(AuditOrchestrator, 'analyzePages', async (ctx: Ctx) => {
      const done = ctx.results.pageData.processedPages as Set<string>;
      for (const url of Object.keys(ctx.results.sitemaps.urls)) {
        ctx.results.pageData.pages[url] = { url, status: 200 } as PageInfo;
        done.add(url);
      }
      ctx.results.pageData.crawlFinished = true;
      await ctx.saveData?.();
    });
    const seen: SiteWideOptions[] = [];
    // Stop before the site probes (they go to the network): the options are what is checked.
    t.mock.method(AuditOrchestrator, 'runSiteWideValidation', async (...args: unknown[]) => {
      seen.push(args[6] as SiteWideOptions);
      throw new Error('stop');
    });
    for (const proceed of [false, true]) {
      const seo = new SEOData(null, proceed, false, false, 1, sitemap, { resultsBase: base, limit: 2 });
      await assert.rejects(seo.audit(), /stop/);
    }
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0]!.sitemapUrlsBeyondLimit, URLS.slice(2));
    assert.deepEqual(seen[1]!.sitemapUrlsBeyondLimit, URLS.slice(2), 'not empty on --proceed');
    assert.equal(seen[1]!.sampledCrawl, true, 'still a partial crawl: no orphan claims');
  });

  void it('leaves out --exclude matches and the selection', () => {
    assert.deepEqual(sitemapUrlsLeftOut(URLS, URLS.slice(0, 2), [/\/d$/]), [`${ORIGIN}/c`, `${ORIGIN}/e`]);
    assert.deepEqual(sitemapUrlsLeftOut(URLS, URLS), []);
  });
});
