import { describe, it } from 'node:test';
import assert from 'node:assert';
import { siteCookieDomains } from '../lib/analyzers/site-checks/site-probes';
import type { PageInfo } from '../lib/types';
import { startTestBrowser } from './helpers/browser';

const cookie = (domain: string, isThirdParty: boolean, name = 'c') => ({
  name,
  domain,
  isThirdParty,
  secure: true,
  httpOnly: true,
  sameSite: 'Lax',
  expires: 0,
});

void describe('CORS probe input', () => {
  void it('passes only the domains of first-party session cookies, without the leading dot', () => {
    const pages = {
      a: {
        consentData: { cookies: [cookie('.example.com', false, 'PHPSESSID'), cookie('.doubleclick.net', true, 'IDE')] },
      },
      b: { consentData: { cookies: [cookie('www.example.com', false, 'auth_token')] } },
      c: { consentData: { cookies: [cookie('.analytics.example.com', false, '_ga')] } },
      d: {},
    } as unknown as Record<string, PageInfo>;
    // Session and login cookies only: an analytics cookie says nothing about a logged-in visitor.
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
    if (restated) assert.strictEqual(restated.pagesOverlap, true);
    const agg = new ErrorAggregator();
    for (const url of Object.keys(pages)) agg.addError('Tracking cookies without consent banner', url, 'high');
    if (restated)
      agg.addError(
        restated.message!,
        restated.detail!,
        restated.severity,
        undefined,
        restated.pages,
        restated.pagesOverlap,
      );
    assert.strictEqual(agg.getRawData().details['Tracking cookies without consent banner'].count, 4);
  });
});

void describe('review round 3 fixes', () => {
  void it('the reject test does not take an AEM cmp- component for a consent container', async () => {
    const { REJECT_TEXT_SELECTOR } = await import('../lib/analyzers/site-checks/consent-reject-test');
    const browser = await startTestBrowser();
    try {
      const page = await browser.newPage();
      await page.setContent(
        '<div class="cmp-container"><div class="cmp-text">Join our webinar</div><button>Decline</button></div>' +
          '<div id="cmpbox"><p>We use cookies</p><button>Decline</button></div>',
      );
      const matches = await page
        .locator(REJECT_TEXT_SELECTOR)
        .evaluateAll((els) => els.map((e) => e.parentElement?.id || e.parentElement?.className));
      assert.deepStrictEqual(matches, ['cmpbox']);
    } finally {
      await browser.close();
    }
  });

  void it('a restated consent finding adds no reach on top of the per-page entries', async () => {
    const { ErrorAggregator } = await import('../lib/utils/error-aggregator');
    const agg = new ErrorAggregator();
    for (let i = 0; i < 5; i++) agg.addError('Inconsistent cookie consent implementation', `p${i}`, 'medium');
    agg.addError('Inconsistent cookie consent implementation', 'site-wide', 'medium', undefined, 5, true);
    assert.strictEqual(agg.getRawData().details['Inconsistent cookie consent implementation'].count, 5);
  });

  void it('the agentic entries that absorb empty-anchor and form-label findings keep their screenshots', async () => {
    const { evidenceKindFor } = await import('../lib/phase2/phase2-runner');
    assert.deepStrictEqual(
      evidenceKindFor('Interactive elements without an accessible name', 'agentic:accessible-name'),
      {
        type: 'overlay',
        kind: 'empty-anchor',
      },
    );
    assert.deepStrictEqual(evidenceKindFor('Form inputs without a label', 'agentic:form-label'), {
      type: 'overlay',
      kind: 'form-label',
    });
  });
});

