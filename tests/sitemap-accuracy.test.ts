import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parse } from 'node-html-parser';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildAuditModel, buildRowParts } from '../lib/model/build/build-audit-model';
import { writeFixtureRun } from './platform/helpers';

import { THRESHOLDS } from '../lib/constants';
import { fetchSitemapText, SitemapParser } from '../lib/parsers/sitemap-parser';
import { IndexabilityValidator } from '../lib/analyzers/site-wide/indexability-validator';
import {
  AuditOrchestrator,
  bucketSitemapStatuses,
  countHeldBackClaims,
  pagesMissingFromSitemap,
} from '../lib/orchestrators/audit-orchestrator';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import { buildReportMarkdown, buildSitemapUnreadBanner, loadSiteFacts } from '../lib/phase2/phase2-runner';
import { getConfigInfo } from '../lib/reports/sections';
import { getExecutiveSummary } from '../lib/reports/sections/executive-summary';
import { isPartialCrawl } from '../lib/crawler/page-cap';
import { ErrorAggregator } from '../lib/utils/error-aggregator';
import { siteLevelPageCount } from '../lib/seo-data';
import { PageSegmentAnalyzer } from '../lib/analyzers/site-wide/page-segment-analyzer';
import { isSitemapEntry, isSitemapIncomplete, sitemapSize, sitemapUnreadNotice } from '../lib/utils/sitemap-facts';
import type { AuditArtifacts } from '../lib/phase2/types';
import type { PageInfo } from '../lib/types';

const URLSET =
  '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://e.com/a</loc></url></urlset>';
const noSleep = async () => {};

function abortError(): Error {
  const e = new Error('This operation was aborted');
  e.name = 'AbortError';
  return e;
}

void describe('fetchSitemapText', () => {
  void it('retries a timed-out fetch once with a longer timeout', async () => {
    const timeouts: number[] = [];
    const out = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async (_url, { timeoutMs }) => {
        timeouts.push(timeoutMs);
        if (timeouts.length === 1) throw abortError();
        return new Response(URLSET, { status: 200 });
      },
      fetchBrowser: async () => {
        throw new Error('browser must not be used');
      },
    });
    assert.deepStrictEqual(timeouts, [THRESHOLDS.FETCH_TIMEOUT, THRESHOLDS.SITEMAP_RETRY_TIMEOUT]);
    assert.strictEqual(out.failure, undefined);
    assert.match(out.text, /<urlset/);
  });

  void it('retries a CDN gateway error (502/503/504) with the longer timeout', async () => {
    const statuses: number[] = [];
    const out = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async () => {
        const status = statuses.length === 0 ? 504 : 200;
        statuses.push(status);
        return new Response(status === 200 ? URLSET : 'Gateway Timeout', { status });
      },
      fetchBrowser: async () => {
        throw new Error('browser must not be used');
      },
    });
    assert.deepStrictEqual(statuses, [504, 200]);
    assert.strictEqual(out.failure, undefined);
  });

  void it('times out a body that never finishes, not only the headers', async () => {
    const stalled = (signal: AbortSignal) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<urlset>'));
            signal.addEventListener('abort', () => controller.error(abortError()));
          },
        }),
        { status: 200 },
      );
    const started = Date.now();
    const out = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async (_url, { signal }) => stalled(signal),
      fetchBrowser: async () => {
        throw new Error('no browser');
      },
      timeoutsMs: [20, 40],
    });
    assert.deepStrictEqual(out.failure, { reason: 'timeout' });
    assert.ok(Date.now() - started < 2000);
  });

  void it('falls back to the browser after two timeouts', async () => {
    let browserCalls = 0;
    const out = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async () => {
        throw abortError();
      },
      fetchBrowser: async () => {
        browserCalls++;
        return { status: 200, text: URLSET };
      },
    });
    assert.strictEqual(browserCalls, 1);
    assert.strictEqual(out.failure, undefined);
  });

  void it('reports a timeout as our failure when nothing answers', async () => {
    const out = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async () => {
        throw abortError();
      },
      fetchBrowser: async () => {
        throw new Error('no browser');
      },
    });
    assert.deepStrictEqual(out.failure, { reason: 'timeout' });
  });

  void it('treats a refused request (429 challenge, 403) as blocked, not as a broken sitemap', async () => {
    for (const status of [429, 403]) {
      const out = await fetchSitemapText('https://e.com/s.xml', {
        fetchPlain: async () =>
          new Response('<html><title>Just a moment...</title></html>', { status, headers: { server: 'cloudflare' } }),
        fetchBrowser: async () => ({ status, text: '<html>challenge</html>' }),
        sleep: noSleep,
      });
      assert.deepStrictEqual(out.failure, { reason: 'blocked', status });
    }
  });

  void it('keeps a 404 or an HTML page as the file’s own problem (no failure), a 5xx as server-error', async () => {
    const notFound = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async () => new Response('<html>Not found</html>', { status: 404 }),
      fetchBrowser: async () => ({ status: 404, text: '<html>Not found</html>' }),
    });
    assert.strictEqual(notFound.failure, undefined);
    assert.strictEqual(notFound.status, 404);
    const down = await fetchSitemapText('https://e.com/s.xml', {
      fetchPlain: async () => new Response('oops', { status: 502 }),
      fetchBrowser: async () => ({ status: 502, text: 'oops' }),
    });
    assert.deepStrictEqual(down.failure, { reason: 'server-error', status: 502 });
  });
});

