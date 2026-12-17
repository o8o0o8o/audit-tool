import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AnalyticsValidator, ga4CoveredPages } from '../lib/analyzers/site-wide/analytics-validator';
import { categorize } from '../lib/phase2/categorize';
import { scoredCategoryOf } from '../lib/phase2/score-impact';
import { EXTENDED_FIX_RECOMMENDATIONS } from '../lib/scoring/fix-recommendations-extended';
import { nextjsOverrideFor } from '../lib/scoring/nextjs-recommendations';
import { robotsSiteWideOptions } from '../lib/seo-data';
import { robotsCssJsSiteIssue } from '../lib/orchestrators/audit-orchestrator';
import { buildSiteHints, renderBlockingUrls } from '../lib/analyzers/site-checks/crawl-hints';
import { RobotsParser, blockingRule, cssJsBlockedIssue, robotsBlockedAssets } from '../lib/parsers/robots-parser';
import { AGENTIC_HINTS_TIMEOUT_MS, SEVERITY } from '../lib/constants';
import { AgenticBrowsingAnalyzer, collectHints } from '../lib/analyzers/agentic/agentic-browsing-analyzer';
import { runAgenticChecks } from '../lib/analyzers/agentic/agentic-checks';
import { MediaSEOAnalyzer } from '../lib/analyzers/seo/media-seo-analyzer';
import { parse } from 'node-html-parser';
import { WordPressPluginsAnalyzer, extractWpPluginsWithPath } from '../lib/analyzers/site-checks/wordpress-plugins';
import { copyrightYear } from '../lib/analyzers/content/freshness-analyzer';
import { AdvancedSchemaValidator } from '../lib/analyzers/seo/advanced-schema-validator';
import { hasPlaceholderText } from '../lib/analyzers/visual/text-integrity-analyzer';
import { isPinnedUrl, needsSri } from '../lib/analyzers/security/sri-analyzer';
import { JavaScriptRenderingAnalyzer, mainContentNeedsJs } from '../lib/analyzers/seo/javascript-rendering-analyzer';
import {
  allowsSharedCache,
  assetDeliveryIssues,
  classicScriptSrcs,
  cdnHtmlCacheIssues,
  classifyCdnCache,
  DUPLICATE_LIBRARY_MESSAGE,
  type AssetRequestInfo,
  type CdnCacheState,
} from '../lib/analyzers/performance/asset-delivery-analyzer';
import { CachingAnalyzer } from '../lib/analyzers/performance/caching-analyzer';
import { ThirdPartyAnalyzer } from '../lib/analyzers/performance/third-party-analyzer';
import { EEATAnalyzer, mainContentText } from '../lib/analyzers/seo/eeat-analyzer';
import type { ChromePage, Issue, NetworkRequest, PageInfo, ParsedPage } from '../lib/types';

const tagPage = (o: { ga4?: string[]; gtm?: string[]; hits?: string[] }): PageInfo =>
  ({
    analytics: {
      hasGA4: !!o.ga4?.length,
      hasGTM: !!o.gtm?.length,
      hasPrivacyPolicy: true,
      trackingIds: { ga4: o.ga4 ?? [], gtm: o.gtm ?? [], ua: [] },
    },
    tagRuntime: { ga4Ids: o.hits ?? [], pageViews: 0, hits: o.hits?.length ?? 0, metaPixelIds: [], gtmIds: [] },
  }) as unknown as PageInfo;

void describe('Low GA4 coverage', () => {
  const lowCoverage = (pages: Record<string, PageInfo>) =>
    (AnalyticsValidator.validateAnalyticsImplementation(pages).issues as Issue[]).find(
      (x) => x.message === 'Low GA4 coverage across site',
    );

  void it('counts a page whose GTM container runs GA4 elsewhere, or that sent a GA4 hit, as covered', () => {
    const pages: Record<string, PageInfo> = {};
    // GTM injects the GA4 tag late: on these pages the ID was not in the DOM yet.
    for (let i = 0; i < 5; i++) pages[`https://ex.com/late/${i}`] = tagPage({ gtm: ['GTM-K7Q2Z9P'] });
    for (let i = 0; i < 5; i++)
      pages[`https://ex.com/a/${i}`] = tagPage({ ga4: ['G-AAAAAAAAA1'], gtm: ['GTM-K7Q2Z9P'] });
    for (let i = 0; i < 2; i++) pages[`https://ex.com/hit/${i}`] = tagPage({ hits: ['G-AAAAAAAAA1'] });
    assert.strictEqual(ga4CoveredPages(pages).size, 12);
    assert.strictEqual(lowCoverage(pages), undefined);
  });

  void it('still reports pages with no GA4 ID, no hit and no GA4 container', () => {
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 8; i++)
      pages[`https://ex.com/a/${i}`] = tagPage({ ga4: ['G-AAAAAAAAA1'], gtm: ['GTM-K7Q2Z9P'] });
    for (let i = 0; i < 4; i++) pages[`https://ex.com/b/${i}`] = tagPage({ gtm: ['GTM-OTHER12'] });
    const f = lowCoverage(pages);
    assert.ok(f);
    assert.strictEqual(f.pages, 4);
  });

  void it('is routed with the analytics findings, and the generic fix names no framework', () => {
    assert.strictEqual(categorize('Low GA4 coverage across site'), 'technical');
    assert.strictEqual(scoredCategoryOf('Low GA4 coverage across site'), 'technical');
    const fix = EXTENDED_FIX_RECOMMENDATIONS['Low GA4 coverage across site'].fix;
    assert.doesNotMatch(fix, /_app|_document|layout|Next/i);
    assert.match(nextjsOverrideFor('Low GA4 coverage across site')?.fix ?? '', /layout/);
  });
});

