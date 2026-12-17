/**
 * A continued run (`--proceed --max-pages=<more>`, the platform's continue_audit) gets back the
 * links the run before it found and did not load, and counts what it leaves unloaded afresh, so a
 * continuation that loads everything is a full crawl (orphan checks back on).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPartialCrawl, seedLinkFrontier, stopAtPageBudget, unloadedLinkFrontier } from '../lib/crawler/page-cap';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import {
  LINK_FRONTIER_FILE,
  ProgressManager,
  linkFrontierFile,
  type ProgressResults,
} from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import type { PageInfo } from '../lib/types';
import { normalizeUrlForComparison } from '../lib/utils';

const o = 'https://x.com';
const LINKS: Record<string, string[]> = {
  [`${o}/`]: [`${o}/b`, `${o}/c`],
  [`${o}/b`]: [`${o}/d`],
};

type Results = Parameters<typeof AuditOrchestrator.analyzePages>[0]['results'];

/** A crawler stand-in with the real engine's rules: skip loaded pages, stop at the page budget. */
function fakeCrawler(results: () => Results, budget: number) {
  return {
    crawlPages: async (opts: Record<string, unknown>) => {
      const pagesToCrawl = opts.pagesToCrawl as string[];
      const collectedURLs = opts.collectedURLs as Set<string>;
      const keys = opts.crawlFrontierKeys as Set<string>;
      const pageData = results().pageData as Results['pageData'] & { processedPages: Set<string> };
      (pageData as { linkSources?: Map<string, string> }).linkSources ??= new Map();
      for (let i = 0; i < pagesToCrawl.length; i++) {
        const url = pagesToCrawl[i];
        if (pageData.processedPages.has(url)) continue;
        if (stopAtPageBudget(pageData, pagesToCrawl.slice(i), budget, () => false)) break;
        pageData.pages[url] = { url, status: 200 } as PageInfo;
        pageData.processedPages.add(url);
        for (const link of LINKS[url] ?? []) {
          const key = normalizeUrlForComparison(link);
          if (keys.has(key)) continue;
          keys.add(key);
          collectedURLs.add(link);
          (pageData as { linkSources?: Map<string, string> }).linkSources?.set(link, url);
          if (opts.addMissing) pagesToCrawl.push(link);
        }
      }
      return { alternatesErrors: [], isMultiLang: false, failedPages: [] };
    },
    finalizeIncomingLinks: () => {},
  };
}

async function crawl(fm: FileManager, results: Results, budget: number) {
  const pm = new ProgressManager(fm);
  await AuditOrchestrator.analyzePages({
    results,
    crawlerEngine: fakeCrawler(() => results, budget),
    incomingLinksTracking: new Map(),
    saveError: () => {},
    saveData: async () => pm.saveProgress(results as unknown as ProgressResults),
    resultsDir: fm.runDir,
    origin: o,
  });
}

const partial = (r: Results) =>
  isPartialCrawl({
    lead: false,
    sitemapUrlsHeld: 0,
    urlsLeftUnloaded: r.pageData.urlsLeftUnloaded ?? 0,
    frontierLost: false,
  });

