import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumeLosesFrontier } from '../lib/crawler/page-cap';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import type { PageInfo } from '../lib/types';

const o = 'https://x.com';

void describe('checkpoint of an aborted crawl', () => {
  void it('a crawl stopped by the pagination guard is not marked finished', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'crawl-aborted-')), 'run');
    const pm = new ProgressManager(fm);
    const results = {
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
        crawlAborted: undefined as { reason: string } | undefined,
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    const saveData = async () => pm.saveProgress(results as unknown as ProgressResults);
    await AuditOrchestrator.analyzePages({
      results,
      crawlerEngine: {
        crawlPages: async () => {
          results.pageData.pages[`${o}/`] = { url: `${o}/`, status: 200 } as PageInfo;
          results.pageData.processedPages.add(`${o}/`);
          results.pageData.crawlAborted = { reason: 'Crawl stopped: broken pagination' };
          await saveData();
          return { alternatesErrors: [], isMultiLang: false, failedPages: [] };
        },
        finalizeIncomingLinks: () => {},
      },
      incomingLinksTracking: new Map(),
      saveError: () => {},
      saveData,
      resultsDir: fm.runDir,
      origin: o,
    });
    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.notEqual(restored.pageData.crawlFinished, true);
    assert.equal(
      resumeLosesFrontier({
        restoredPages: restored.pageData.processedPages.size,
        crawlFinished: restored.pageData.crawlFinished === true,
      }),
      true,
    );
  });
});