void describe('CSS/JS files may be blocked', () => {
  const rules = (txt: string) => RobotsParser.rulesFromText(txt);
  const page = (assets: string[]) => ({ siteHints: { renderAssets: assets } });

  void it('ignores a Disallow on a .js URL the pages never load (Shopify /cart.js)', () => {
    const robots = rules('User-agent: *\nDisallow: /cart.js\nDisallow: /cdn/wpm/*.js\nDisallow: /checkout');
    const pages = {
      'https://shop.com/': page([
        'https://shop.com/cdn/shop/t/1/assets/theme.js',
        'https://shop.com/cdn/shop/t/1/assets/base.css',
      ]),
    };
    assert.strictEqual(cssJsBlockedIssue(robots, 'https://shop.com', pages), null);
  });

  void it('reports a loaded script or stylesheet that a Googlebot rule blocks, with the file and the rule', () => {
    const robots = rules('User-agent: *\nDisallow: /assets/\nAllow: /assets/public/');
    const pages = {
      'https://ex.com/': page(['https://ex.com/assets/app.js', 'https://ex.com/assets/public/ok.css']),
      'https://ex.com/a': page(['https://ex.com/assets/app.js']),
      'https://ex.com/b': page(['https://ex.com/assets/public/ok.css']),
    };
    const f = cssJsBlockedIssue(robots, 'https://ex.com', pages);
    assert.strictEqual(f?.severity, SEVERITY.HIGH);
    assert.strictEqual(f.pages, 2);
    assert.match(f.detail, /https:\/\/ex\.com\/assets\/app\.js/);
    assert.match(f.detail, /Disallow: \/assets\//);
    assert.doesNotMatch(f.detail, /ok\.css/);
  });

  void it('reads the Googlebot group when there is one, and files on other hosts are not judged', () => {
    const robots = rules('User-agent: *\nDisallow: /*.js$\n\nUser-agent: Googlebot\nDisallow: /private');
    assert.deepStrictEqual(robotsBlockedAssets(robots, 'https://ex.com', ['https://ex.com/app.js']), []);
    const star = rules('User-agent: *\nDisallow: /*.js$');
    assert.deepStrictEqual(robotsBlockedAssets(star, 'https://ex.com', ['https://cdn.other.com/app.js']), []);
    assert.deepStrictEqual(robotsBlockedAssets(star, 'https://ex.com', ['https://ex.com/app.js']), [
      { url: 'https://ex.com/app.js', rule: '/*.js$' },
    ]);
  });

  void it('robotsBlockedAssets judges only the exact host', () => {
    const star = rules('User-agent: *\nDisallow: /*.js$');
    assert.deepStrictEqual(robotsBlockedAssets(star, 'https://www.ex.com', ['https://ex.com/app.js']), []);
    assert.deepStrictEqual(robotsBlockedAssets(star, 'https://ex.com', ['https://www.ex.com/app.js']), []);
    assert.deepStrictEqual(robotsBlockedAssets(star, 'https://www.ex.com', ['https://www.ex.com/app.js']), [
      { url: 'https://www.ex.com/app.js', rule: '/*.js$' },
    ]);
  });

  void it('robotsBlockedAssets follows the host robots.txt was served from', () => {
    const star = rules('User-agent: *\nDisallow: /*.js$');
    const asset = 'https://www.ex.com/app.js';
    assert.deepStrictEqual(robotsBlockedAssets(star, 'https://ex.com', [asset], 'www.ex.com'), [
      { url: asset, rule: '/*.js$' },
    ]);
    const pages = { 'https://ex.com/': page([asset]) };
    assert.ok(cssJsBlockedIssue(star, 'https://ex.com', pages, undefined, 'www.ex.com'));
    assert.strictEqual(cssJsBlockedIssue(star, 'https://ex.com', pages), null);
  });

  void it('robotsBlockedAssets ignores a servedFrom that is not the sibling', () => {
    const star = rules('User-agent: *\nDisallow: /*.js$');
    assert.deepStrictEqual(
      robotsBlockedAssets(star, 'https://ex.com', ['https://cdn.other.com/app.js'], 'cdn.other.com'),
      [],
    );
  });

  void it('post-crawl check passes the robots served host', () => {
    const pages = { 'https://ex.com/': page(['https://www.ex.com/app.js']) };
    const userAgents = { '*': { allow: [], disallow: ['/app.js'] } };
    const served = robotsSiteWideOptions({ 'user-agent': userAgents, metadata: { servedHost: 'www.ex.com' } });
    assert.strictEqual(robotsCssJsSiteIssue(served, 'https://ex.com', pages)?.pages, 1);
    const notServed = robotsSiteWideOptions({ 'user-agent': userAgents });
    assert.strictEqual(robotsCssJsSiteIssue(notServed, 'https://ex.com', pages), null);
  });

  void it('allbirds (stored run): loaded but non-blocking files under a Disallow give no finding', () => {
    // Rules and request URLs from audit-results/allbirds.com/2026-12-09_22-04-39 (metadata robots,
    // evidence/*/requests.json). /cdn/wpm/…js and /checkouts/internal/preloads.js are loaded async.
    const robots = {
      '*': {
        allow: ['/', '/account/login'],
        disallow: ['/admin', '/cart/', '/checkouts/', '/*/checkouts/', '/cdn/wpm/*.js', '/cart.js', '/services'],
      },
    };
    const page = 'https://www.allbirds.com/';
    const requests = {
      [page]: { resourceType: 'document' },
      'https://www.allbirds.com/cdn/shop/t/4159/assets/theme.css': { resourceType: 'stylesheet' },
      'https://www.allbirds.com/cdn/shop/t/4159/assets/theme2.js': { resourceType: 'script' },
      'https://www.allbirds.com/checkouts/internal/preloads.js?locale=en-US&default_configuration_id=2737373264': {
        resourceType: 'script',
      },
      'https://www.allbirds.com/cdn/wpm/b517eed15w99d63b05pbbd1414fm5ce255ddm.js': { resourceType: 'script' },
    };
    const renderBlocking = new Set([
      'https://www.allbirds.com/cdn/shop/t/4159/assets/theme.css',
      'https://www.allbirds.com/cdn/shop/t/4159/assets/theme2.js',
    ]);
    const hints = buildSiteHints(page, requests, [], { renderBlocking });
    assert.deepStrictEqual(hints.renderAssets, [...renderBlocking]);
    // Its content is server-rendered: the async wpm / preload scripts are not needed to see it.
    const serverRendered = { missingInRaw: { title: false, h1: false, mainContent: false } };
    assert.strictEqual(
      cssJsBlockedIssue(
        robots,
        'https://www.allbirds.com',
        { [page]: { siteHints: hints, jsRenderingData: serverRendered } },
        (p) => mainContentNeedsJs(p.jsRenderingData),
      ),
      null,
    );
    // Were the wpm file render-blocking, it would be reported.
    const blockingWpm = buildSiteHints(page, requests, [], {
      renderBlocking: new Set(['https://www.allbirds.com/cdn/wpm/b517eed15w99d63b05pbbd1414fm5ce255ddm.js']),
    });
    assert.ok(cssJsBlockedIssue(robots, 'https://www.allbirds.com', { [page]: { siteHints: blockingWpm } }));
  });

  void it('a blocked async app bundle is reported HIGH when the page builds its main content with JavaScript', () => {
    const robots = rules('User-agent: *\nDisallow: /static/js/');
    const page = 'https://app.test/';
    const bundle = 'https://app.test/static/js/main.4f2a9c1d.js';
    const hints = buildSiteHints(page, { [bundle]: { resourceType: 'script' } }, [], { renderBlocking: new Set() });
    assert.deepStrictEqual(hints.ownScripts, [bundle]);
    const needsJs = (p: { jsRenderingData?: unknown }) => mainContentNeedsJs(p.jsRenderingData);
    const spa = { siteHints: hints, jsRenderingData: { missingInRaw: { title: false, h1: true, mainContent: true } } };
    const f = cssJsBlockedIssue(robots, 'https://app.test', { [page]: spa }, needsJs);
    assert.strictEqual(f?.severity, SEVERITY.HIGH);
    assert.match(f.detail, /main content is built by JavaScript/);
    // The same blocked bundle on a server-rendered page: no finding.
    const ssr = {
      siteHints: hints,
      jsRenderingData: { missingInRaw: { title: false, h1: false, mainContent: false } },
    };
    assert.strictEqual(cssJsBlockedIssue(robots, 'https://app.test', { [page]: ssr }, needsJs), null);
  });

  void it('leaves out iframe-only requests and needs recorded data', () => {
    const page = 'https://www.ex.com/';
    const css = 'https://www.ex.com/assets/site.css';
    const frameJs = 'https://www.ex.com/assets/embed.js';
    const hints = buildSiteHints(
      page,
      { [css]: { resourceType: 'stylesheet' }, [frameJs]: { resourceType: 'script', subframeOnly: true } },
      [],
      { renderBlocking: new Set([css, frameJs]) },
    );
    assert.deepStrictEqual(hints.renderAssets, [css]);
    const robots = rules('User-agent: *\nDisallow: /assets/');
    assert.strictEqual(cssJsBlockedIssue(robots, 'https://www.ex.com', { [page]: { siteHints: hints } })?.pages, 1);
    // A page crawled before render-blocking files were recorded is not judged.
    assert.strictEqual(buildSiteHints(page, { [css]: { resourceType: 'stylesheet' } }, []).renderAssets, undefined);
  });

  void it('a $ rule anchors the end of the path', () => {
    assert.strictEqual(blockingRule('/app.js?v=1', { allow: [], disallow: ['/*.js$'] }), null);
    assert.strictEqual(blockingRule('/app.js', { allow: [], disallow: ['/*.js$'] }), '/*.js$');
  });
});

async function withPage<T>(html: string, fn: (page: ChromePage) => Promise<T>): Promise<T> {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 414, height: 896 } });
    await context.addInitScript({ content: 'window.__name = window.__name || function (f) { return f; };' });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    return await fn(page as unknown as ChromePage);
  } finally {
    await browser.close();
  }
}