void describe('SitemapParser.parseSitemaps with a sitemap that cannot be read', () => {
  const INDEX =
    '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://e.com/page-sitemap.xml</loc></sitemap><sitemap><loc>https://e.com/post-sitemap.xml</loc></sitemap></sitemapindex>';

  void it('records the timed-out sitemap as unread and makes no finding of it', async () => {
    const result = await SitemapParser.parseSitemaps('https://e.com', ['https://e.com/sitemap_index.xml'], {
      fetchPlain: async (url) => {
        if (url.endsWith('sitemap_index.xml')) return new Response(INDEX, { status: 200 });
        if (url.endsWith('page-sitemap.xml')) return new Response(URLSET, { status: 200 });
        throw abortError();
      },
      fetchBrowser: async () => {
        throw new Error('no browser');
      },
    });
    assert.deepStrictEqual(result.unread, [{ url: 'https://e.com/post-sitemap.xml', reason: 'timeout' }]);
    assert.deepStrictEqual(Object.keys(result.urls), ['https://e.com/a']);
    assert.ok(
      !result.errors.some((e) => /post-sitemap|nested sitemap|processing sitemap/i.test(`${e.message} ${e.detail}`)),
      JSON.stringify(result.errors),
    );
  });

  void it('reports a nested 5xx as a finding and as unread', async () => {
    const result = await SitemapParser.parseSitemaps('https://e.com', ['https://e.com/sitemap_index.xml'], {
      fetchPlain: async (url) => {
        if (url.endsWith('sitemap_index.xml')) return new Response(INDEX, { status: 200 });
        if (url.endsWith('page-sitemap.xml')) return new Response(URLSET, { status: 200 });
        return new Response('down', { status: 500 });
      },
      fetchBrowser: async () => ({ status: 500, text: 'down' }),
    });
    assert.deepStrictEqual(result.unread, [
      { url: 'https://e.com/post-sitemap.xml', reason: 'server-error', status: 500 },
    ]);
    assert.ok(result.errors.some((e) => e.message === 'Failed to fetch nested sitemap'));
  });

  const fourChildren = () => {
    const many =
      '<sitemapindex>' +
      ['a', 'b', 'c', 'd'].map((n) => `<sitemap><loc>https://e.com/${n}.xml</loc></sitemap>`).join('') +
      '</sitemapindex>';
    const calls: string[] = [];
    const fetchPlain = async (url: string) => {
      if (url.endsWith('index.xml')) return new Response(many, { status: 200 });
      calls.push(url);
      throw abortError();
    };
    return { calls, fetchPlain };
  };
  const timeoutError = () => Object.assign(new Error('page.goto: Timeout 30000ms exceeded'), { name: 'TimeoutError' });

  void it('after two plain timeouts on a host, its further sitemaps get one short plain try', async () => {
    const { calls, fetchPlain } = fourChildren();
    let browser = 0;
    const result = await SitemapParser.parseSitemaps('https://e.com', ['https://e.com/index.xml'], {
      fetchPlain,
      fetchBrowser: async () => {
        browser++;
        throw timeoutError();
      },
    });
    assert.strictEqual(calls.filter((u) => u.endsWith('/a.xml')).length, 2);
    assert.strictEqual(calls.filter((u) => u.endsWith('/c.xml')).length, 1);
    assert.strictEqual(calls.filter((u) => u.endsWith('/d.xml')).length, 1);
    assert.strictEqual(browser, 2, 'the browser timed out twice there, so it is not tried again');
    assert.strictEqual(result.unread.length, 4);
  });

  void it('keeps the browser for a host whose browser loads did not time out (a bot-protected site)', async () => {
    const { fetchPlain } = fourChildren();
    const tried: string[] = [];
    const result = await SitemapParser.parseSitemaps('https://e.com', ['https://e.com/index.xml'], {
      fetchPlain,
      fetchBrowser: async (url) => {
        tried.push(url);
        return { status: 200, text: URLSET };
      },
    });
    assert.strictEqual(tried.length, 4);
    assert.deepStrictEqual(result.unread, []);
  });

  void it('counts sitemaps not started within the time budget as not read', async () => {
    let clock = 0;
    const result = await SitemapParser.parseSitemaps('https://e.com', ['https://e.com/sitemap_index.xml'], {
      now: () => clock,
      fetchPlain: async (url) => {
        if (url.endsWith('sitemap_index.xml')) return new Response(INDEX, { status: 200 });
        clock += THRESHOLDS.SITEMAP_READ_BUDGET_MS; // the first child uses up the budget
        return new Response(URLSET, { status: 200 });
      },
      fetchBrowser: async () => {
        throw new Error('no browser');
      },
    });
    assert.deepStrictEqual(result.unread, [{ url: 'https://e.com/post-sitemap.xml', reason: 'time-budget' }]);
    assert.deepStrictEqual(Object.keys(result.urls), ['https://e.com/a']);
  });

  void it('still reports a nested sitemap that answers 404 as a finding, without marking the run incomplete', async () => {
    const result = await SitemapParser.parseSitemaps('https://e.com', ['https://e.com/sitemap_index.xml'], {
      fetchPlain: async (url) => {
        if (url.endsWith('sitemap_index.xml')) return new Response(INDEX, { status: 200 });
        if (url.endsWith('page-sitemap.xml')) return new Response(URLSET, { status: 200 });
        return new Response('<html>Not found</html>', { status: 404 });
      },
      fetchBrowser: async () => ({ status: 404, text: '<html>Not found</html>' }),
    });
    assert.deepStrictEqual(result.unread, []);
    assert.ok(result.errors.some((e) => e.message === 'Failed to fetch nested sitemap'));
  });
});

