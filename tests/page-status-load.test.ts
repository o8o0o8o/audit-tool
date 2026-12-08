import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import type { PageInfo } from '../lib/types';

void describe('checkpoint page status', () => {
  void it('a page saved with only statusCode loads with status set', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'page-status-load-')), 'run');
    const pm = new ProgressManager(fm);
    const url = 'https://x.com/old';
    const results = {
      robots: {},
      sitemaps: { urls: { [url]: { loc: url } }, total: 1 },
      timing: {},
      pageData: {
        pages: { [url]: { url, statusCode: 404 } as PageInfo },
        processedPages: new Set([url]),
        totalWithoutError: 0,
        totalWithError: 1,
        byError: { '404': [url] },
        attempts: {},
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    pm.saveProgress(results as unknown as ProgressResults);
    await pm.waitForPendingFlush();

    const restored = await new ProgressManager(fm).loadProgress('x.com', fm.resultsDir);
    assert.equal(restored.results.pageData.pages[url]?.status, 404);
  });
});