void describe('Form inputs without a label: computed visibility', () => {
  const html = `<!doctype html><html><head><style>
      .swatch-input { display: none; }
      .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
      .ghost { opacity: 0; }
      .chip { display: inline-block; width: 24px; height: 24px; background: #c00; }
      .closed { display: none; }
    </style></head><body>
      <input type="radio" class="swatch-input" id="swatch-1" name="color">
      <input type="radio" class="sr" id="swatch-2" name="color2"><label for="swatch-2" class="chip"></label>
      <div class="ghost"><input type="checkbox" id="toggle"></div>
      <input type="text" class="ghost" id="ghost-text">
      <div class="closed" role="dialog"><input type="email" id="newsletter-email"></div>
      <nav class="closed"><input type="search" id="nav-search"></nav>
      <input type="text" id="visible-unlabelled">
    </body></html>`;

  void it('leaves out hidden radios/checkboxes and fields behind a rendered label, keeps text fields', async () => {
    const data = await withPage(html, (page) => AgenticBrowsingAnalyzer.analyze(page, 'https://ex.com/', html));
    assert.deepStrictEqual(data.checks.formLabels.offenders.sort(), [
      '<input#ghost-text>',
      '<input#nav-search>',
      '<input#newsletter-email>',
      '<input#visible-unlabelled>',
    ]);
  });

  void it('without computed hints the markup-only rule still applies', () => {
    const offenders = runAgenticChecks(html).checks.formLabels.offenders;
    assert.ok(offenders.includes('<input#swatch-1>'));
  });

  void it('collects hints for a page with thousands of fields well within the time limit', async () => {
    // 1,500 swatch radios (all left out, none cut by a cap) and 500 text fields: 2,000 fields.
    const fields = Array.from(
      { length: 1500 },
      (_, i) =>
        `<div><div><input type="radio" class="sr" id="r${i}" name="g${i % 50}"><label for="r${i}" class="chip"></label>` +
        (i < 500 ? `<input type="text" name="t${i}">` : '') +
        `</div></div>`,
    ).join('');
    const big = `<!doctype html><html><head><style>.sr{position:absolute;width:1px;height:1px;clip:rect(0 0 0 0)}.chip{display:inline-block;width:20px;height:20px}</style></head><body>${fields}</body></html>`;
    const { ms, hints } = await withPage(big, async (page) => {
      const t = Date.now();
      const h = await collectHints(page);
      return { ms: Date.now() - t, hints: h };
    });
    assert.strictEqual(hints.unseenFields?.length, 1500);
    assert.ok(ms < AGENTIC_HINTS_TIMEOUT_MS / 3, `collectHints took ${ms} ms`);
  });
});

