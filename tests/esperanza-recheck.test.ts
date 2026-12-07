// False findings from the esperanzahomes.com recheck (2026-12-04 audits).
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse as parseHtml } from 'node-html-parser';
import { collectLinks } from '../lib/crawler/page-data-builder';
import { canonicalNamesPage, PaginationAnalyzer } from '../lib/analyzers/seo/pagination-analyzer';
import { UrlArchitectureAnalyzer } from '../lib/analyzers/seo/url-architecture-analyzer';
import { RobotsParser } from '../lib/parsers/robots-parser';
import { runAnalyzers } from '../lib/crawler/analyzer-runner';
import type { ChromePage, PageInfo } from '../lib/types';
import type { CrawlerInternalOptions } from '../lib/crawler/crawler-types';

function rejected(): Promise<never> {
  const promise = Promise.reject(new Error('no browser in unit tests'));
  promise.catch(() => undefined);
  return promise;
}

// Every page method rejects, and pageData is a fresh { url } as the crawler passes it.
const chromePage = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : rejected) }) as ChromePage;

void describe('protocol-relative links are not internal paths', () => {
  void it('`//maps.google.com/...` is not crawled as /maps.google.com/ on the site', () => {
    const collectedURLs = new Set<string>();
    const incoming = new Map<string, Set<string>>();
    collectLinks(
      {
        parsedPage: parseHtml(
          '<a href="//maps.google.com/maps?q=26.3,-98.1">Map</a><a href="//site.com/about/">About</a>',
        ) as never,
        url: 'https://site.com/home/',
        results: { pageData: {} } as never,
        incomingLinksTracking: incoming,
        collectedURLs,
        uniquePages: new Set(),
        crawlFrontierKeys: new Set(),
        pagesToCrawl: [],
        addMissing: false,
        discoveredLinksSource: new Map(),
        sitemapUrls: {},
        paginationSeriesCounts: new Map(),
      },
      'https://site.com',
      {},
      () => {},
    );
    const urls = [...collectedURLs];
    assert.ok(!urls.some((u) => u.includes('site.com/maps.google.com')), urls.join(', '));
    assert.ok(
      urls.some((u) => u.startsWith('https://site.com/about')),
      'same-host // link stays internal',
    );
  });
});

void describe('paginated canonical', () => {
  void it('a canonical that drops a non-page parameter still names the page', () => {
    assert.ok(canonicalNamesPage('https://s.com/blog/?page=3', 'https://s.com/blog/?i=0&page=3'));
    assert.ok(canonicalNamesPage('/blog/?page=3', 'https://s.com/blog/?i=0&page=3'));
  });
  void it('a canonical to page 1 or another page does not', () => {
    assert.ok(!canonicalNamesPage('https://s.com/blog/', 'https://s.com/blog/?page=3'));
    assert.ok(!canonicalNamesPage('https://s.com/blog/?page=2', 'https://s.com/blog/?page=3'));
    assert.ok(!canonicalNamesPage('https://s.com/blog/?page=3&x=1', 'https://s.com/blog/?page=3'));
  });
  void it('a dropped parameter equal to the page number is fine when the canonical keeps the page number', () => {
    assert.ok(canonicalNamesPage('/blog/?page=3', 'https://s.com/blog/?cat=3&page=3', 3));
    assert.ok(canonicalNamesPage('/blog/?page=2', 'https://s.com/blog/?sort=2&page=2', 2));
    assert.ok(canonicalNamesPage('https://s.com/blog/page/2/', 'https://s.com/blog/page/2/?ref=2', 2));
    assert.ok(canonicalNamesPage('/shop?start=24', 'https://s.com/shop?brand=2&start=24', 2));
    assert.ok(canonicalNamesPage('/shop?paged=3', 'https://s.com/shop?cat=3&paged=3', 3));
    assert.ok(canonicalNamesPage('/shop?pagenum=3', 'https://s.com/shop?cat=3&pagenum=3', 3));
    assert.ok(canonicalNamesPage('/shop?pg=2', 'https://s.com/shop?size=2&pg=2', 2));
  });
  void it('a dropped parameter holding the page number is reported when the canonical drops the page number', () => {
    assert.ok(!canonicalNamesPage('/blog/', 'https://s.com/blog/?pageNumber=3', 3));
  });
  void it('PaginationAnalyzer does not report /blog/page/2/?ref=2 canonicalised to /blog/page/2/', async () => {
    const result = await PaginationAnalyzer.analyze(
      chromePage,
      parseHtml('<head><link rel="canonical" href="https://s.com/blog/page/2/"></head>') as never,
      'https://s.com/blog/page/2/?ref=2',
    );
    assert.strictEqual(
      result.issues.find((i) => i.message === 'Paginated page canonicals to different URL'),
      undefined,
    );
  });
});

void describe('www/non-www inconsistency', () => {
  const run = (url: string, canonical: string, origin: string) => {
    const parsedPage = parseHtml(`<head><link rel="canonical" href="${canonical}"></head>`) as never;
    const r = UrlArchitectureAnalyzer.analyze(url, { url } as PageInfo, origin, parsedPage);
    return (r.issues ?? []).some((i) => i.message.startsWith('www/non-www'));
  };
  void it('is not reported because the audit was started on the other host', () => {
    assert.strictEqual(run('https://www.s.com/', 'https://www.s.com/', 'https://s.com'), false);
  });
  void it('is reported when the canonical names the other host', () => {
    assert.strictEqual(run('https://www.s.com/a/', 'https://s.com/a/', 'https://s.com'), true);
  });
  void it('www canonical on the served host is not reported in a real crawl', async (t) => {
    // The stub page makes every browser analyzer fail, and runAnalyzers logs each failure.
    t.mock.method(console, 'log', () => {});
    const url = 'https://www.s.com/';
    const html = '<html><head><link rel="canonical" href="https://www.s.com/"></head><body></body></html>';
    const reported: string[] = [];
    const options = { verbose: false, origin: 'https://s.com' } as CrawlerInternalOptions;
    await runAnalyzers(chromePage, parseHtml(html) as never, url, { url } as PageInfo, html, {}, null, options, (m) =>
      reported.push(m),
    );
    assert.ok(!reported.some((m) => m.startsWith('www/non-www')), reported.join('\n'));
  });
});

void describe('robots.txt groups consecutive User-agent lines', () => {
  const body = 'User-agent: MJ12bot\nUser-agent: TurnitinBot\nDisallow: /\n\nUser-agent: *\nDisallow: /login/\n';
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(body);
  });
  after(() => server.close());

  void it('applies the group rules to every agent and reports no empty agent', async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const result = await RobotsParser.parseRobotsTxt(`http://127.0.0.1:${port}`);
    assert.deepStrictEqual(result.userAgents['MJ12bot'].disallow, ['/']);
    assert.deepStrictEqual(result.userAgents['TurnitinBot'].disallow, ['/']);
    assert.deepStrictEqual(result.userAgents['*'].disallow, ['/login/']);
    assert.ok(!result.errors.some((e) => e.message === 'User-agent has no rules'));
  });
});