void describe('review round 4 fixes', () => {
  void it('a page whose hreflang names itself while its canonical points elsewhere has one URL per language', async () => {
    const { InternationalSEOValidator } = await import('../lib/analyzers/site-wide/international-seo-validator');
    const O = 'https://s.com';
    const pages = {
      [`${O}/blog?page=2`]: {
        url: `${O}/blog?page=2`,
        canonical: `${O}/blog`,
        alternates: [
          { hreflang: 'en', href: `${O}/blog?page=2` },
          { hreflang: 'de', href: `${O}/de/blog?page=2` },
        ],
      },
    } as unknown as Record<string, PageInfo>;
    const messages = InternationalSEOValidator.validateHreflangConsistency(pages, true).issues.map((i) => i.message);
    assert.ok(!messages.includes('Multiple pages linked for the same hreflang on a single page'), messages.join('\n'));
  });

  void it('the keyword finding reaches the distinct pages involved, not the sum over keywords', async () => {
    const { KeywordCannibalisationAnalyzer } =
      await import('../lib/analyzers/site-wide/keyword-cannibalisation-analyzer');
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 4; i++) {
      pages[`https://s.com/p${i}`] = {
        status: 200,
        title: `Commercial roofing maintenance contracts ${['north', 'south', 'east', 'west'][i]}`,
      } as unknown as PageInfo;
    }
    const r = KeywordCannibalisationAnalyzer.analyze(pages);
    const entries = [...r.issues, ...(r.warnings ?? [])].filter(
      (i) => i.message === 'Multiple pages target the same keyword in their titles',
    );
    const { ErrorAggregator } = await import('../lib/utils/error-aggregator');
    const agg = new ErrorAggregator();
    for (const e of entries) agg.addError(e.message!, e.detail!, e.severity, undefined, e.pages, e.pagesOverlap);
    assert.ok(entries.length > 1, 'several keyword entries');
    assert.strictEqual(agg.getRawData().details[entries[0]!.message!].count, 4);
  });

  void it('marks a finding truncated once its examples are capped', async () => {
    const { ErrorAggregator } = await import('../lib/utils/error-aggregator');
    const { CRAWL_SETTINGS } = await import('../lib/constants');
    const agg = new ErrorAggregator();
    for (let i = 0; i <= CRAWL_SETTINGS.MAX_EXAMPLES_PER_ISSUE; i++) agg.addError('E', `https://s.com/${i}`, 'low');
    assert.strictEqual(agg.getRawData().details.E.truncated, true);
  });
});

void describe('review round 5 fixes', () => {
  void it('an aria-hidden icon does not name its button; a labelled icon or visible text does', async () => {
    const { parse } = await import('node-html-parser');
    const { hasAccessibleName } = await import('../lib/analyzers/agentic/agentic-checks');
    const named = (html: string) => {
      const root = parse(html);
      return hasAccessibleName(root, root.querySelector('button')!);
    };
    assert.strictEqual(named('<button><svg aria-hidden="true"><title>Close</title></svg></button>'), false);
    assert.strictEqual(named('<button><span aria-hidden="true"><img alt="Close"></span></button>'), false);
    assert.strictEqual(named('<button><svg role="img" aria-label="Close"></svg></button>'), true);
    assert.strictEqual(named('<button><span aria-hidden="true">×</span> Close</button>'), true);
  });

  void it('a slug containing "-page-" is not a list page', async () => {
    const { duplicateExclusionReason } = await import('../lib/analyzers/site-wide/duplicate-checker');
    const page = { status: 200 } as unknown as PageInfo;
    assert.strictEqual(duplicateExclusionReason('https://x.com/blog/landing-page-2025-checklist', page), null);
    assert.strictEqual(duplicateExclusionReason('https://x.com/news-page-3', page), 'paginated');
  });
});