void describe('Video content without VideoObject schema', () => {
  const run = (jsonLd: unknown) => {
    const html = `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head><body>
      <iframe src="https://www.youtube.com/embed/abc" title="Demo"></iframe></body></html>`;
    // pageData.structuredData is empty: the structured-data analyzer runs alongside this one.
    return MediaSEOAnalyzer.analyze(
      {} as ChromePage,
      parse(html) as unknown as ParsedPage,
      {} as PageInfo,
      'https://ex.com/v',
    );
  };
  const video = { '@type': 'VideoObject', name: 'Demo', description: 'd', thumbnailUrl: 't', uploadDate: '2024-01-01' };

  void it('finds VideoObject in the page JSON-LD, in @graph or nested', async () => {
    for (const jsonLd of [
      { '@context': 'https://schema.org', ...video },
      { '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' }, video] },
      { '@context': 'https://schema.org', '@type': 'Article', video },
    ]) {
      const r = await run(jsonLd);
      assert.strictEqual(r.mediaData.hasVideoSchema, true);
      assert.ok(!r.issues.some((i) => i.message === 'Video content without VideoObject schema'));
    }
  });

  void it('still reports a video page with no VideoObject', async () => {
    const r = await run({ '@context': 'https://schema.org', '@type': 'WebPage' });
    assert.ok(r.issues.some((i) => i.message === 'Video content without VideoObject schema'));
  });
});

