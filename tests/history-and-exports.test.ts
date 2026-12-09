import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { HistoryManager } from '../historyManager';
import { buildComparisonHtml } from '../generateComparison';
import { generateIssuesCSV, generateSummaryCSV } from '../generateCSV';
import { csvCell, csvCellSource, csvText } from '../lib/utils/csv';
import { isLoadedHtmlPage, loadedPageMetric } from '../lib/utils/page-counts';
import { runSettingsOf, settingsDifferences } from '../lib/scoring/run-settings';
import { buildCheckpointMetadata, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { getHistoricalProgress } from '../lib/reports/sections/historical-progress';
import { getPerformanceStats } from '../lib/reports/sections/performance-stats';
import { getExecutiveSummary } from '../lib/reports/sections/executive-summary';
import { calculateChartData, getScripts } from '../lib/reports/sections/scripts';
import { pageH1, pageMetrics } from '../lib/comparison/comparison-audit';
import type { AuditResults, AuditSnapshot, PageInfo, ReportSectionData } from '../lib/types';

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'history-exports-'));
}

/** Audit results as `seo.data` holds them when the history snapshot is saved. */
function auditData(opts: {
  passive?: boolean;
  perf?: boolean;
  limit?: number;
  issues?: Record<string, { count: number; examples: number }>;
}): Partial<AuditResults> {
  const details = Object.fromEntries(
    Object.entries(opts.issues ?? {}).map(([msg, d]) => [
      msg,
      {
        severity: 'high',
        count: d.count,
        examples: Array.from({ length: d.examples }, (_, i) => `https://example.com/p${i}`),
      },
    ]),
  );
  return {
    ...(opts.passive ? { passive: true } : {}),
    ...(opts.limit ? { limit: opts.limit } : {}),
    visual: false,
    agentic: true,
    crawlProfile: { perf: opts.perf === true, network: null, cpu: null },
    analysis: { details, summary: { overallScore: 70, totalIssues: Object.keys(details).length } },
    pageData: { pages: {} },
  } as unknown as Partial<AuditResults>;
}

function snapshot(over: Partial<AuditSnapshot> = {}): AuditSnapshot {
  return {
    timestamp: '2026-11-01T00:00:00.000Z',
    date: '2026-11-01',
    runTimestamp: null,
    summary: {
      overallScore: 70,
      totalIssues: 10,
      criticalCount: 1,
      highCount: 2,
      mediumCount: 3,
      lowCount: 4,
      passRate: 50,
      categoryScores: { seo: 80 },
      totalPages: 5,
      pagesWithErrors: 0,
      sitemapUrls: 5,
    },
    issues: {},
    performance: null,
    technologies: [],
    insights: null,
    quickWins: [],
    ...over,
  };
}