void describe('site builder CDNs serve the site’s own code', () => {
  void it('counts a Shopify theme file and a Webflow bundle as first-party, not a vendor tag', async () => {
    const { isFirstPartyCode } = await import('../lib/analyzers/performance/code-coverage-analyzer');
    const page = 'https://shop.example.com/';
    assert.strictEqual(isFirstPartyCode('https://cdn.shopify.com/s/files/1/0/t/5/assets/theme.js', page), true);
    assert.strictEqual(isFirstPartyCode('https://cdn.prod.website-files.com/64ab/js/webflow.js', page), true);
    assert.strictEqual(isFirstPartyCode('https://cdn.shopify.com/shopifycloud/checkout.js', page), false);
    assert.strictEqual(isFirstPartyCode('https://www.googletagmanager.com/gtm.js', page), false);
  });
});

void describe('hreflang claims across a language group', () => {
  const O = 'https://s.com';
  const run = async (pages: Record<string, unknown>) => {
    const { InternationalSEOValidator } = await import('../lib/analyzers/site-wide/international-seo-validator');
    return InternationalSEOValidator.validateHreflangConsistency(pages as Record<string, PageInfo>, true).issues.map(
      (i) => i.message,
    );
  };
  const alts = (de: string) => [
    { hreflang: 'en', href: `${O}/a` },
    { hreflang: 'de', href: `${O}${de}` },
  ];

  void it('reports two language versions naming different URLs for one language', async () => {
    const messages = await run({
      [`${O}/a`]: { url: `${O}/a`, alternates: alts('/de/a') },
      [`${O}/de/a`]: { url: `${O}/de/a`, alternates: alts('/de/b') },
    });
    assert.ok(messages.includes('Duplicate hreflang assignment within language group'), messages.join('\n'));
  });

  void it('does not report a group whose pages agree', async () => {
    const messages = await run({
      [`${O}/a`]: { url: `${O}/a`, alternates: alts('/de/a') },
      [`${O}/de/a/`]: { url: `${O}/de/a/`, alternates: alts('/de/a') },
    });
    assert.ok(!messages.includes('Duplicate hreflang assignment within language group'), messages.join('\n'));
  });
});

void describe('review round 6 fixes', () => {
  const sitemap = {
    'https://a.com/': {
      loc: 'https://a.com/',
      alternates: {
        'https://a.com/': { hreflang: 'en', href: 'https://a.com/', hreflangs: ['en'] },
        'https://a.com/de/': { hreflang: 'de', href: 'https://a.com/de/', hreflangs: ['de'] },
      },
    },
    'https://a.com/blog/post': { loc: 'https://a.com/blog/post' },
  };
  const links = (canonical?: string) => [
    ...(canonical ? [{ rel: 'canonical', hrefLang: '', href: canonical }] : []),
    { rel: 'alternate', hrefLang: 'en', href: 'https://a.com/blog/post' },
    { rel: 'alternate', hrefLang: 'de', href: 'https://a.com/de/blog/post' },
  ];
  const run = async (canonical: string | undefined, fullSitemap?: ReadonlySet<string>) => {
    const { processLinkTags } = await import('../lib/crawler/page-data-builder');
    const found: string[] = [];
    const pageData = {} as PageInfo;
    processLinkTags(
      links(canonical),
      pageData,
      'https://a.com/blog/post',
      sitemap as never,
      'https://a.com',
      (m: string) => found.push(m),
      fullSitemap,
    );
    return found;
  };

  void it('a page with no canonical is not compared with the homepage sitemap entry', async () => {
    const found = await run(undefined);
    assert.ok(!found.some((m) => /alternates? from sitemap/i.test(m)), found.join('\n'));
  });

  void it('a canonical the full sitemap lists is not "not in the sitemap" under a page cap', async () => {
    const elsewhere = 'https://a.com/blog/post-canonical';
    assert.ok((await run(elsewhere)).includes("Some loc and canonical don't match"));
    assert.ok(!(await run(elsewhere, new Set([elsewhere]))).includes("Some loc and canonical don't match"));
  });

  void it('a finding whose reach came from page-count entries is counted in pages', async () => {
    const { countLabel } = await import('../lib/phase2/finding-reach');
    assert.strictEqual(
      countLabel({ count: 5, examples: ['title A on 2 pages', 'title B on 3 pages'], siteReach: { count: 5 } }),
      '5 pages',
    );
  });

  void it('Next.js assets on a CDN subdomain of the site count; another vercel.app tenant does not', async () => {
    const { siteNextjsFingerprints } = await import('../lib/phase2/nextjs-fingerprint');
    const { orgDomain } = await import('../lib/analyzers/site-checks/site-checks-types');
    assert.strictEqual(
      siteNextjsFingerprints(['https://cdn.acme.com/_next/static/chunks/main.js'], 'acme.com').length,
      1,
    );
    assert.notStrictEqual(orgDomain('other-widget.vercel.app'), orgDomain('mysite.vercel.app'));
    assert.strictEqual(orgDomain('10.0.0.5'), '10.0.0.5');
  });
});