void describe('YMYL page without author attribution', () => {
  const legalFooter =
    '<footer><p>Terms: this is not legal advice. Consult an attorney. Any lawsuit is governed by the law of Delaware. ' +
    'Our attorney reviews every lawsuit. Legal advice only from an attorney.</p></footer>';
  const advice =
    '<p>This is not medical advice; consult your doctor. Read the dosage and side effects of each medication. ' +
    'Symptoms and diagnosis vary; ask about a treatment plan. Prescription medication needs a doctor.</p>';

  void it('ignores legal text in the footer and path words like "news"', () => {
    const page = parse(
      `<html><body><main><h1>Wool runners</h1><p>Our softest shoe.</p></main>${legalFooter}</body></html>`,
    );
    assert.strictEqual(
      EEATAnalyzer.detectYMYL(page as unknown as ParsedPage),
      false,
    );
  });

  void it('reports main content that gives medical advice, once per page at one fixed severity', () => {
    const page = parse(`<html><body><main>${advice}</main></body></html>`) as unknown as ParsedPage;
    const r = EEATAnalyzer.analyze(page, 'https://ex.com/sleep', {} as PageInfo);
    const f = r.issues.find((i) => i.message === 'YMYL page without author attribution');
    assert.strictEqual(f?.severity, SEVERITY.MEDIUM);
    const site = EEATAnalyzer.analyzeSiteWide({ 'https://ex.com/sleep': { eeat: r.signals } as unknown as PageInfo });
    assert.ok(!site.issues.some((i) => i.message === 'YMYL page without author attribution'));
    assert.strictEqual(site.metrics.ymylWithoutAuthor, 1);
  });

  void it('mainContentText leaves out header, navigation and footer', () => {
    const page = parse(
      '<html><body><header>Menu</header><nav>Links</nav><div>Body text</div><footer>Legal</footer></body></html>',
    );
    assert.strictEqual(mainContentText(page as unknown as ParsedPage), 'Body text');
  });
});

/** Loads `html` at `url` in Chromium; other URLs answer with `assets` (path → [type, body]) or an empty script. */
async function withRoutedPage<T>(
  url: string,
  html: string,
  fn: (page: ChromePage) => Promise<T>,
  assets: Record<string, [string, string]> = {},
): Promise<T> {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 414, height: 896 } });
    await context.addInitScript({ content: 'window.__name = window.__name || function (f) { return f; };' });
    const page = await context.newPage();
    await page.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.href === url) return route.fulfill({ contentType: 'text/html', body: html });
      const asset = assets[u.href];
      if (asset) return route.fulfill({ contentType: asset[0], body: asset[1] });
      return route.fulfill({ contentType: 'application/javascript', body: '/* ok */' });
    });
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    return await fn(page as unknown as ChromePage);
  } finally {
    await browser.close();
  }
}

void describe('Render-blocking third-party scripts', () => {
  const html = `<!doctype html><html><head>
      <script src="https://blocking.vendor.test/app.js"></script>
      <script>
        var s = document.createElement('script'); s.src = 'https://injected.vendor.test/widget.js'; s.async = false;
        document.head.appendChild(s);
      </script>
      <script async src="https://async.vendor.test/a.js"></script>
    </head><body><p>Hi</p></body></html>`;

  void it('renderBlockingUrls lists only the files that held up the first render', async () => {
    const entries = await withRoutedPage('https://site.test/', html, (page) => page.evaluate(renderBlockingUrls));
    assert.deepStrictEqual(entries, [{ url: 'https://blocking.vendor.test/app.js', kind: 'script' }]);
  });

  void it('counts only scripts that held up the first render, not injected ones', async () => {
    const r = await withRoutedPage('https://site.test/', html, (page) =>
      ThirdPartyAnalyzer.analyze(page, [], 'https://site.test/', 'https://site.test'),
    );
    assert.deepStrictEqual(
      r.thirdPartyData.blockingScripts.map((b: { host: string }) => b.host),
      ['blocking.vendor.test'],
    );
  });
});