void describe('continued crawl: link frontier', () => {
  void it('loads the links the capped run found and left, and is a full crawl once they are loaded', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'link-frontier-')), 'run');
    const first = {
      robots: {},
      sitemaps: { urls: { [`${o}/`]: { loc: `${o}/` } }, total: 1 },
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
    await crawl(fm, first, 1);
    assert.deepEqual([...first.pageData.processedPages], [`${o}/`]);
    assert.equal(first.pageData.urlsLeftUnloaded, 2);

    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.deepEqual(restored.pageData.linkFrontier, [`${o}/b`, `${o}/c`]);
    const second = restored as unknown as Results;
    await crawl(fm, second, 10);
    assert.deepEqual([...second.pageData.processedPages].sort(), [`${o}/`, `${o}/b`, `${o}/c`, `${o}/d`]);
    assert.equal(second.pageData.urlsLeftUnloaded, 0, 'counted afresh, not carried over');
    assert.equal(partial(second), false);

    // A third resume with nothing left to load stays a full crawl.
    const { results: again } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.deepEqual(again.pageData.linkFrontier, []);
    await crawl(fm, again as unknown as Results, 10);
    assert.equal((again as unknown as Results).pageData.urlsLeftUnloaded, 0);
  });

  void it('a continuation with a budget still too small counts only what it left', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'link-frontier-')), 'run');
    const first = {
      robots: {},
      sitemaps: { urls: { [`${o}/`]: { loc: `${o}/` } }, total: 1 },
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
    await crawl(fm, first, 1);
    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    const second = restored as unknown as Results;
    await crawl(fm, second, 2);
    assert.equal(second.pageData.processedPages instanceof Set ? second.pageData.processedPages.size : 0, 2);
    // b loaded; c and the d found on b are left: 2, not the first run's 2 added on top.
    assert.equal(second.pageData.urlsLeftUnloaded, 2);
  });

  void it('seeding skips URLs the sitemap selection already holds; the checkpoint keeps only unloaded links', () => {
    const keys = new Set([normalizeUrlForComparison(`${o}/b/`)]);
    const collected = new Set<string>();
    assert.equal(seedLinkFrontier([`${o}/b`, `${o}/c`], collected, keys), 1);
    assert.deepEqual([...collected], [`${o}/c`]);
    assert.deepEqual(unloadedLinkFrontier(new Set([`${o}/b`, `${o}/c`]), [`${o}/b`]), [`${o}/c`]);
    assert.equal(unloadedLinkFrontier(undefined, []), undefined);
  });

  void it('is kept in its own file with the page each link was found on, not in the manifest', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'link-frontier-')), 'run');
    const first = {
      robots: {},
      sitemaps: { urls: { [`${o}/`]: { loc: `${o}/` } }, total: 1 },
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
    await crawl(fm, first, 1);
    const manifest = FileManager.readJsonFile(join(fm.runDir, 'manifest.json.gz')) as {
      progress: Record<string, unknown>;
      files: Record<string, unknown>;
    };
    assert.equal('linkFrontier' in manifest.progress, false);
    assert.equal(manifest.files.linkFrontier, LINK_FRONTIER_FILE);
    assert.deepEqual(FileManager.readJsonFile(join(fm.runDir, LINK_FRONTIER_FILE)), {
      urls: [`${o}/b`, `${o}/c`],
      foundOn: { [`${o}/b`]: `${o}/`, [`${o}/c`]: `${o}/` },
    });
    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.deepEqual(restored.pageData.linkFrontier, [`${o}/b`, `${o}/c`]);
    assert.equal(restored.pageData.linkSources?.get(`${o}/b`), `${o}/`, 'found-on survives the restart');
  });

  void it('an older checkpoint with progress.linkFrontier in the manifest still resumes with it', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'link-frontier-')), 'run');
    const results = {
      robots: {},
      sitemaps: { urls: {}, total: 0 },
      timing: {},
      pageData: {
        pages: {},
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    new ProgressManager(fm).saveProgress(results as unknown as ProgressResults);
    const file = join(fm.runDir, 'manifest.json.gz');
    const manifest = FileManager.readJsonFile(file) as { progress: Record<string, unknown> };
    manifest.progress.linkFrontier = [`${o}/old`];
    writeFileSync(file, gzipSync(JSON.stringify(manifest)));
    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.deepEqual(restored.pageData.linkFrontier, [`${o}/old`]);
  });

  void it('a frontier file newer than the manifest (crash between them) still loads the links that manifest has not', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'link-frontier-')), 'run');
    const first = {
      robots: {},
      sitemaps: { urls: { [`${o}/`]: { loc: `${o}/` } }, total: 1 },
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
    await crawl(fm, first, 1); // manifest: / loaded; b and c found
    // The next save gets as far as the frontier file (b now loaded, d found on it), then the process dies.
    (first.pageData.processedPages as Set<string>).add(`${o}/b`);
    (first.pageData.linkFrontier as Set<string>).add(`${o}/d`);
    fm.writeJsonFile(
      join(fm.runDir, LINK_FRONTIER_FILE),
      linkFrontierFile(first.pageData as ProgressResults['pageData']),
    );

    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.deepEqual(
      restored.pageData.linkFrontier,
      [`${o}/b`, `${o}/c`, `${o}/d`],
      'b is not loaded by that manifest',
    );
  });
});