void describe('review round 7 fixes', () => {
  void it('a per-page example naming the page and a link keeps its page in the merged finding', async () => {
    const { consolidateFindings } = await import('../lib/phase2/consolidate');
    const a = (u: string) => `<a href="${u}">${u}</a>`;
    const out = consolidateFindings({
      'Interactive elements without an accessible name': {
        severity: 'high',
        count: 1,
        examples: [a('https://s.com/a')],
      },
      'Some pages have links without any text': {
        severity: 'medium',
        count: 1,
        examples: [`The page ${a('https://s.com/p')} has a link without text "https://facebook.com/acme"`],
      },
      'Many links with empty anchor text': {
        severity: 'medium',
        count: 1,
        examples: [`12 internal links across the site have no anchor text: ${a('https://s.com/q')}`],
      },
    });
    const kept = out['Interactive elements without an accessible name'];
    assert.strictEqual(kept.count, 2);
    assert.ok(kept.examples.some((e) => e.includes('https://s.com/p')));
    assert.ok(!kept.examples.some((e) => e.includes('https://s.com/q')));
  });
});

void describe('review round 8 fixes', () => {
  void it('a click error from the site’s own build on a site-builder CDN is still blamed', async () => {
    const { clickErrors } = await import('../lib/analyzers/visual/interaction-probe');
    const records = [
      {
        message: 'TypeError: x is undefined',
        file: 'https://cdn.prod.website-files.com/64ab/js/site.js',
        inClick: false,
      },
    ];
    assert.strictEqual(clickErrors(records, 'https://www.acme.com/').length, 1);
  });

  void it('the language version standing for its group does not depend on crawl order', async () => {
    const { DuplicateChecker } = await import('../lib/analyzers/site-wide/duplicate-checker');
    const O = 'https://s.com';
    const alts = [
      { hreflang: 'en', href: `${O}/en/pricing` },
      { hreflang: 'de', href: `${O}/de/pricing` },
    ];
    const page = (url: string) => ({ url, status: 200, title: 'Pricing', alternates: alts }) as unknown as PageInfo;
    const other = { url: `${O}/plans`, status: 200, title: 'Pricing' } as unknown as PageInfo;
    const a = DuplicateChecker.checkDuplicates({
      [`${O}/en/pricing`]: page(`${O}/en/pricing`),
      [`${O}/de/pricing`]: page(`${O}/de/pricing`),
      [`${O}/plans`]: other,
    });
    const b = DuplicateChecker.checkDuplicates({
      [`${O}/plans`]: other,
      [`${O}/de/pricing`]: page(`${O}/de/pricing`),
      [`${O}/en/pricing`]: page(`${O}/en/pricing`),
    });
    assert.deepStrictEqual(
      a.issues.map((i) => i.detail),
      b.issues.map((i) => i.detail),
    );
  });

  void it('a vendor’s own site and its asset hosts are one organisation; tenants are not', async () => {
    const { orgDomain } = await import('../lib/analyzers/site-checks/site-checks-types');
    assert.strictEqual(orgDomain('www.squarespace.com'), orgDomain('static1.squarespace.com'));
    assert.strictEqual(orgDomain('www.vercel.app'), 'vercel.app');
    assert.notStrictEqual(orgDomain('a.vercel.app'), orgDomain('b.vercel.app'));
  });

  void it('prose ending in "returns: undefined" is not a template token', async () => {
    const { findTemplateTokens } = await import('../lib/analyzers/visual/text-integrity-analyzer');
    assert.deepStrictEqual(findTemplateTokens('In JavaScript, typeof x returns: undefined'), []);
    assert.deepStrictEqual(findTemplateTokens('Order total: NaN'), ['NaN']);
  });
});

