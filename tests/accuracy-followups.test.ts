import { describe, it } from 'node:test';
import assert from 'node:assert';
import { siteCookieDomains } from '../lib/analyzers/site-checks/site-probes';
import type { PageInfo } from '../lib/types';

const cookie = (domain: string, isThirdParty: boolean) => ({
  name: 'c',
  domain,
  isThirdParty,
  secure: true,
  httpOnly: true,
  sameSite: 'Lax',
  expires: 0,
});

void describe('CORS probe input', () => {
  void it('passes only first-party cookie domains, without the leading dot', () => {
    const pages = {
      a: { consentData: { cookies: [cookie('.example.com', false), cookie('.doubleclick.net', true)] } },
      b: { consentData: { cookies: [cookie('www.example.com', false)] } },
      c: {},
    } as unknown as Record<string, PageInfo>;
    assert.deepStrictEqual(siteCookieDomains(pages).sort(), ['example.com', 'www.example.com']);
  });
});

void describe('sitemap hreflang per URL', () => {
  void it('keeps every hreflang a sitemap gives one URL (en-gb and x-default)', async () => {
    const { parse } = await import('node-html-parser');
    const { SitemapParser } = await import('../lib/parsers/sitemap-parser');
    const doc = parse(
      '<urlset><url><loc>https://x.com/</loc>' +
        '<xhtml:link rel="alternate" hreflang="en-gb" href="https://x.com/"/>' +
        '<xhtml:link rel="alternate" hreflang="x-default" href="https://x.com/"/>' +
        '<xhtml:link rel="alternate" hreflang="de-de" href="https://x.com/de-de/"/>' +
        '</url></urlset>',
    );
    const result = { sitemaps: {}, urls: {}, total: 0, errors: [] };
    SitemapParser.processSitemap(
      doc.querySelectorAll('url') as unknown as Parameters<typeof SitemapParser.processSitemap>[0],
      'https://x.com',
      'https://x.com/sitemap.xml',
      result as unknown as Parameters<typeof SitemapParser.processSitemap>[3],
    );
    const entry = (result.urls as Record<string, { alternates?: Record<string, { hreflangs?: string[] }> }>)[
      'https://x.com/'
    ];
    assert.deepStrictEqual(entry.alternates?.['https://x.com/']?.hreflangs, ['en-gb', 'x-default']);
    assert.deepStrictEqual(entry.alternates?.['https://x.com/de-de/']?.hreflangs, ['de-de']);
  });
});

void describe('click depth of a page crawled with a trailing slash', () => {
  void it('finds the depth of /e/ when the graph keys it as /e', async () => {
    const { LinkDepthAnalyzer } = await import('../lib/analyzers/site-wide/link-depth-analyzer');
    const o = 'https://x.com';
    const chain = ['/', '/a/', '/b/', '/c/', '/d/', '/e/'];
    const pages: Record<string, PageInfo> = {};
    chain.forEach((p, i) => {
      const next = chain[i + 1];
      pages[`${o}${p}`] = {
        status: 200,
        links: next ? [{ href: `${o}${next}` }] : [{ href: `${o}/` }],
      } as unknown as PageInfo;
    });
    LinkDepthAnalyzer.analyze(pages, {}, o);
    assert.strictEqual(pages[`${o}/e/`].linkDepth, 5);
  });
});

