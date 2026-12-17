/**
 * A lead scan resumed after a crash keeps the pages it chose and loads the rest of them, up to
 * its cap; it does not choose again with a smaller cap (which picked the pages already loaded).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopAtPageBudget } from '../lib/crawler/page-cap';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import type { PageInfo } from '../lib/types';

const o = 'https://lead.example';
const CAP = 5;
const SITEMAP = ['/', '/about', '/pricing', '/contact', '/blog/a', '/blog/b', '/team', '/careers'].map((p) => o + p);

type Results = Parameters<typeof AuditOrchestrator.analyzePages>[0]['results'];

/** Loads pages like the real engine (skip loaded, stop at the budget); throws after `crashAfter` new loads. */
function fakeCrawler(results: () => Results, saveData: () => Promise<void>, crashAfter?: number) {
  let loads = 0;
  return {
    crawlPages: async (opts: Record<string, unknown>) => {
      const pagesToCrawl = opts.pagesToCrawl as string[];
      const pageData = results().pageData as Results['pageData'] & { processedPages: Set<string> };
      for (let i = 0; i < pagesToCrawl.length; i++) {
        const url = pagesToCrawl[i];
        if (pageData.processedPages.has(url)) continue;
        if (stopAtPageBudget(pageData, pagesToCrawl.slice(i), CAP, () => false)) break;
        if (crashAfter !== undefined && loads >= crashAfter) {
          await saveData();
          throw new Error('crashed');
        }
        loads++;
        pageData.pages[url] = {
          url,
          status: 200,
          ...(url === `${o}/` ? { internalAnchors: SITEMAP.slice(1).map((href) => ({ href, isInternal: true })) } : {}),
        } as unknown as PageInfo;
        pageData.processedPages.add(url);
      }
      return { alternatesErrors: [], isMultiLang: false, failedPages: [] };
    },
    finalizeIncomingLinks: () => {},
  };
}

async function leadCrawl(fm: FileManager, results: Results, crashAfter?: number) {
  const pm = new ProgressManager(fm);
  const saveData = async () => pm.saveProgress(results as unknown as ProgressResults);
  await AuditOrchestrator.analyzePages({
    results,
    crawlerEngine: fakeCrawler(() => results, saveData, crashAfter),
    incomingLinksTracking: new Map(),
    saveError: () => {},
    saveData,
    resultsDir: fm.runDir,
    origin: o,
    lead: { cap: CAP, isAllowed: () => true },
  });
  await saveData();
}

void describe('resumed lead scan', () => {
  void it('loads the rest of its original selection, up to the cap, and keeps the selection record', async () => {
    const fm = new FileManager('lead.example', mkdtempSync(join(tmpdir(), 'lead-resume-')), 'run');
    const fresh = {
      robots: {},
      sitemaps: { urls: Object.fromEntries(SITEMAP.map((u) => [u, { loc: u }])), total: SITEMAP.length },
      timing: {},
      pageData: {
        pages: {} as Record<string, PageInfo>,
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    } as unknown as Results;
    // Homepage + 2 selected pages, then the process dies.
    await assert.rejects(leadCrawl(fm, fresh, 3), /crashed/);
    const chosen = fresh.leadScan?.selected.map((p) => p.url) ?? [];
    assert.equal(chosen.length, CAP);
    assert.equal((fresh.pageData.processedPages as Set<string>).size, 3);

    const { results: restored } = await new ProgressManager(fm).loadProgress('lead.example', fm.runDir);
    const resumed = restored as unknown as Results;
    await leadCrawl(fm, resumed);
    const loaded = [...(resumed.pageData.processedPages as Set<string>)].sort();
    assert.deepEqual(loaded, [...chosen].sort(), 'the cap is reached with the pages chosen first');
    assert.deepEqual(
      resumed.leadScan?.selected.map((p) => p.url),
      chosen,
      'the selection record is the original',
    );
    assert.equal(resumed.leadScan?.sitemapTotal, SITEMAP.length);
    assert.equal(resumed.leadScan?.pagesLoaded, CAP);
  });
});