const page = (extra: Partial<PageInfo>): PageInfo =>
  ({ status: 200, foundIn: 'discovered', indexability: { isIndexable: true }, ...extra }) as unknown as PageInfo;

void describe('"not in sitemap" claims with an incomplete sitemap', () => {
  const sitemaps = { urls: {}, total: 0, unread: [{ url: 'https://e.com/post-sitemap.xml', reason: 'timeout' }] };

  void it('isSitemapIncomplete reads sitemaps.unread', () => {
    assert.strictEqual(isSitemapIncomplete(sitemaps), true);
    assert.strictEqual(isSitemapIncomplete({ urls: {}, total: 0 }), false);
  });

  void it('IndexabilityValidator makes no "missing from sitemap" claim', () => {
    const pages = { 'https://e.com/post': page({}) };
    const sitemap = { 'https://e.com/a': true };
    const full = IndexabilityValidator.validateIndexabilityCrawlability(pages, sitemap);
    assert.ok(full.issues.some((i) => i.message === 'Indexable pages missing from sitemap'));
    const partial = IndexabilityValidator.validateIndexabilityCrawlability(pages, sitemap, { sitemapIncomplete: true });
    assert.ok(!partial.issues.some((i) => i.message === 'Indexable pages missing from sitemap'));
  });

  void it('an unread sitemap makes the crawl partial, so no orphan claims', () => {
    const fullCrawl = { lead: false, sitemapUrlsHeld: 0, urlsLeftUnloaded: 0, frontierLost: false };
    assert.strictEqual(isPartialCrawl(fullCrawl), false);
    assert.strictEqual(isPartialCrawl({ ...fullCrawl, sitemapIncomplete: true }), true);
  });

  void it('the run notice names the sitemap and the reason, in the Phase 2 report too', () => {
    const notice = sitemapUnreadNotice(sitemaps);
    assert.match(notice, /post-sitemap\.xml \(timed out twice\)/);
    assert.match(notice, /no "not in sitemap" or orphan-page claims/);
    const md = buildSitemapUnreadBanner({ metadata: { sitemaps } } as unknown as Pick<AuditArtifacts, 'metadata'>);
    assert.match(md, /^> \*\*Sitemap not fully read\.\*\*/);
    assert.strictEqual(
      buildSitemapUnreadBanner({ metadata: { sitemaps: { urls: {}, total: 1 } } } as unknown as Pick<
        AuditArtifacts,
        'metadata'
      >),
      '',
    );
  });
});

void describe('pagesMissingFromSitemap', () => {
  const sitemap = { 'https://e.com/a': true };

  void it('lists discovered indexable pages the sitemap does not list', () => {
    assert.deepStrictEqual(pagesMissingFromSitemap({ 'https://e.com/b': page({}) }, sitemap), ['https://e.com/b']);
  });

  void it('skips noindex pages, read from indexability (page.noindex is not set by the crawler)', () => {
    const search = page({
      indexability: { isIndexable: false, hasNoindexTag: true } as PageInfo['indexability'],
    });
    assert.deepStrictEqual(pagesMissingFromSitemap({ 'https://e.com/search': search }, sitemap), []);
    const viaMeta = page({ metaRobots: 'noindex, follow' });
    assert.deepStrictEqual(pagesMissingFromSitemap({ 'https://e.com/s2': viaMeta }, sitemap), []);
  });
});

void describe('HTML report run notice for an unread sitemap', () => {
  const data = (sitemaps: Record<string, unknown>) =>
    ({
      jsonData: {
        analysis: { details: {}, bySeverity: {}, summary: { overallScore: 70, categoryScores: {} } },
        pageData: { pages: { 'https://e.com/': { url: 'https://e.com/' } } },
        sitemaps,
      },
      pages: [{ url: 'https://e.com/' }],
    }) as unknown as Parameters<typeof getExecutiveSummary>[0];

  void it('shows the notice at the top of the executive summary', () => {
    const html = getExecutiveSummary(
      data({ urls: {}, total: 1, unread: [{ url: 'https://e.com/post-sitemap.xml', reason: 'blocked', status: 429 }] }),
    );
    assert.match(html, /Sitemap not fully read/);
    assert.match(html, /post-sitemap\.xml \(refused by the site \(HTTP 429\)\)/);
  });

  void it('shows nothing when every sitemap was read', () => {
    assert.doesNotMatch(getExecutiveSummary(data({ urls: {}, total: 1 })), /Sitemap not fully read/);
  });
});