void describe('review round 1 fixes', () => {
  void it('matches a background error whichever way it was recorded', async () => {
    const { clickErrors, errorKey } = await import('../lib/analyzers/visual/interaction-probe');
    const background = new Set(['Cannot read properties of undefined (reading "x")'].map(errorKey));
    const records = [
      {
        message: 'Uncaught TypeError: Cannot read properties of undefined (reading "x")',
        file: 'https://x.com/app.js',
        inClick: false,
      },
    ];
    // Not a background error: reported. A background error: not reported.
    assert.strictEqual(clickErrors(records, 'https://x.com/').length, 1);
    assert.deepStrictEqual(clickErrors(records, 'https://x.com/', background), []);
  });

  void it('counts Suspense content streamed in the served HTML as server-rendered', async () => {
    const { visibleText } = await import('../lib/analyzers/seo/javascript-rendering-analyzer');
    assert.strictEqual(
      visibleText('<body><p>Intro</p><div hidden id="S:0"><p>Streamed</p></div><div hidden>Menu</div></body>'),
      'Intro Streamed',
    );
  });

  void it('reads every srcset candidate, with or without spaces after commas', async () => {
    const { srcsetUrls } = await import('../lib/analyzers/performance/resource-hints-analyzer');
    assert.deepStrictEqual(srcsetUrls('a.jpg 1x,b.jpg 2x', 'https://x.com/'), [
      'https://x.com/a.jpg',
      'https://x.com/b.jpg',
    ]);
    assert.deepStrictEqual(srcsetUrls('https://c.io/w_400,h_300/a.jpg 400w, c.jpg 800w', 'https://x.com/'), [
      'https://c.io/w_400,h_300/a.jpg',
      'https://x.com/c.jpg',
    ]);
  });
});

void describe('review round 2 fixes', () => {
  void it('compares WordPress ?p=N posts and /p/<id> products for duplicate titles; skips list page 2+', async () => {
    const { duplicateExclusionReason } = await import('../lib/analyzers/site-wide/duplicate-checker');
    const page = { status: 200 } as unknown as PageInfo;
    assert.strictEqual(duplicateExclusionReason('https://x.com/?p=123', page), null);
    assert.strictEqual(duplicateExclusionReason('https://x.com/p/4567', page), null);
    assert.strictEqual(duplicateExclusionReason('https://x.com/blog/page/2', page), 'paginated');
    assert.strictEqual(duplicateExclusionReason('https://x.com/list?page=3', page), 'paginated');
    assert.strictEqual(duplicateExclusionReason('https://x.com/list?page=1', page), null);
  });

  void it('flags unfilled values in a sentence: [object Object], $NaN/mo, Total: NaN items', async () => {
    const { findTemplateTokens } = await import('../lib/analyzers/visual/text-integrity-analyzer');
    assert.deepStrictEqual(findTemplateTokens('Hi [object Object], welcome back'), ['[object Object]']);
    assert.deepStrictEqual(findTemplateTokens('$NaN/mo'), ['NaN']);
    assert.deepStrictEqual(findTemplateTokens('Total: NaN items'), ['NaN']);
    assert.deepStrictEqual(findTemplateTokens('Returns: NaN if invalid'), []);
    assert.deepStrictEqual(findTemplateTokens('Logging an object prints [object Object] instead.'), []);
  });

  void it('does not list the full-sitemap list as a sitemap', async () => {
    const { isSitemapEntry } = await import('../lib/reports/sections/executive-summary');
    const sitemaps = { 'https://x.com/sitemap.xml': { total: 3 }, urls: {}, total: 3, allUrls: ['a', 'b'] };
    assert.deepStrictEqual(
      Object.keys(sitemaps).filter((k) => isSitemapEntry(sitemaps, k)),
      ['https://x.com/sitemap.xml'],
    );
  });

  void it('does not count the consent pages twice when a site-wide finding restates per-page ones', async () => {
    const { ErrorAggregator } = await import('../lib/utils/error-aggregator');
    const { AnalyticsValidator } = await import('../lib/analyzers/site-wide/analytics-validator');
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 4; i++) {
      pages[`https://x.com/${i}`] = {
        status: 200,
        analyticsData: { ga4: { ids: ['G-ABCDEFGHIJ'] }, hasCookieConsent: false },
        consentData: { hasConsentBanner: false, cookiesBeforeConsent: ['_ga'] },
      } as unknown as PageInfo;
    }
    const result = AnalyticsValidator.validateAnalyticsImplementation(pages);
    const restated = [...result.issues, ...(result.warnings ?? [])].find(
      (i) => i.message === 'Tracking cookies without consent banner',
    );
    if (restated) assert.strictEqual(restated.pages, undefined);
    const agg = new ErrorAggregator();
    for (const url of Object.keys(pages)) agg.addError('Tracking cookies without consent banner', url, 'high');
    if (restated) agg.addError(restated.message!, restated.detail!, restated.severity, undefined, restated.pages);
    assert.ok(agg.getRawData().details['Tracking cookies without consent banner'].count <= 5);
  });
});
