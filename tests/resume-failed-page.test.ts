/**
 * A URL that failed before a restart and loads in the resumed run's main pass is not counted as
 * failed: its failure leaves `byError` and `totalWithError`, as on a successful retry.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearFailureOnLoad } from '../lib/crawler/crawler-engine';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import type { CrawlResults } from '../lib/crawler/crawler-types';
import type { PageInfo } from '../lib/types';

const url = 'https://fail.example/x';

void describe('resumed run: a page that failed before the restart', () => {
  void it('leaves the failure counts once it loads in the main pass', async () => {
    const fm = new FileManager('fail.example', mkdtempSync(join(tmpdir(), 'resume-failed-')), 'run');
    const before = {
      robots: {},
      sitemaps: { urls: {}, total: 1 },
      timing: {},
      pageData: {
        pages: {} as Record<string, PageInfo>,
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 1,
        byError: { timeout: [url], total_timeout: 1 },
        attempts: { [url]: 1 },
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    new ProgressManager(fm).saveProgress(before as unknown as ProgressResults);
    const { results } = await new ProgressManager(fm).loadProgress('fail.example', fm.runDir);
    assert.equal(results.pageData.totalWithError, 1);

    // A failed load changes nothing; a load that works clears the failure.
    clearFailureOnLoad(results as unknown as CrawlResults, url, { failed: true });
    assert.equal(results.pageData.totalWithError, 1);
    clearFailureOnLoad(results as unknown as CrawlResults, url, undefined);
    assert.equal(results.pageData.totalWithError, 0);
    assert.deepEqual(results.pageData.byError.timeout, []);
    assert.equal(results.pageData.byError.total_timeout, 0);
    // A URL with no failure recorded is left alone.
    clearFailureOnLoad(results as unknown as CrawlResults, 'https://fail.example/y', {});
    assert.equal(results.pageData.totalWithError, 0);
  });
});