void describe('"Pages in sitemap are marked noindex" and soft 404s', () => {
  const sitemap = { 'https://e.com/gone': true, 'https://e.com/real': true };
  const noindexPage = (soft404: boolean) =>
    ({
      status: 200,
      indexability: {
        isIndexable: false,
        hasNoindexTag: true,
        blockingFactors: ['Meta robots: noindex'],
        statusCode: 200,
      },
      ...(soft404 ? { soft404: { isSoft404: true } } : {}),
    }) as unknown as PageInfo;

  void it('does not report a soft 404 that carries noindex (that is correct for an error page)', () => {
    const r = IndexabilityValidator.validateIndexabilityCrawlability(
      { 'https://e.com/gone': noindexPage(true), 'https://e.com/real': noindexPage(false) },
      sitemap,
    );
    const finding = r.issues.find((i) => i.message === 'Pages in sitemap are marked noindex');
    assert.ok(finding);
    assert.strictEqual(finding.pages, 1);
    assert.doesNotMatch(finding.detail ?? '', /e\.com\/gone/);
  });

  const li = (u: string) => `<li><a href="${u}">${u}</a></li>`;

  void it('a site-wide example loses only its defective pages; the finding stays while real pages remain', () => {
    const agg = new ErrorAggregator();
    const urls = Array.from({ length: 12 }, (_, i) => `https://e.com/p${i}`);
    const soft = 'https://e.com/soft';
    agg.addError(
      'Duplicate title tags',
      `13 pages share one title:<ul>${[...urls, soft].map(li).join('')}</ul>`,
      'medium',
      undefined,
      13,
    );
    agg.suppressExamplesByUrl(new Set([soft]));
    const d = agg.getData().details['Duplicate title tags'];
    assert.ok(d, 'a 12-page group with one soft 404 is still reported');
    assert.strictEqual(d.count, 12);
    assert.match(d.examples[0], /^12 pages share one title/);
    assert.doesNotMatch(d.examples[0], /e\.com\/soft/);
    assert.deepStrictEqual(d.siteReach?.pages, [12]);
    assert.strictEqual(d.siteReach?.count, 12);
  });

  void it('a truncated list ("showing 5 of 20") loses the one defective page it names, not its 5 links', () => {
    const agg = new ErrorAggregator();
    const shown = ['https://e.com/soft', 'https://e.com/a', 'https://e.com/b', 'https://e.com/c', 'https://e.com/d'];
    agg.addError('Y', `20 page(s) are slow (showing 5 of 20):<ul>${shown.map(li).join('')}</ul>`, 'low', undefined, 20);
    agg.suppressExamplesByUrl(new Set(['https://e.com/soft']));
    const d = agg.getData().details.Y;
    assert.strictEqual(d.count, 19);
    assert.match(d.examples[0], /^19 page\(s\) are slow \(showing 4 of 19\)/);
  });

  void it('an example whose pages are all defective is removed, and the finding with it', () => {
    const agg = new ErrorAggregator();
    const urls = ['https://e.com/a', 'https://e.com/b', 'https://e.com/c'];
    agg.addError(
      'Pages in sitemap are marked noindex',
      `3 page(s) …:<ul>${urls.map(li).join('')}</ul>`,
      'critical',
      undefined,
      3,
    );
    agg.suppressExamplesByUrl(new Set(urls));
    assert.strictEqual(agg.getData().details['Pages in sitemap are marked noindex'], undefined);
  });

  void it('keeps per-page examples counting one page each, and the site-wide record in step', () => {
    const agg = new ErrorAggregator();
    agg.addError('X', 'on https://e.com/a', 'low');
    agg.addError('X', 'on https://e.com/b', 'low');
    agg.addError(
      'X',
      '2 page(s): <a href="https://e.com/c">c</a>, <a href="https://e.com/d">d</a>',
      'low',
      undefined,
      2,
    );
    agg.addError('X', '1 page(s): <a href="https://e.com/e">e</a>', 'low', undefined, 1);
    assert.strictEqual(agg.getData().details.X.count, 5);
    agg.suppressExamplesByUrl(new Set(['https://e.com/a', 'https://e.com/c', 'https://e.com/e']));
    const d = agg.getData().details.X;
    assert.strictEqual(d.count, 2);
    assert.deepStrictEqual(d.siteReach, {
      count: 1,
      examples: ['1 page(s): <a href="https://e.com/d">d</a>'],
      pages: [1],
    });
  });

  void it('a checkpoint from before per-example counts falls back to the recorded reach', () => {
    const urls = ['https://e.com/a', 'https://e.com/b'];
    const example = `2 page(s):<ul>${urls.map(li).join('')}</ul>`;
    const agg = new ErrorAggregator({
      overall: ['Z'],
      details: { Z: { severity: 'low', count: 2, examples: [example], siteReach: { count: 2, examples: [example] } } },
      bySeverity: { low: ['Z [low]'] },
    } as unknown as ConstructorParameters<typeof ErrorAggregator>[0]);
    agg.suppressExamplesByUrl(new Set(['https://e.com/a']));
    assert.strictEqual(agg.getData().details.Z.count, 1);
  });
});