void describe('CDN does not cache HTML pages', () => {
  void it('a miss on a page the CDN may cache is a cold cache, not a CDN that never caches', () => {
    assert.strictEqual(
      classifyCdnCache({ 'cf-cache-status': 'MISS', 'cache-control': 'public, max-age=0, s-maxage=600' }),
      'cold',
    );
    assert.strictEqual(
      classifyCdnCache({ 'x-cache': 'Miss from cloudfront', 'cache-control': 'public, max-age=300' }),
      'cold',
    );
    assert.strictEqual(
      classifyCdnCache({ 'cf-cache-status': 'MISS', 'cache-control': 'private, max-age=300' }),
      'miss',
    );
    assert.strictEqual(classifyCdnCache({ 'cf-cache-status': 'DYNAMIC', 'cache-control': 'max-age=300' }), 'miss');
    assert.strictEqual(allowsSharedCache('public, s-maxage=0'), false);
    assert.strictEqual(allowsSharedCache('no-store, s-maxage=60'), false);
  });

  void it('BYPASS / DYNAMIC / PASS are misses whatever Cache-Control says', () => {
    for (const status of ['BYPASS', 'DYNAMIC']) {
      assert.strictEqual(
        classifyCdnCache({ 'cf-cache-status': status, 'cache-control': 'public, s-maxage=600' }),
        'miss',
      );
    }
    assert.strictEqual(classifyCdnCache({ 'cache-status': 'Fastly; pass', 'cache-control': 's-maxage=60' }), 'miss');
    assert.strictEqual(classifyCdnCache({ 'cf-cache-status': 'EXPIRED', 'cache-control': 's-maxage=60' }), 'cold');
  });

  void it('decides by the share of real misses: a few hits or cold pages do not hide the finding', () => {
    // yoast: 2 hits of 39 CDN pages.
    const mostlyMisses: CdnCacheState[] = [...Array<CdnCacheState>(37).fill('miss'), 'hit', 'hit'];
    assert.strictEqual(cdnHtmlCacheIssues(mostlyMisses).length, 1);
    const coldSite: CdnCacheState[] = [...Array<CdnCacheState>(8).fill('cold'), 'miss', 'miss'];
    assert.strictEqual(cdnHtmlCacheIssues(coldSite).length, 0);
    assert.strictEqual(cdnHtmlCacheIssues(['miss', 'miss', 'miss', 'miss', 'miss']).length, 1);
  });

  void it('names the CDN from the site responses, not from a vendor script', async () => {
    const page = { evaluate: async () => false } as unknown as ChromePage;
    const r = await CachingAnalyzer.analyzeCaching(
      page,
      {
        'https://ex.com/': { headers: { 'cf-ray': '8abc-AMS', 'cache-control': 'max-age=0' } },
        'https://cdn.vendor.test/widget.js': { headers: { 'x-amz-cf-id': 'abc', via: '1.1 x.cloudfront.net' } },
      } as unknown as Record<string, NetworkRequest>,
      'https://ex.com/',
    );
    assert.strictEqual(r.cdnProvider, 'Cloudflare');
  });
});

void describe('Single Page Application without SSR', () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  const spa = (pageData: Partial<PageInfo>) =>
    JavaScriptRenderingAnalyzer.analyze(pageData as PageInfo, 'https://ex.com/').warnings.some(
      (w) => w.message === 'Single Page Application without SSR detected',
    );

  void it('is not reported for a server-rendered page with an empty widget mount point', () => {
    const served = `<html><head><title>Plugins</title></head><body><h1>SEO plugin</h1><p>${words(400)}</p><div id="root"></div></body></html>`;
    const rendered = served.replace('<div id="root"></div>', '<div id="root"><button>Chat</button></div>');
    assert.strictEqual(spa({ rawHtml: served, renderedHtml: rendered }), false);
  });

  void it('is reported when the main content is missing from the served HTML', () => {
    const served = '<html><head><title>App</title></head><body><div id="root"></div></body></html>';
    const rendered = `<html><head><title>App</title></head><body><div id="root"><h1>Dashboard</h1><p>${words(400)}</p></div></body></html>`;
    assert.strictEqual(spa({ rawHtml: served, renderedHtml: rendered }), true);
  });
});

