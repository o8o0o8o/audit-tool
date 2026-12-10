/**
 * A checkpoint keeps what the run knows: page fields the site-wide pass sets after a page's batch
 * was written (segment, link depth, incoming links), and every metadata field it writes comes back
 * on `--proceed` (the llms.txt result included), except the crash record.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NOT_RESTORED_METADATA_FIELDS,
  ProgressManager,
  RESTORED_METADATA_FIELDS,
  buildCheckpointMetadata,
  type ProgressResults,
} from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import { PAGE_FIELDS_FILE } from '../lib/storage/page-fields';
import { loadRunPages } from '../lib/model/build/build-audit-model';
import type { PageInfo } from '../lib/types';

const o = 'https://fields.example';

function baseResults(): ProgressResults {
  return {
    robots: { sitemaps: [] },
    sitemaps: { urls: {}, total: 2 },
    isMultiLang: false,
    timing: { startTime: '2026-12-01T00:00:00.000Z' },
    pageData: {
      pages: {
        [`${o}/`]: { url: `${o}/`, status: 200 } as PageInfo,
        [`${o}/blog/x`]: { url: `${o}/blog/x`, status: 200 } as PageInfo,
      },
      processedPages: new Set([`${o}/`, `${o}/blog/x`]),
      totalWithoutError: 2,
      totalWithError: 0,
      byError: {},
      attempts: {},
    },
    analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
  };
}

void describe('checkpoint: page fields set after the crawl', () => {
  void it('are kept beside the batches and read back by the resume and the model', async () => {
    const fm = new FileManager('fields.example', mkdtempSync(join(tmpdir(), 'page-fields-')), 'run');
    const pm = new ProgressManager(fm);
    const results = baseResults();
    pm.saveProgress(results); // the crawl's save: pages go to a batch and leave memory
    assert.deepEqual(Object.keys(results.pageData.pages), []);

    // The site-wide pass: pages reloaded, fields set, final save.
    pm.reloadEvictedPages(results.pageData.pages);
    Object.assign(results.pageData.pages[`${o}/blog/x`]!, {
      segment: 'blog',
      linkDepth: 2,
      incomingLinksCount: 3,
      hasIncomingLinks: true,
    });
    results.pageData.pages[`${o}/`]!.segment = 'homepage';
    pm.saveProgress(results);
    assert.ok(existsSync(join(fm.runDir, PAGE_FIELDS_FILE)));

    const { results: restored } = await new ProgressManager(fm).loadProgress('fields.example', fm.runDir);
    assert.equal(restored.pageData.pages[`${o}/blog/x`]?.segment, 'blog');
    assert.equal(restored.pageData.pages[`${o}/blog/x`]?.linkDepth, 2);
    assert.equal(restored.pageData.pages[`${o}/blog/x`]?.hasIncomingLinks, true);

    const manifest = FileManager.readJsonFile(join(fm.runDir, 'manifest.json.gz'));
    const modelPages = loadRunPages(fm.runDir, manifest);
    const byUrl = Object.fromEntries(modelPages.map((p) => [p.url, p]));
    assert.equal(byUrl[`${o}/`]?.segment, 'homepage');
    assert.equal(byUrl[`${o}/blog/x`]?.segment, 'blog');
    assert.equal(byUrl[`${o}/blog/x`]?.incomingLinksCount, 3);
  });

  void it('a run with no such field writes no side file', () => {
    const fm = new FileManager('fields.example', mkdtempSync(join(tmpdir(), 'page-fields-')), 'run');
    new ProgressManager(fm).saveProgress(baseResults());
    assert.equal(existsSync(join(fm.runDir, PAGE_FIELDS_FILE)), false);
    const manifest = FileManager.readJsonFile(join(fm.runDir, 'manifest.json.gz')) as { files: object };
    assert.equal('pageFields' in manifest.files, false);
  });
});

void describe('checkpoint: metadata fields', () => {
  const full = (): ProgressResults => ({
    ...baseResults(),
    cruxData: { metrics: { LCP: { percentiles: { p75: 2000 } } } },
    crawlProfile: { perf: false, network: null, cpu: null },
    visual: true,
    siteChecks: { checks: [] } as unknown as ProgressResults['siteChecks'],
    aeo: { llmsTxt: { status: 'valid' } },
    passive: true,
    publicProfile: true,
    leadScan: { cap: 25, selected: [] },
    singlePage: { url: `${o}/` },
    homeRedirect: { from: o, to: 'https://www.fields.example' },
    homeRedirectRefused: { to: 'https://other.example', guardedHost: 'fields.example' },
    pageCap: { cap: 10, pagesLoaded: 10, sitemapUrls: 20, sitemapHeld: 10 },
    crash: { message: 'boom', at: '2026-12-01T00:00:00.000Z' },
  });

  void it('every field written is either restored or named as not restored', () => {
    const written = Object.keys(buildCheckpointMetadata(full()));
    const known = new Set<string>([...RESTORED_METADATA_FIELDS, ...NOT_RESTORED_METADATA_FIELDS]);
    assert.deepEqual(
      written.filter((k) => !known.has(k)),
      [],
    );
  });

  void it('--proceed gets every restored field back (llms.txt result included), and no crash record', async () => {
    const fm = new FileManager('fields.example', mkdtempSync(join(tmpdir(), 'meta-fields-')), 'run');
    const written = full();
    new ProgressManager(fm).saveProgress(written);
    const { results: restored } = await new ProgressManager(fm).loadProgress('fields.example', fm.runDir);
    const metadata = buildCheckpointMetadata(written) as Record<string, unknown>;
    for (const field of RESTORED_METADATA_FIELDS) {
      assert.deepEqual((restored as Record<string, unknown>)[field], metadata[field], field);
    }
    assert.deepEqual((restored as { aeo?: unknown }).aeo, { llmsTxt: { status: 'valid' } });
    assert.equal(restored.visual, true);
    assert.equal('crash' in restored, false);
  });
});