void describe('bucketSitemapStatuses: refused requests are not broken sitemap URLs', () => {
  const p = (status: number) => ({ status }) as unknown as PageInfo;

  void it('puts 401/403/429/999 and challenged URLs in "blocked", real 404/410 in notFound', () => {
    const pages = {
      'https://e.com/ok': p(200),
      'https://e.com/gone': p(404),
      'https://e.com/deleted': p(410),
      'https://e.com/waf': p(403),
      'https://e.com/rate': p(429),
      'https://e.com/auth': p(401),
      'https://e.com/li': p(999),
      'https://e.com/chl': p(503),
      'https://e.com/down': p(500),
    };
    const b = bucketSitemapStatuses(pages, [...Object.keys(pages), 'https://e.com/never'], {
      'challenge-503': ['https://e.com/chl'],
      '503': [],
    });
    assert.deepStrictEqual(b.notFound, ['https://e.com/gone', 'https://e.com/deleted']);
    assert.deepStrictEqual(b.blocked.sort(), [
      'https://e.com/auth',
      'https://e.com/chl',
      'https://e.com/li',
      'https://e.com/rate',
      'https://e.com/waf',
    ]);
    assert.deepStrictEqual(b.serverError, ['https://e.com/down']);
    assert.deepStrictEqual(b.notCrawled, ['https://e.com/never']);
  });
});

void describe('sitemapSize: readers show the whole sitemap, not the URLs a page cap took', () => {
  void it('uses the page cap record, the quick scan record, allUrls, then per-sitemap totals', () => {
    assert.deepStrictEqual(sitemapSize({ sitemaps: { total: 36 }, pageCap: { sitemapUrls: 1681 } }), {
      listed: 1681,
      selected: 36,
      limitedBy: 'page cap',
    });
    assert.deepStrictEqual(sitemapSize({ sitemaps: { total: 20 }, leadScan: { sitemapTotal: 900 } }), {
      listed: 900,
      selected: 20,
      limitedBy: 'quick scan',
    });
    assert.deepStrictEqual(sitemapSize({ sitemaps: { total: 5, allUrls: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] } }), {
      listed: 7,
      selected: 5,
      limitedBy: 'page limit',
    });
    assert.deepStrictEqual(sitemapSize({ sitemaps: { 'https://e.com/s.xml': { total: 12 } } }), {
      listed: 12,
      selected: 0,
      limitedBy: 'page limit',
    });
    assert.deepStrictEqual(sitemapSize({ sitemaps: { total: 10, urls: {} } }), {
      listed: 10,
      selected: 10,
      limitedBy: null,
    });
  });

  void it('prefers allUrls over the page cap record, and names --exclude as "excluded"', () => {
    const all = Array.from({ length: 50 }, (_, i) => `https://e.com/${i}`);
    assert.strictEqual(sitemapSize({ sitemaps: { total: 10, allUrls: all }, pageCap: { sitemapUrls: 40 } }).listed, 50);
    assert.deepStrictEqual(sitemapSize({ sitemaps: { total: 45, allUrls: all, excluded: 5 } }), {
      listed: 50,
      selected: 45,
      limitedBy: 'excluded',
    });
    assert.strictEqual(sitemapSize({ sitemaps: { total: 20, allUrls: all, excluded: 5 } }).limitedBy, 'page limit');
  });

  void it('a single-page audit is not "1 of 1,715 loaded"', () => {
    const run = {
      singlePage: { url: 'https://e.com/a', inSitemap: true },
      sitemaps: { total: 1, 'https://e.com/s.xml': { total: 1715 } },
    };
    assert.deepStrictEqual(sitemapSize(run), { listed: 1, selected: 1, limitedBy: null });
  });

  const capped = () => {
    const urls = Object.fromEntries(['a', 'b', 'c'].map((p) => [`https://e.com/${p}`, {}]));
    const records = Object.fromEntries(
      Object.keys(urls).map((u) => [u, { url: u, status: 200 } as unknown as PageInfo]),
    );
    return getConfigInfo({
      jsonData: {
        sitemaps: { total: 3, urls },
        pageCap: { cap: 4, pagesLoaded: 3, sitemapUrls: 1000, sitemapHeld: 997 },
      },
      pages: Object.values(records),
      pageData: { pages: records, byError: {} } as unknown as Parameters<typeof getConfigInfo>[0]['pageData'],
    });
  };

  void it('the HTML coverage card says "3 of 1,000 loaded (page cap)", never "Every sitemap URL loaded"', () => {
    const html = capped();
    assert.doesNotMatch(html, /Every sitemap URL loaded/);
    assert.match(html, /3 of 1,000 sitemap URLs loaded \(page cap\)/);
    assert.match(html, /Sitemap URLs:<\/span> 1,000/);
    assert.match(html, /997 were not taken this run \(page cap\)/);
    assert.match(html, /Total URLs:<\/span> 1,000/);
  });

  void it('the Phase 2 stats show the whole sitemap', () => {
    const md = buildReportMarkdown({
      runDir: '/nonexistent/sitemap-size',
      manifest: {
        version: 1,
        format: 'multi',
        domain: 'e.com',
        created: '2026-01-01T00:00:00.000Z',
        progress: { processedPages: [], totalWithoutError: 3, totalWithError: 0, byError: {}, attempts: {} },
      },
      metadata: {
        sitemaps: { total: 36 },
        pageCap: { cap: 40, pagesLoaded: 40, sitemapUrls: 1681, sitemapHeld: 1645 },
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: { categoryScores: {} } },
    } as unknown as AuditArtifacts);
    assert.match(md, /\*\*Sitemap entries:\*\* 1681 \(36 taken this run, page cap\)/);
    assert.match(md, /sitemap listed 1681/);
    assert.doesNotMatch(md, /Sitemap entries:\*\* 36\b/);
  });
});