void describe('history: one snapshot per run', () => {
  void it('saving the same run again replaces its snapshot', () => {
    const dir = tmpDir();
    try {
      const m = new HistoryManager('example.com', dir);
      m.addAuditSnapshot(auditData({}), '2026-12-01_10-00-00');
      m.addAuditSnapshot(auditData({}), '2026-12-01_10-00-00');
      m.addAuditSnapshot(auditData({}), '2026-12-01_10-00-00');
      assert.equal(m.getAllAudits().length, 1);
      m.addAuditSnapshot(auditData({}), '2026-12-02_10-00-00');
      assert.equal(m.getAllAudits().length, 2);
      // A restarted run keeps its place in the history.
      m.addAuditSnapshot(auditData({ issues: { 'Missing title': { count: 3, examples: 3 } } }), '2026-12-01_10-00-00');
      const audits = m.getAllAudits();
      assert.deepEqual(
        audits.map((a) => a.runTimestamp),
        ['2026-12-01_10-00-00', '2026-12-02_10-00-00'],
      );
      assert.equal(audits[0].issues['Missing title']?.count, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('snapshots without a run timestamp are still all kept', () => {
    const dir = tmpDir();
    try {
      const m = new HistoryManager('example.com', dir);
      m.addAuditSnapshot(auditData({}));
      m.addAuditSnapshot(auditData({}));
      assert.equal(m.getAllAudits().length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

void describe('history: issue counts', () => {
  void it('stores the affected page count, not the capped example list', () => {
    const m = new HistoryManager('example.com', tmpDir());
    const summary = m.extractIssuesSummary(auditData({ issues: { 'Missing alt text': { count: 250, examples: 100 } } }));
    assert.equal(summary['Missing alt text'].count, 250);
  });

  void it('falls back to the examples when the detail has no count', () => {
    const m = new HistoryManager('example.com', tmpDir());
    const data = {
      analysis: { details: { 'Old finding': { severity: 'low', examples: ['a', 'b'] } } },
    } as unknown as Partial<AuditResults>;
    assert.equal(m.extractIssuesSummary(data)['Old finding'].count, 2);
  });
});

void describe('history: run settings', () => {
  void it('a snapshot records the run settings', () => {
    const dir = tmpDir();
    try {
      const m = new HistoryManager('example.com', dir);
      const snap = m.addAuditSnapshot(auditData({ passive: true, perf: true, limit: 50 }), 'r1');
      assert.deepEqual(snap.settings, {
        perf: true,
        passive: true,
        publicProfile: false,
        visual: false,
        agentic: true,
        limit: 50,
        pageCap: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('the metadata carries the same settings as the results', () => {
    const results = {
      robots: {},
      sitemaps: {},
      visual: true,
      agentic: false,
      limit: 50,
      passive: true,
      crawlProfile: { perf: true, network: null, cpu: null },
      pageCap: { cap: 5000, pagesLoaded: 5000, sitemapUrls: 9000, sitemapHeld: 4000 },
      pageData: {},
    } as unknown as ProgressResults;
    const metadata = buildCheckpointMetadata(results);
    assert.deepEqual(runSettingsOf(metadata), runSettingsOf(results));
    assert.deepEqual(runSettingsOf(metadata), {
      perf: true,
      passive: true,
      publicProfile: false,
      visual: true,
      agentic: false,
      limit: 50,
      pageCap: 5000,
    });
  });

  void it('a passive run is not compared with a full one: no "Fixed: Exposed .git"', () => {
    const dir = tmpDir();
    try {
      const m = new HistoryManager('example.com', dir);
      const full = m.addAuditSnapshot(auditData({ issues: { 'Exposed .git directory': { count: 1, examples: 1 } } }), 'r1');
      const passive = m.addAuditSnapshot(auditData({ passive: true }), 'r2');
      const cmp = m.compareAudits(full, passive);
      assert.equal(cmp.settingsComparable, false);
      assert.equal(cmp.scoresComparable, false);
      assert.match(cmp.settingsNote ?? '', /Different settings \(--passive\)/);
      assert.deepEqual(cmp.fixed, []);
      assert.deepEqual(cmp.newIssues, []);
      assert.deepEqual(cmp.improvements, []);
      assert.deepEqual(cmp.regressions, []);
      assert.equal(cmp.scoreChange, 0);
      assert.equal(cmp.deltaMetrics.totalIssues, 0);
      assert.equal(cmp.classified, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('a quick run vs a --perf run names both settings and shows no deltas', () => {
    const quick = snapshot({ settings: runSettingsOf({ limit: 50, crawlProfile: { perf: false } }) });
    const deep = snapshot({ settings: runSettingsOf({ crawlProfile: { perf: true } }) });
    assert.deepEqual(settingsDifferences(quick.settings, deep.settings), ['--perf', '--limit']);
    const html = buildComparisonHtml('example.com', quick, deep, new HistoryManager('example.com').compareAudits(quick, deep));
    assert.match(html, /Different settings \(--perf, --limit\)/);
    assert.doesNotMatch(html, /<span class="delta /);
  });

  void it('old snapshots without settings are still compared, with a note', () => {
    const old = snapshot({ issues: { 'Missing title': { severity: 'high', count: 2 } } });
    const now = snapshot({ settings: runSettingsOf({ passive: true }) });
    const cmp = new HistoryManager('example.com').compareAudits(old, now);
    assert.equal(cmp.settingsComparable, true);
    assert.match(cmp.settingsNote ?? '', /before run settings were recorded/);
    assert.deepEqual(cmp.fixed, ['Missing title']);
  });

  void it('same settings compare as before', () => {
    const a = snapshot({ settings: runSettingsOf({}), issues: { 'Missing title': { severity: 'high', count: 2 } } });
    const b = snapshot({ settings: runSettingsOf({}) });
    const cmp = new HistoryManager('example.com').compareAudits(a, b);
    assert.equal(cmp.settingsComparable, true);
    assert.equal(cmp.settingsNote, undefined);
    assert.deepEqual(cmp.fixed, ['Missing title']);
  });

  void it('the trend keeps only audits with the latest audit’s settings (and old ones without any)', () => {
    const dir = tmpDir();
    try {
      const m = new HistoryManager('example.com', dir);
      const history = {
        domain: 'example.com',
        audits: [
          snapshot({ date: 'legacy' }),
          snapshot({ date: 'limited', settings: runSettingsOf({ limit: 50 }) }),
          snapshot({ date: 'full-1', settings: runSettingsOf({}) }),
          snapshot({ date: 'full-2', settings: runSettingsOf({}) }),
        ],
      };
      m.saveHistory(history);
      assert.deepEqual(m.generateTrendData()?.labels, ['legacy', 'full-1', 'full-2']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('the HTML history shows no change since a previous audit with other settings', () => {
    const dir = tmpDir();
    try {
      writeFileSync(path.join(dir, 'metadata.json.gz'), zlib.gzipSync(JSON.stringify({ passive: true })));
      const data = {
        jsonData: { analysis: { summary: { overallScore: 90, totalIssues: 3 } } },
        pages: [],
        pageData: { pages: {} },
        trendData: { labels: ['a', 'b'], scores: [70, 90], issues: [10, 3] },
        previousAudit: snapshot({ settings: runSettingsOf({}) }),
        runDir: dir,
      } as unknown as ReportSectionData;
      const html = getHistoricalProgress(data);
      assert.match(html, /The previous audit: Different settings \(--passive\)/);
      assert.doesNotMatch(html, /Score Change/);
      assert.doesNotMatch(html, /Issues Change/);

      // Same settings: the change cards are back.
      writeFileSync(path.join(dir, 'metadata.json.gz'), zlib.gzipSync(JSON.stringify({})));
      const same = getHistoricalProgress(data);
      assert.match(same, /Score Change/);
      assert.match(same, /Issues Change/);
      assert.doesNotMatch(same, /Different settings/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

void describe('CSV cells: one rule for the server and the browser export', () => {
  const cases: unknown[] = [
    'plain',
    '=HYPERLINK("http://evil","x")',
    '+1',
    '-cmd',
    '@SUM(A1)',
    '\tlead',
    '\rlead',
    'a,b',
    'say "hi"',
    'line\nbreak',
    'carriage\rreturn',
    -5,
    0,
    12.5,
    null,
    undefined,
    true,
  ];
  const html: unknown[] = [
    'This page has 81 requests <a href="https://yoast.com/">https://yoast.com/</a>',
    'has 13 resources in the &lt;head&gt; &amp; more',
    '&quot;&amp;amp;x&#39;s &#x41;&#66;',
    null,
  ];

  void it('guards formulas, quotes \\r and keeps numbers as numbers', () => {
    assert.equal(csvCell('=HYPERLINK("http://evil","x")'), `"'=HYPERLINK(""http://evil"",""x"")"`);
    assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(csvCell('\tlead'), "'\tlead");
    assert.equal(csvCell('carriage\rreturn'), '"carriage\rreturn"');
    assert.equal(csvCell(-5), '-5');
    assert.equal(csvCell(null), '');
  });

  void it('turns an HTML example into its text', () => {
    assert.equal(csvText(html[0]), 'This page has 81 requests https://yoast.com/');
    assert.equal(csvText(html[1]), 'has 13 resources in the <head> & more');
    assert.equal(csvText(html[2]), `"&amp;x's AB`);
  });

  void it('the copy embedded in the report gives the same cells', () => {
    const ctx = vm.createContext({});
    vm.runInContext(`${csvCellSource()}\nthis.csvCell = csvCell; this.csvText = csvText;`, ctx);
    const browser = ctx as unknown as { csvCell: (v: unknown) => string; csvText: (v: unknown) => string };
    for (const c of cases) assert.equal(browser.csvCell(c), csvCell(c), String(c));
    for (const h of html) assert.equal(browser.csvText(h), csvText(h), String(h));
  });

  void it('generateCSV issues: page count from the detail, examples as text, formula guarded', () => {
    const csv = generateIssuesCSV({
      analysis: {
        details: {
          '=cmd|title': {
            severity: 'high',
            count: 250,
            examples: ['<a href="https://example.com/a">https://example.com/a</a> title &amp; more'],
          },
        },
      },
    } as never);
    const row = csv.split('\n')[1];
    assert.equal(row, `'=cmd|title,high,250,https://example.com/a title & more`);
  });
});

void describe('HTML report scripts: CSV export', () => {
  const pages: Record<string, PageInfo> = {
    'https://example.com/': { url: 'https://example.com/', status: 200, title: '=1+1' } as PageInfo,
  };
  const jsonData = {
    pageData: { pages },
    analysis: {
      details: { 'Missing alt text': { severity: 'medium', count: 250, examples: ['<a href="u">u</a>'] } },
      summary: { overallScore: 70 },
    },
  };
  const script = getScripts({
    jsonData,
    pages: Object.values(pages),
    pageData: { pages },
    domainName: 'example.com',
    trendData: null,
  } as unknown as ReportSectionData);

  void it('embeds the shared cell rule', () => {
    assert.ok(script.includes(csvCellSource()));
    assert.match(script, /function escapeCSV\(value\) \{\s*return csvCell\(value\);/);
  });

  void it('issue details carry the page count, and the exports read it', () => {
    const json = /const details = (\{.*\});/.exec(script)?.[1];
    assert.ok(json);
    assert.equal(JSON.parse(json)['Missing alt text'].count, 250);
    assert.doesNotMatch(script, /data\.examples\?\.length \|\| 0/);
    assert.match(script, /const affectedCount = data\.count \?\? data\.examples\?\.length \?\? 0;/);
  });

  void it('comparison deltas are compare minus origin, and empty when a side is missing', () => {
    const src = /function csvDelta\(first, second\) \{[\s\S]*?\n {6}\}/.exec(script)?.[0];
    assert.ok(src);
    const ctx = vm.createContext({});
    vm.runInContext(`${src}\nthis.csvDelta = csvDelta;`, ctx);
    const csvDelta = (ctx as unknown as { csvDelta: (a: unknown, b: unknown) => unknown }).csvDelta;
    assert.equal(csvDelta(60, 75), 15);
    assert.equal(csvDelta(undefined, 75), '');
    assert.equal(csvDelta(null, 75), '');
    assert.doesNotMatch(script, /\(summaryData\.overallScore \|\| 0\) - \(compareSummaryData/);
  });
});

void describe('missing values are not zeros', () => {
  const page = (url: string, over: Partial<PageInfo>): PageInfo => ({ url, status: 200, ...over }) as PageInfo;
  const pages = [
    page('https://example.com/a', { TTFB: 400, LCP: 2000, CLS: 0, totalResponseSize: 1000, contentQuality: { wordCount: 800 } as never }),
    page('https://example.com/b', { TTFB: 600, totalResponseSize: 3000, contentQuality: { wordCount: 50 } as never }),
    page('https://example.com/old', { status: 301, redirectOnly: true, TTFB: 50 } as never),
    page('https://example.com/gone', { status: 404, TTFB: 90, LCP: 100, totalResponseSize: 10 }),
    page('https://example.com/file.pdf', { nonHtml: true, totalResponseSize: 999999 } as never),
  ];

  void it('loadedPageMetric reads loaded HTML pages with a finite value only', () => {
    assert.equal(isLoadedHtmlPage(pages[0]), true);
    assert.equal(isLoadedHtmlPage(pages[2]), false);
    assert.equal(isLoadedHtmlPage(pages[3]), false);
    assert.equal(isLoadedHtmlPage(pages[4]), false);
    assert.deepEqual(loadedPageMetric(pages, (p) => p.LCP), [2000]);
    assert.deepEqual(loadedPageMetric(pages, (p) => p.TTFB), [400, 600]);
    assert.deepEqual(loadedPageMetric(pages, (p) => p.CLS, true), [0]);
    assert.deepEqual(loadedPageMetric(pages, (p) => p.totalResponseSize), [1000, 3000]);
  });

  void it('chart averages and word-count buckets', () => {
    const chart = calculateChartData({ pageData: { pages: Object.fromEntries(pages.map((p) => [p.url, p])) } });
    assert.equal(chart.performance.avgLCP, 2000);
    assert.equal(chart.performance.avgTTFB, 500);
    assert.equal(chart.performance.avgCLS, 0);
    assert.equal(chart.wordCountBuckets['Thin (0-100)'], 1, 'only the loaded page with 50 words');
    assert.equal(chart.wordCountBuckets['Long (600-1000)'], 1);
    const none = calculateChartData({ pageData: { pages: { x: page('x', {}) } } });
    assert.equal(none.performance.avgLCP, null);
    assert.equal(none.performance.hasData, false);
  });

  void it('performance statistics average only measured values', () => {
    const html = getPerformanceStats({
      jsonData: { pageData: { pages: Object.fromEntries(pages.map((p) => [p.url, p])) } },
      pages,
      pageData: { pages: {} },
    } as unknown as ReportSectionData);
    assert.match(html, /based on 2 pages with performance data/);
    const lcpCard = html.split('Largest Contentful Paint')[1]?.split('</div> </div>')[0] ?? '';
    // One page measured LCP 2000 ms; the other has none (not a 0 that would halve the average).
    assert.match(lcpCard.replace(/\s+/g, ' '), /<strong>Average:<\/strong> 2000ms/);
  });
});

void describe('two-site comparison', () => {
  void it('per-page metrics come from the fields the crawler writes; missing is null', () => {
    const p = {
      url: 'https://example.com/',
      TTFB: 300,
      LCP: 2100,
      FCP: 900,
      totalResponseSize: 4096,
      totalNumberOfRequests: 42,
      headings: { h1: ['Hello', 'World'], issues: [] },
    } as unknown as PageInfo;
    assert.deepEqual(pageMetrics(p), { LCP: 2100, CLS: null, TTFB: 300, FCP: 900, pageSize: 4096, requestCount: 42 });
    assert.equal(pageH1(p), 'Hello, World');
    assert.equal(pageH1({ url: 'x' } as PageInfo), '');
  });

  void it('category bars skip a category one side did not score', () => {
    const summary = (categoryScores: Record<string, number>) => ({
      analysis: { summary: { overallScore: 70, totalIssues: 1, categoryScores } },
    });
    const html = getExecutiveSummary({
      jsonData: summary({ seo: 80, performance: 72, accessibility: 90, security: 70, technical: 60 }),
      pages: [],
      pageData: { pages: {} },
      comparison: {
        compareJsonData: summary({ seo: 85, accessibility: 90, security: 70, technical: 60 }),
        originDomainName: 'a.com',
        compareDomainName: 'b.com',
      },
    } as unknown as ReportSectionData);
    assert.match(html, /<span>[^<]*SEO<\/span>/);
    assert.doesNotMatch(html, /<span>[^<]*Performance<\/span>/);
  });

  void it('history comparison: an insight missing on one side gets no delta', () => {
    const insights = (brokenOutboundLinks: number | undefined) =>
      ({
        languageMismatches: 1,
        brokenOutboundLinks,
        nearDuplicatePages: 0,
        pagesWithoutCTAs: 0,
        avgJsUnused: null,
        avgCssUnused: null,
      }) as never;
    const a = snapshot({ insights: insights(undefined) });
    const b = snapshot({ insights: insights(4) });
    const html = buildComparisonHtml('example.com', a, b, new HistoryManager('example.com').compareAudits(a, b));
    const card = html.split('Broken Outbound Links</div>')[1]?.split('</div>')[1] ?? '';
    assert.doesNotMatch(card, /class="delta/);
    assert.doesNotMatch(card, /\+4/);
  });
});

void describe('summary.csv', () => {
  void it('labels the overall score and counts the whole sitemap', () => {
    const csv = generateSummaryCSV({
      analysis: { summary: { overallScore: 64 } },
      // `total` is what --limit left; the per-sitemap totals are the sitemap.
      sitemaps: {
        total: 50,
        urls: {},
        'https://example.com/sitemap-1.xml': { total: 900 },
        'https://example.com/sitemap-2.xml': { total: 100 },
      },
    } as never);
    const rows = csv.split('\n');
    assert.ok(rows.includes('Overall score,64'));
    assert.ok(!csv.includes('Overall SEO Score'));
    assert.ok(rows.includes('Total URLs in Sitemap,1000'));
  });
});