void describe('Same JavaScript library loaded more than once', () => {
  const dupes = (requests: Record<string, AssetRequestInfo>) =>
    assetDeliveryIssues(requests, 'https://ex.com/').filter((i) => i.message === DUPLICATE_LIBRARY_MESSAGE);

  void it('the same URL requested again (iframes, a cached second tag) is one copy', () => {
    assert.strictEqual(
      dupes({ 'https://ex.com/js/jquery-3.6.0.min.js': { resourceType: 'script', count: 4 } }).length,
      0,
    );
  });

  void it('scripts requested only by iframes are left out', () => {
    const r = {
      'https://ex.com/js/jquery-3.6.0.min.js': { resourceType: 'script' },
      'https://embed.vendor.test/jquery-1.12.4.min.js': { resourceType: 'script', subframeOnly: true },
    };
    assert.strictEqual(dupes(r).length, 0);
  });

  void it('the same classic script included by two <script> elements in the page runs twice', () => {
    const page = parse(`<html><head>
      <script src="/js/jquery.min.js"></script><script src="https://ex.com/js/jquery.min.js"></script>
      <script type="module" src="/js/app.js"></script><script type="module" src="/js/app.js"></script>
      <script type="text/template" src="/t.html"></script><script type="text/template" src="/t.html"></script>
    </head></html>`) as unknown as ParsedPage;
    const srcs = classicScriptSrcs(page, 'https://ex.com/');
    const found = assetDeliveryIssues(
      { 'https://ex.com/js/jquery.min.js': { resourceType: 'script', count: 1 } },
      'https://ex.com/',
      srcs,
    ).filter((i) => i.message === DUPLICATE_LIBRARY_MESSAGE);
    assert.strictEqual(found.length, 1);
    assert.match(found[0].detail ?? '', /jquery\.min\.js included by 2/);
    assert.doesNotMatch(found[0].detail ?? '', /app\.js|t\.html/);
  });

  void it('scripts inside a <template> are not counted', () => {
    const page = parse(`<html><body>
      <script src="/js/widget.js"></script>
      <template><script src="/js/widget.js"></script></template>
    </body></html>`) as unknown as ParsedPage;
    assert.deepStrictEqual(classicScriptSrcs(page, 'https://ex.com/'), ['https://ex.com/js/widget.js']);
  });

  void it('two files of one library in the page itself are reported', () => {
    const r = {
      'https://ex.com/js/jquery-3.6.0.min.js': { resourceType: 'script' },
      'https://code.jquery.com/jquery-1.12.4.min.js': { resourceType: 'script' },
    };
    assert.strictEqual(dupes(r).length, 1);
  });
});

void describe('External scripts missing SRI: only pinned third-party files', () => {
  const page = 'https://www.example.com/';
  void it('asks for SRI on files whose URL names one version', () => {
    for (const src of [
      'https://cdn.jsdelivr.net/npm/lodash@4.17.21/lodash.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/jquery/3.6.0/jquery.min.js',
      'https://code.jquery.com/jquery-3.7.1.min.js',
      'https://cdn.vendor.test/build/app.3f9a1c2b.js',
    ]) {
      assert.strictEqual(needsSri(src, page), true, src);
    }
  });

  void it('leaves out loaders that change behind a fixed URL, with no vendor list', () => {
    for (const src of [
      'https://analytics.ahrefs.com/analytics.js',
      'https://js.stripe.com/v3/',
      'https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234',
      'https://widget.unknown-vendor.test/loader.js',
      'https://cdn.jsdelivr.net/npm/bootstrap@5/dist/js/bootstrap.min.js',
      'https://fonts.googleapis.com/css2?family=Inter:wght@400;700',
      // WordPress appends its core version to every script; an ID is not a hash.
      'https://js.stripe.com/v3/?ver=6.4.2',
      'https://maps.googleapis.com/maps/api/js?key=abc&ver=6.4.2',
      'https://www.google.com/recaptcha/api.js?render=explicit&ver=3.0',
      'https://cdn.vendor.test/lib.js?ver=6.4.2',
      'https://widget.vendor.test/w.js?company_id=12345678',
    ]) {
      assert.strictEqual(needsSri(src, page), false, src);
    }
    assert.strictEqual(isPinnedUrl('https://widget.test/bundle.min.js'), false);
  });

  void it('does not treat a hex account ID before an extensionless loader path as a hash (tawk)', () => {
    for (const src of [
      'https://embed.tawk.to/5f1a2b3c4d5e6f7a8b9c0d1e/default',
      'https://embed.tawk.to/5f1a2b3c4d5e6f7a8b9c0d1e/default/',
      'https://embed.tawk.to/5f1a2b3c4d5e6f7a8b9c0d1e/default?x=1',
    ]) {
      assert.strictEqual(needsSri(src, page), false, src);
    }
  });

  void it('still treats a hex hash directory before a file as pinned', () => {
    assert.strictEqual(needsSri('https://cdn.vendor.test/a1b2c3d4e5f6a7b8/app.js', page), true);
  });

  void it('still treats a hex hash directory as the last segment as pinned', () => {
    assert.strictEqual(needsSri('https://cdn.vendor.test/assets/a1b2c3d4e5f6a7b8c9d0', page), true);
  });
});

void describe('Placeholder text (lorem ipsum)', () => {
  void it('is not prose that mentions Lorem Ipsum', () => {
    assert.strictEqual(hasPlaceholderText('Why you should never publish Lorem Ipsum on a live page.'), false);
    assert.strictEqual(hasPlaceholderText('Designers use lorem ipsum as filler text in mock-ups.'), false);
    assert.strictEqual(hasPlaceholderText('Sit in the sun et al.'), false);
  });

  void it('is the filler itself: its opening words, or a run of its Latin words', () => {
    assert.strictEqual(hasPlaceholderText('Lorem ipsum dolor sit amet, consectetur adipiscing elit.'), true);
    assert.strictEqual(hasPlaceholderText('Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.'), true);
  });
});