void describe('"Site-wide: N of M pages" counts only pages the finding can be about', () => {
  void it('siteLevelPageCount leaves out soft-404 / broken-pagination pages that were analysed', () => {
    const pages = {
      'https://e.com/a': { status: 200 },
      'https://e.com/soft': { status: 200 },
      'https://e.com/tail': { status: 200 },
      'https://e.com/gone': { status: 404 },
    };
    // /gone is not in totalWithoutError, so it is not taken off; a repeated URL counts once.
    assert.strictEqual(
      siteLevelPageCount(3, pages, [
        'https://e.com/soft',
        'https://e.com/tail',
        'https://e.com/soft',
        'https://e.com/gone',
      ]),
      1,
    );
    assert.strictEqual(siteLevelPageCount(3, pages, []), 3);
  });

  void it('the collapsed entry reads "24 of 24", not "24 of 33", when 9 pages were soft 404s', () => {
    const agg = new ErrorAggregator();
    for (let i = 0; i < 24; i++)
      agg.addError('Missing Permissions-Policy header', `none on https://e.com/p${i}`, 'medium');
    const pages: Record<string, { status: number }> = {};
    const soft = Array.from({ length: 9 }, (_, i) => `https://e.com/soft${i}`);
    for (const u of soft) pages[u] = { status: 200 };
    agg.collapseSiteLevelFindings(siteLevelPageCount(33, pages, soft));
    const d = agg.getData().details['Missing Permissions-Policy header'];
    assert.match(d.examples[0], /^Site-wide: 24 of 24 crawled pages/);
  });
});

void describe('page segments: no second report of the same error pages, no internal segment names', () => {
  const pages: Record<string, PageInfo> = {};
  for (let i = 0; i < 6; i++)
    pages[`https://e.com/pages/x${i}`] = { status: 404, wordCount: 10 } as unknown as PageInfo;
  for (let i = 0; i < 6; i++)
    pages[`https://e.com/blog/post${i}`] = { status: 200, wordCount: 900 } as unknown as PageInfo;
  for (let i = 0; i < 6; i++) pages[`https://e.com/misc${i}`] = { status: 200, wordCount: 20 } as unknown as PageInfo;

  void it('makes no "High error rate in …" finding (the 4xx/5xx findings already list those pages)', () => {
    const { issues } = PageSegmentAnalyzer.analyzeSegments(pages);
    assert.ok(
      !issues.some((i) => /High error rate/.test(i.message ?? '')),
      JSON.stringify(issues.map((i) => i.message)),
    );
  });

  void it('never names the "Other Pages" catch-all in a finding', () => {
    const { issues } = PageSegmentAnalyzer.analyzeSegments(pages);
    assert.ok(!issues.some((i) => /Other Pages/.test(`${i.message} ${i.detail}`)));
  });
});

void describe('sitemap trailing-slash inconsistency', () => {
  const run = (locs: string[]) => {
    const xml = `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`;
    const result = { sitemaps: {}, urls: {}, total: 0, errors: [], unread: [] };
    SitemapParser.processSitemap(
      parse(xml).querySelectorAll('url') as unknown as Parameters<typeof SitemapParser.processSitemap>[0],
      'https://e.com',
      'https://e.com/sitemap.xml',
      result as unknown as Parameters<typeof SitemapParser.processSitemap>[3],
    );
    return (result.errors as Array<{ message: string; detail: string; severity: string }>).filter((e) =>
      /trailing slash/i.test(e.message),
    );
  };

  void it('is a LOW finding with a detail that names the URLs of the less common form', () => {
    const [f, ...rest] = run(['https://e.com/a/', 'https://e.com/b/', 'https://e.com/c']);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(f.message, 'Trailing slash inconsistencies in sitemap');
    assert.strictEqual(f.severity, 'low');
    assert.match(f.detail, /2 page\(s\) with a trailing slash and 1 without one/);
    assert.match(f.detail, /href="https:\/\/e\.com\/c"/);
    assert.doesNotMatch(`${f.message} ${f.detail}`, /withTrailingSlash|withoutTrailing|LSlash/);
  });

  void it('does not count the homepage "/" or files', () => {
    assert.deepStrictEqual(
      run(['https://e.com/', 'https://e.com/about', 'https://e.com/team', 'https://e.com/feed.xml']),
      [],
    );
    assert.deepStrictEqual(run(['https://e.com', 'https://e.com/about/', 'https://e.com/guide.pdf']), []);
  });
});

