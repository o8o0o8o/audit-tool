/**
 * A resumed run (a restart after the final save, a continued capped audit, a crash part-way)
 * must give the same findings as one uninterrupted run: the site-wide checks are computed once
 * over all pages, never added on top of the earlier pass's, and a crash is not a finding.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SEOData } from '../lib/seo-data';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import { CRAWL_ANALYSIS_FILE } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import type { PageInfo } from '../lib/types';

const ORIGIN = 'https://resume.example';
const URLS = [`${ORIGIN}/a`, `${ORIGIN}/b`, `${ORIGIN}/c`];

type Ctx = Parameters<typeof AuditOrchestrator.analyzePages>[0];
type Detail = { count: number; examples: string[]; severity: string };
type Analysis = { overall: string[]; details: Record<string, Detail>; summary: Record<string, number> };

function setup(t: TestContext, opts: { crashAfter?: number } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-site-wide-'));
  const sitemap = path.join(base, 'sitemap.xml');
  fs.writeFileSync(sitemap, `<urlset>${URLS.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline');
  });
  let crashAfter = opts.crashAfter;
  // A crawler stand-in: loads each sitemap URL not loaded yet, one per-page finding each.
  t.mock.method(AuditOrchestrator, 'analyzePages', async (ctx: Ctx) => {
    const done = ctx.results.pageData.processedPages as Set<string>;
    for (const url of Object.keys(ctx.results.sitemaps.urls)) {
      if (done.has(url)) continue;
      if (crashAfter !== undefined && crashAfter-- <= 0) {
        crashAfter = undefined;
        throw new Error('browser crashed');
      }
      ctx.results.pageData.pages[url] = { url, status: 200 } as PageInfo;
      done.add(url);
      ctx.results.pageData.totalWithoutError++;
      ctx.saveError('Missing meta description', url, 'high');
    }
    ctx.results.pageData.crawlFinished = true;
    await ctx.saveData?.();
  });
  // Site-wide checks: entries with and without a page count, as the real validators add them.
  t.mock.method(
    AuditOrchestrator,
    'runSiteWideValidation',
    async (pageData: { pages: Record<string, unknown> }, _o: string, _m: boolean, saveError: Ctx['saveError']) => {
      const n = Object.keys(pageData.pages).length;
      saveError('Some URLs are not listed in sitemap', `${ORIGIN}/hidden was found on the site`, 'medium');
      saveError('No CAA record', 'resume.example has no CAA record', 'low');
      saveError('Pages without analytics', `${n} page(s) have no analytics`, 'medium', undefined, n);
      return { defectivePageUrls: [] };
    },
  );
  const run = async (proceed: boolean) => {
    const seo = new SEOData(null, proceed, false, false, 1, sitemap, { resultsBase: base, page: URLS[0] });
    await seo.audit();
    return seo.fileManager.resultsDir;
  };
  return { run, base };
}

function analysisOf(runDir: string): Analysis {
  return FileManager.readJsonFile(path.join(runDir, 'analysis.json.gz')) as Analysis;
}
function metadataOf(runDir: string): Record<string, unknown> {
  return FileManager.readJsonFile(path.join(runDir, 'metadata.json.gz')) as Record<string, unknown>;
}
function counts(a: Analysis): Record<string, number> {
  return Object.fromEntries(Object.entries(a.details).map(([k, d]) => [k, d.count]));
}

void describe('resumed run: site-wide findings are computed once', () => {
  void it('a resume after the final save keeps every count (no doubled site-wide finding)', async (t) => {
    const { run } = setup(t);
    const runDir = await run(false);
    const first = analysisOf(runDir);
    assert.deepEqual(counts(first), {
      'Missing meta description': 3,
      'Some URLs are not listed in sitemap': 1,
      'No CAA record': 1,
      'Pages without analytics': 3,
    });
    assert.ok(fs.existsSync(path.join(runDir, CRAWL_ANALYSIS_FILE)), 'the crawl-only findings are kept');

    for (let i = 0; i < 2; i++) {
      assert.equal(await run(true), runDir, 'resumes the same run');
      const again = analysisOf(runDir);
      assert.deepEqual(counts(again), counts(first));
      assert.deepEqual(again.details['No CAA record']?.examples, ['resume.example has no CAA record']);
      assert.deepEqual(again.summary.totalIssues, first.summary.totalIssues);
    }
  });

  void it('the crawl-only copy holds no site-wide finding', async (t) => {
    const { run } = setup(t);
    const runDir = await run(false);
    const crawlOnly = FileManager.readJsonFile(path.join(runDir, CRAWL_ANALYSIS_FILE)) as Analysis;
    assert.deepEqual(Object.keys(crawlOnly.details), ['Missing meta description']);
    const manifest = FileManager.readJsonFile(path.join(runDir, 'manifest.json.gz')) as {
      files: { crawlAnalysis?: string };
    };
    assert.equal(manifest.files.crawlAnalysis, CRAWL_ANALYSIS_FILE);
  });
});

void describe('crash during the crawl', () => {
  void it('is recorded in the metadata, not as a finding, and a successful resume clears it', async (t) => {
    const { run, base } = setup(t, { crashAfter: 1 });
    await assert.rejects(run(false), /browser crashed/);
    const runDir = FileManager.findLatestRun('resume.example', base);
    assert.ok(runDir);
    const crash = metadataOf(runDir).crash as { message: string; at: string; stack?: string } | undefined;
    assert.equal(crash?.message, 'browser crashed');
    assert.match(crash?.stack ?? '', /browser crashed/);
    const crashedAnalysis = analysisOf(runDir);
    assert.ok(
      !crashedAnalysis.overall.some((title) => title.startsWith('Audit failed')),
      'no "Audit failed" finding',
    );

    await run(true);
    assert.equal(metadataOf(runDir).crash, undefined, 'cleared once the resumed run finishes');
    const resumed = analysisOf(runDir);
    assert.ok(!resumed.overall.some((title) => title.startsWith('Audit failed')));
    assert.equal(resumed.details['Missing meta description']?.count, 3);
    assert.equal(resumed.details['No CAA record']?.count, 1);
  });
});