void describe('copyright year and JSON-LD @id references', () => {
  void it('takes the last year of a copyright range', () => {
    assert.strictEqual(copyrightYear('© 2003-2026 Yoast BV'), 2026);
    assert.strictEqual(copyrightYear('Copyright © 2010 – 2025 Acme'), 2025);
    assert.strictEqual(copyrightYear('© 2024 Acme'), 2024);
    assert.strictEqual(copyrightYear('All rights reserved'), null);
  });

  void it('resolves an Article image given as an @id reference within the page graph', () => {
    const graph = {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Article',
          headline: 'Post',
          author: { '@id': 'https://ex.com/#me' },
          datePublished: '2024-01-01',
          image: { '@id': 'https://ex.com/post/#primaryimage' },
        },
        { '@type': 'ImageObject', '@id': 'https://ex.com/post/#primaryimage', url: 'https://ex.com/img.jpg' },
        { '@type': 'Person', '@id': 'https://ex.com/#me', name: 'Ann' },
      ],
    };
    const items = graph['@graph'];
    const pageData = {
      structuredData: { jsonLdSchemas: items.map((raw) => ({ type: raw['@type'], raw })) },
    } as unknown as PageInfo;
    const r = AdvancedSchemaValidator.validate(pageData, 'https://ex.com/post/');
    assert.ok(![...r.issues, ...r.warnings].some((i) => i.message === 'Article image URL may be invalid'));

    // A reference to a node that is not on the page is still flagged.
    const dangling = {
      structuredData: {
        jsonLdSchemas: [{ type: 'Article', raw: { ...items[0], image: { '@id': 'https://ex.com/#nothing' } } }],
      },
    } as unknown as PageInfo;
    const r2 = AdvancedSchemaValidator.validate(dangling, 'https://ex.com/post/');
    assert.ok(r2.warnings.some((i) => i.message === 'Article image URL may be invalid'));
  });
});

void describe('WordPress plugins: plugins directory from the asset URLs', () => {
  void it('finds plugins under Bedrock /app/plugins/ and reads each readme where it was seen', async () => {
    const { plugins, pluginPaths } = extractWpPluginsWithPath(
      [
        'https://ex.com/app/themes/site/style.css?ver=1',
        'https://ex.com/app/plugins/woocommerce/assets/js/a.js?ver=8.1.0',
        'https://ex.com/app/plugins/helpful-pro/x.css',
        'https://cdn.ex.com/wp-content/plugins/contact-form-7/s.css',
        'https://ex.com/wp/wp-includes/js/jquery/jquery.min.js',
      ],
      'https://www.ex.com',
    );
    assert.deepStrictEqual([...plugins.keys()], ['woocommerce', 'helpful-pro', 'contact-form-7']);
    assert.strictEqual(pluginPaths.get('woocommerce'), '/app/plugins');
    assert.strictEqual(pluginPaths.get('contact-form-7'), '/wp-content/plugins');
    const asked: string[] = [];
    await WordPressPluginsAnalyzer.analyze(
      'https://ex.com',
      plugins,
      async (url) => {
        asked.push(url);
        return null;
      },
      '',
      { pluginPaths },
    );
    assert.ok(asked.includes('https://ex.com/app/plugins/woocommerce/readme.txt'));
    assert.ok(asked.includes('https://ex.com/wp-content/plugins/contact-form-7/readme.txt'));
  });

  void it('/wp-content/plugins/ on an offload CDN counts; its readme is read from the site', async () => {
    const { plugins, pluginPaths } = extractWpPluginsWithPath(
      [
        'https://example.b-cdn.net/wp-content/plugins/elementor/assets/a.js?ver=3.20.1',
        'https://d111111abcdef8.cloudfront.net/wp-content/plugins/wpforms/x.css',
        'https://ex.com/blog/wp-content/plugins/akismet/a.js',
      ],
      'https://ex.com',
    );
    assert.deepStrictEqual(
      [...plugins],
      [
        ['elementor', '3.20.1'],
        ['wpforms', null],
        ['akismet', null],
      ],
    );
    assert.strictEqual(pluginPaths.get('elementor'), '/wp-content/plugins');
    assert.strictEqual(pluginPaths.get('akismet'), '/blog/wp-content/plugins');
    const asked: string[] = [];
    await WordPressPluginsAnalyzer.analyze(
      'https://ex.com',
      plugins,
      async (url) => {
        asked.push(url);
        return null;
      },
      '',
      { pluginPaths },
    );
    assert.ok(asked.includes('https://ex.com/wp-content/plugins/elementor/readme.txt'));
  });

  void it('a plugins/ folder inside a theme, on another site, or with no WordPress themes beside it is not a plugin', () => {
    const { plugins } = extractWpPluginsWithPath(
      [
        'https://ex.com/wp-content/themes/acme/assets/plugins/slick/slick.js',
        'https://cdn.jsdelivr.net/gh/a/b/plugins/zoom/zoom.js',
        'https://ex.com/static/plugins/slider/slider.js',
        'https://ex.com/wp/wp-includes/js/wp-embed.js',
      ],
      'https://ex.com',
    );
    assert.strictEqual(plugins.size, 0);
  });
});