void describe('other readers of sitemap membership and size', () => {
  const origin = 'https://fixture.example';
  const rewrite = (runDir: string, file: string, change: (v: Record<string, unknown>) => void) => {
    const p = path.join(runDir, file);
    const v = JSON.parse(gunzipSync(readFileSync(p)).toString()) as Record<string, unknown>;
    change(v);
    writeFileSync(p, gzipSync(JSON.stringify(v)));
  };
  const fixture = (sitemaps: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const run = writeFixtureRun();
    rewrite(run.runDir, 'metadata.json.gz', (m) => Object.assign(m, { sitemaps }, extra));
    rewrite(run.runDir, 'pages/batch_0001.json.gz', (b) => {
      const pages = b.pages as Record<string, Record<string, unknown>>;
      for (const [url, page] of Object.entries(pages))
        page.foundIn = url === `${origin}/blog` ? 'discovered' : 'sitemap';
    });
    return run;
  };
  const urls = ['/', '/about', '/pricing', '/contact'].map((p) => `${origin}${p}`);

  void it('platform model: inSitemap is unknown for a discovered page while a sitemap is unread, and unread is carried', () => {
    const run = fixture({
      urls: Object.fromEntries(urls.map((u) => [u, {}])),
      total: 4,
      unread: [{ url: `${origin}/post-sitemap.xml`, reason: 'timeout' }],
    });
    try {
      const { pages } = buildRowParts(run.runDir);
      assert.strictEqual(pages.find((p) => p.url === `${origin}/blog`)?.inSitemap, null);
      assert.strictEqual(pages.find((p) => p.url === `${origin}/about`)?.inSitemap, true);
      const doc = buildAuditModel({ runDir: run.runDir, auditId: '00000000-0000-4000-8000-000000000002' });
      assert.deepStrictEqual(doc.sitemaps.unread, [{ url: `${origin}/post-sitemap.xml`, reason: 'timeout' }]);
    } finally {
      run.cleanup();
    }
  });

  void it('platform model and scan quality give the whole sitemap size, not the URLs a page cap took', () => {
    const run = fixture(
      { urls: Object.fromEntries(urls.map((u) => [u, {}])), total: 4 },
      { pageCap: { cap: 5, pagesLoaded: 5, sitemapUrls: 900, sitemapHeld: 896 } },
    );
    try {
      const doc = buildAuditModel({ runDir: run.runDir, auditId: '00000000-0000-4000-8000-000000000003' });
      assert.strictEqual(doc.sitemaps.total, 900);
      assert.strictEqual(doc.scanQuality.sitemapTotal, 900);
      const { pages } = buildRowParts(run.runDir);
      assert.strictEqual(pages.find((p) => p.url === `${origin}/blog`)?.inSitemap, false);
    } finally {
      run.cleanup();
    }
  });

  void it('Phase 2 evidence panel: membership from allUrls, and unknown while a sitemap is unread', () => {
    const run = fixture({ urls: { [urls[0]]: {} }, total: 1, allUrls: urls });
    try {
      const facts = loadSiteFacts(run.runDir, urls);
      assert.ok(facts?.sitemap?.size === 4, 'held URLs count as in the sitemap');
    } finally {
      run.cleanup();
    }
    const unread = fixture({
      urls: { [urls[0]]: {} },
      total: 1,
      unread: [{ url: `${origin}/s.xml`, reason: 'blocked' }],
    });
    try {
      assert.strictEqual(loadSiteFacts(unread.runDir, urls)?.sitemap, null);
    } finally {
      unread.cleanup();
    }
  });
});