void describe('findings review fixes', () => {
  void it('a redirect to another organisation is off-site; another subdomain of the site is not', async () => {
    const { sameOrganisation } = await import('../lib/crawler/crawler-engine');
    assert.strictEqual(sameOrganisation('https://www.activehousing.co.uk/x/', 'https://www.plentific.com'), false);
    assert.strictEqual(sameOrganisation('https://de.plentific.com/', 'https://www.plentific.com'), true);
  });

  void it('the sitemap probes send a browser User-Agent', async () => {
    const { probeUrl } = await import('../lib/orchestrators/sitemap-media-probe');
    const seen: string[] = [];
    const fetchFn = async (_u: string, _t: number, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string> | undefined)?.['User-Agent'] ?? ''));
      return new Response('', { status: 200 });
    };
    await probeUrl('https://s.com/a', 's.com', fetchFn);
    assert.ok(seen.length > 0 && seen.every((ua) => /Mozilla\/5\.0/.test(ua)), seen.join(' | '));
  });
});

void describe('findings review fixes (2)', () => {
  void it('a country <select> and a cookie dialog are not page words', async () => {
    const { visibleText } = await import('../lib/analyzers/seo/javascript-rendering-analyzer');
    assert.strictEqual(
      visibleText(
        '<body><p>Hi</p><select><option>Albania</option></select><div id="CybotCookiebotDialog">We use cookies</div></body>',
      ),
      'Hi',
    );
  });

  void it('"Custom/Unknown" is not a second consent tool', async () => {
    const { AnalyticsValidator } = await import('../lib/analyzers/site-wide/analytics-validator');
    const page = (platform: string) =>
      ({
        status: 200,
        analytics: { hasCookieConsent: true, consentTool: platform },
        consentData: { hasConsentBanner: true, consentPlatform: platform, cookiesBeforeConsent: [] },
      }) as unknown as PageInfo;
    const r = AnalyticsValidator.validateAnalyticsImplementation({
      'https://s.com/a': page('CookieYes'),
      'https://s.com/b': page('Custom/Unknown'),
    });
    assert.ok(!r.issues.some((i) => i.message === 'Multiple cookie consent tools detected'));
  });

  void it('a link to a language version or a control named like a language is a switcher', async () => {
    const { InternationalSEOAnalyzer } = await import('../lib/analyzers/international/international-seo-analyzer');
    const { parse } = await import('node-html-parser');
    const head =
      '<head><link rel="alternate" hreflang="en-gb" href="https://s.com/"><link rel="alternate" hreflang="de-de" href="https://s.com/de-de/"></head>';
    const noPage = new Proxy({}, { get: () => () => Promise.reject(new Error('no browser')) }) as never;
    // The warning sits in the analyzer's per-page data; search the whole result for it.
    const warn = async (body: string) => {
      const r = await InternationalSEOAnalyzer.analyzeInternationalSEO(
        noPage,
        parse(`<html lang="en">${head}<body>${body}</body></html>`) as never,
        'https://s.com/',
      );
      return JSON.stringify(r).includes('No visible language switcher found');
    };
    assert.strictEqual(await warn('<button>English (GB)</button>'), false);
    assert.strictEqual(await warn('<a href="/de-de/">DE</a>'), false);
    assert.strictEqual(await warn('<button>OK</button>'), true);
  });
});
