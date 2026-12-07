// False findings from the esperanzahomes.com recheck (2026-12-04 audits).
import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse as parseHtml } from 'node-html-parser';
import { collectLinks } from '../lib/crawler/page-data-builder';
import { canonicalNamesPage } from '../lib/analyzers/seo/pagination-analyzer';
import { UrlArchitectureAnalyzer } from '../lib/analyzers/seo/url-architecture-analyzer';
import { RobotsParser } from '../lib/parsers/robots-parser';
import type { PageInfo } from '../lib/types';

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
    assert.ok(urls.some((u) => u.startsWith('https://site.com/about')), 'same-host // link stays internal');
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
});

void describe('www/non-www inconsistency', () => {
  const run = (url: string, canonical: string | undefined, origin: string) => {
    const pageData = { canonical } as unknown as PageInfo;
    const r = UrlArchitectureAnalyzer.analyze(url, pageData, origin) as { issues?: Array<{ message: string }> };
    return (r.issues ?? []).some((i) => i.message.startsWith('www/non-www'));
  };
  void it('is not reported because the audit was started on the other host', () => {
    assert.strictEqual(run('https://www.s.com/', 'https://www.s.com/', 'https://s.com'), false);
  });
  void it('is reported when the canonical names the other host', () => {
    assert.strictEqual(run('https://www.s.com/a/', 'https://s.com/a/', 'https://s.com'), true);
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