void describe('review follow-ups', () => {
  void it('held-back orphans count only when the crawl is not partial for another reason', () => {
    const pages = { 'https://e.com/b': page({}) };
    const membership = { 'https://e.com/a': true };
    assert.deepStrictEqual(countHeldBackClaims(pages, membership, 18, { partialOtherwise: true }), {
      notInSitemap: 1,
      orphans: 0,
    });
    assert.deepStrictEqual(countHeldBackClaims(pages, membership, 3, {}), { notInSitemap: 1, orphans: 3 });
    assert.deepStrictEqual(countHeldBackClaims(pages, membership, 3, { singlePage: true }), {
      notInSitemap: 0,
      orphans: 3,
    });
  });

  void it('rewrites "N of M pages" and a link list whose only shown link goes', () => {
    const agg = new ErrorAggregator();
    agg.addError(
      'A',
      '3 of 10 pages have X. Pages: <a href="https://e.com/s">https://e.com/s</a> and 2 more.',
      'low',
      undefined,
      3,
    );
    agg.suppressExamplesByUrl(new Set(['https://e.com/s']));
    const d = agg.getData().details.A;
    assert.strictEqual(d.count, 2);
    assert.strictEqual(d.examples[0], '2 of 9 pages have X. Pages: 2 pages.');
  });

  void it('drops an empty "Pages: ." when the only listed page goes', () => {
    const agg = new ErrorAggregator();
    agg.addError('B', '2 page(s) have X. Pages: <a href="https://e.com/s">https://e.com/s</a>.', 'low', undefined, 2);
    agg.suppressExamplesByUrl(new Set(['https://e.com/s']));
    assert.strictEqual(agg.getData().details.B.examples[0], '1 page(s) have X.');
  });

  void it('a page named by a per-page example and a site-wide restatement is taken out once', () => {
    const agg = new ErrorAggregator();
    for (const p of ['a', 'b', 'c']) agg.addError('C', `missing on https://e.com/${p}`, 'low');
    const list = ['a', 'b', 'c'].map((p) => `<li><a href="https://e.com/${p}">x</a></li>`).join('');
    agg.addError('C', `3 page(s):<ul>${list}</ul>`, 'low', undefined, 3, true);
    assert.strictEqual(agg.getData().details.C.count, 3);
    agg.suppressExamplesByUrl(new Set(['https://e.com/a']));
    assert.strictEqual(agg.getData().details.C.count, 2);
  });

  void it('two per-page examples on one defective page still lower the count by one each', () => {
    const agg = new ErrorAggregator();
    agg.addError('Images without alt', 'https://e.com/soft — <img src="https://e.com/1.png">', 'low');
    agg.addError('Images without alt', 'https://e.com/soft — <img src="https://e.com/2.png">', 'low');
    agg.addError('Images without alt', 'https://e.com/real — <img src="https://e.com/3.png">', 'low');
    agg.suppressExamplesByUrl(new Set(['https://e.com/soft']));
    const d = agg.getData().details['Images without alt'];
    assert.strictEqual(d.count, 1);
    assert.strictEqual(d.examples.length, 1);
  });

  void it('sitemaps skipped for time are not sent back for a re-run', () => {
    const only = sitemapUnreadNotice({ unread: [{ url: 'https://e.com/x.xml', reason: 'time-budget' }] });
    assert.match(only, /x\.xml \(not read: time limit\)/);
    assert.match(only, /They were skipped because reading the sitemaps reached the audit's 10-minute limit\./);
    assert.doesNotMatch(only, /Re-run/);
    const mixed = sitemapUnreadNotice({
      unread: [
        { url: 'https://e.com/x.xml', reason: 'time-budget' },
        { url: 'https://e.com/y.xml', reason: 'timeout' },
      ],
    });
    assert.match(mixed, /1 of them were skipped .* Re-run the audit to check the others\./);
  });
});

void describe('unread sitemaps in the reports and across a resume', () => {
  const unread = [{ url: 'https://e.com/post-sitemap.xml', reason: 'timeout' }];

  void it('the notice says how many claims were held back', () => {
    const notice = sitemapUnreadNotice({ unread, heldBack: { notInSitemap: 3, orphans: 2 } });
    assert.match(
      notice,
      /Left out for that reason: 3 page\(s\) as missing from the sitemap and 2 page\(s\) as orphaned\./,
    );
    assert.doesNotMatch(sitemapUnreadNotice({ unread, heldBack: { notInSitemap: 0, orphans: 0 } }), /Left out/);
    assert.strictEqual(isSitemapEntry({ heldBack: { notInSitemap: 1 } }, 'heldBack'), false);
  });

  void it('the HTML cards name the unread sitemap and do not claim every sitemap URL loaded', () => {
    const urls = { 'https://e.com/a': {} };
    const records = { 'https://e.com/a': { url: 'https://e.com/a', status: 200 } as unknown as PageInfo };
    const html = getConfigInfo({
      jsonData: { sitemaps: { total: 1, urls, unread, 'https://e.com/page-sitemap.xml': { total: 1 } } },
      pages: Object.values(records),
      pageData: { pages: records, byError: {} } as unknown as Parameters<typeof getConfigInfo>[0]['pageData'],
    });
    assert.doesNotMatch(html, /Every sitemap URL loaded as a page/);
    assert.match(html, /Every sitemap URL that was read loaded as a page/);
    assert.match(html, /Not read during this audit: https:\/\/e\.com\/post-sitemap\.xml/);
  });

  void it('a resumed run (--proceed) restores sitemaps.unread from the checkpoint', async () => {
    const fm = new FileManager('e.com', mkdtempSync(path.join(tmpdir(), 'sitemap-unread-')), 'run');
    const results = {
      robots: {},
      sitemaps: { urls: { 'https://e.com/a': {} }, total: 1, unread, heldBack: { notInSitemap: 2, orphans: 0 } },
      timing: {},
      pageData: {
        pages: { 'https://e.com/a': { url: 'https://e.com/a', status: 200 } as PageInfo },
        processedPages: new Set(['https://e.com/a']),
        totalWithoutError: 1,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    await new ProgressManager(fm).saveProgress(results as unknown as ProgressResults);
    const { results: restored } = await new ProgressManager(fm).loadProgress('e.com', fm.runDir);
    assert.deepStrictEqual((restored.sitemaps as { unread?: unknown }).unread, unread);
    assert.strictEqual(isSitemapIncomplete(restored.sitemaps), true);
  });

  void it('a single-page run whose page is not in the sitemaps that were read: inSitemap unknown, no finding', async () => {
    const findings: string[] = [];
    const results = {
      sitemaps: { urls: { 'https://e.com/b': {} }, total: 1, unread },
      pageData: {
        pages: {} as Record<string, PageInfo>,
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
    } as unknown as Parameters<typeof AuditOrchestrator.analyzePages>[0]['results'];
    await AuditOrchestrator.analyzePages({
      results,
      crawlerEngine: {
        crawlPages: async (opts: Record<string, unknown>) => {
          for (const url of opts.pagesToCrawl as string[])
            results.pageData.pages[url] = { url, status: 200 } as PageInfo;
          return { alternatesErrors: [], isMultiLang: false, failedPages: [] };
        },
        finalizeIncomingLinks: () => {},
      },
      incomingLinksTracking: new Map(),
      saveError: (message: string) => findings.push(message),
      resultsDir: mkdtempSync(path.join(tmpdir(), 'single-unread-')),
      origin: 'https://e.com',
      singlePage: 'https://e.com/a',
    });
    assert.strictEqual(results.singlePage?.inSitemap, null);
    assert.ok(!findings.includes('Some URLs are not listed in sitemap'));
  });
});
