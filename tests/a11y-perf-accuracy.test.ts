/**
 * Regression tests for false or overstated accessibility, agentic, performance and visual findings
 * (form labels, accessible names, render-blocking count, Shadow DOM share, LCP preload, unused code,
 * JS-rendered content, click errors, failed media, template tokens).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parse } from 'node-html-parser';
import { FormAccessibilityAnalyzer } from '../lib/analyzers/accessibility/form-accessibility-analyzer';
import {
  checkFormLabels,
  checkHoverOnly,
  checkInteractiveNames,
  runAgenticChecks,
} from '../lib/analyzers/agentic/agentic-checks';
import type { ChromePage, Issue, PageInfo } from '../lib/types';
import { startTestBrowser } from './helpers/browser';

const PAGE = 'https://site.test/contact';

const LABEL_FINDINGS = new Set(['Form inputs missing labels', 'Placeholder used instead of label']);

/** The form analyzer's label findings for one page (autocomplete and form-action findings left out). */
async function formFindings(html: string): Promise<Issue[]> {
  const parsed = parse(html) as unknown as Parameters<typeof FormAccessibilityAnalyzer.analyze>[1];
  const { issues, warnings } = await FormAccessibilityAnalyzer.analyze({} as ChromePage, parsed, PAGE);
  return [...issues, ...warnings].filter((f) => LABEL_FINDINGS.has(f.message ?? ''));
}

const titles = (fs: Issue[]) => fs.map((f) => f.message).sort();

void describe('form labels: a placeholder-only input is reported once', () => {
  const placeholderOnly = '<form><input type="email" name="email" placeholder="Your email"><button>Go</button></form>';

  void it('the form analyzer reports it only as "Placeholder used instead of label", at MEDIUM, not as a WCAG failure', async () => {
    const fs = await formFindings(placeholderOnly);
    assert.deepStrictEqual(titles(fs), ['Placeholder used instead of label']);
    assert.strictEqual(fs[0]!.severity, 'medium');
    assert.doesNotMatch(fs[0]!.detail ?? '', /WCAG/);
  });

  void it('the agentic form-label check accepts the placeholder as the name', () => {
    assert.strictEqual(checkFormLabels(parse(placeholderOnly)).passed, true);
    assert.deepStrictEqual(runAgenticChecks(placeholderOnly).issues, []);
  });

  void it('an input with no name at all is still "Form inputs missing labels" (HIGH)', async () => {
    const fs = await formFindings('<form><input type="text" name="city"><button>Go</button></form>');
    assert.deepStrictEqual(titles(fs), ['Form inputs missing labels']);
    assert.strictEqual(fs[0]!.severity, 'high');
  });

  void it('the site-wide pass no longer emits a per-page "Page has form accessibility issues"; the aggregate carries pages', () => {
    const page = (n: number) =>
      ({ formData: { totalForms: 1, totalInputs: 2, inputsWithoutLabels: n } }) as unknown as PageInfo;
    const { issues, warnings } = FormAccessibilityAnalyzer.analyzeSiteWide({
      'https://site.test/a': page(1),
      'https://site.test/b': page(2),
      'https://site.test/c': page(0),
    });
    assert.ok(!warnings.some((w) => w.message === 'Page has form accessibility issues'));
    assert.strictEqual(issues.length, 1);
    assert.strictEqual(issues[0]!.message, 'Form inputs across the site are missing labels');
    assert.strictEqual(issues[0]!.pages, 2);
  });
});

void describe('form labels: false positives', () => {
  void it('a <label for> outside the form names the field', async () => {
    const html =
      '<label for="nl">Newsletter</label><form><input id="nl" type="email" name="email"><button>Go</button></form>';
    assert.deepStrictEqual(await formFindings(html), []);
    assert.strictEqual(checkFormLabels(parse(html)).passed, true);
  });

  void it('hidden, aria-hidden, <template> and honeypot inputs are skipped', async () => {
    const html = `
      <form>
        <label>Name <input name="name"></label>
        <div style="display:none"><input name="a"></div>
        <div hidden><input name="b"></div>
        <div aria-hidden="true"><input name="c"></div>
        <template><input name="d"></template>
        <input name="hp" type="text">
        <input name="website_honeypot" type="text">
        <div style="position:absolute; left:-9999px"><input name="url" tabindex="-1"></div>
        <button>Send</button>
      </form>`;
    assert.deepStrictEqual(await formFindings(html), []);
    assert.strictEqual(checkFormLabels(parse(html)).passed, true);
    assert.strictEqual(checkInteractiveNames(parse(html)).passed, true);
  });

  void it('a tabindex=-1 field that stays on screen is still checked', () => {
    assert.strictEqual(checkFormLabels(parse('<form><input name="q" tabindex="-1"></form>')).passed, false);
  });
});

void describe('agentic accessible names', () => {
  void it('a button named by its icon (svg role=img aria-label, svg <title>, img alt) has a name', () => {
    const html = `
      <button><svg role="img" aria-label="Close"><path d="M0 0"/></svg></button>
      <button><svg><title>Menu</title><path d="M0 0"/></svg></button>
      <a href="/cart"><img src="cart.svg" alt="Cart"></a>
      <span id="lbl">Search</span><button aria-labelledby="lbl"><svg></svg></button>
      <button><svg aria-labelledby="lbl"></svg></button>`;
    assert.deepStrictEqual(checkInteractiveNames(parse(html)).offenders, []);
  });

  void it('an icon button without any name is still flagged', () => {
    assert.deepStrictEqual(checkInteractiveNames(parse('<button><svg><path d="M0 0"/></svg></button>')).offenders, [
      '<button>',
    ]);
  });
});

void describe('agentic hover-only: back-to-top and skip links', () => {
  void it('exempts back-to-top links and href="#top"', () => {
    const html = `
      <a href="#">Back to top</a>
      <a href="#" aria-label="Scroll to top"><svg></svg></a>
      <a href="#">↑ Top</a>
      <a href="#top"><svg></svg></a>`;
    assert.deepStrictEqual(checkHoverOnly(parse(html)).offenders, []);
  });

  void it('flags a skip link with a bare "#" and a javascript: back-to-top link', () => {
    assert.strictEqual(checkHoverOnly(parse('<a href="#">Skip to content</a>')).offenders.length, 1);
    assert.strictEqual(checkHoverOnly(parse('<a href="javascript:void(0)">Back to top</a>')).offenders.length, 1);
  });

  void it('still flags a bare "#" link that does something else', () => {
    assert.deepStrictEqual(checkHoverOnly(parse('<a href="#">Open gallery</a>')).offenders, ['<a>']);
  });
});

// ─── Real-browser checks (Playwright Chromium) ──────────────────────────────

/**
 * Opens `html` at `url` in headless Chromium, serving `assets` (path → [content type, body]) from the
 * same fake origin, runs `fn` and closes the browser. tsx compiles with keepNames, so the page gets a
 * `__name` stub as the crawler gives it.
 */
async function inBrowser<T>(
  html: string,
  fn: (page: ChromePage) => Promise<T>,
  assets: Record<string, [string, string]> = {},
  url = 'https://site.test/page',
): Promise<T> {
  const browser = await startTestBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 414, height: 896 } });
    await context.addInitScript({ content: 'window.__name = window.__name || function (f) { return f; };' });
    const page = await context.newPage();
    await page.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.href === url) return route.fulfill({ contentType: 'text/html', body: html });
      const asset = assets[u.pathname] ?? assets[u.href];
      if (asset) return route.fulfill({ contentType: asset[0], body: asset[1] });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(150);
    return await fn(page as unknown as ChromePage);
  } finally {
    await browser.close();
  }
}

void describe('accessibility analyzer naming rules', () => {
  void it('does not deduct for button-like inputs, wrapped inputs, labels outside the form, or image links with alt', async () => {
    const { AccessibilityAnalyzer } = await import('../lib/analyzers/accessibility/accessibility-analyzer');
    const html = `<!doctype html><html lang="en"><body>
      <label for="ext">Email</label>
      <form>
        <input id="ext" type="email">
        <label>Name <input type="text"></label>
        <input type="text" placeholder="City">
        <input type="submit" value="Send"><input type="reset"><input type="button" value="Go">
        <input type="image" src="/go.png" alt="Go">
        <div style="display:none"><input type="text"></div>
        <input type="text" name="hp">
      </form>
      <a href="/home"><img src="/logo.png" alt="Home"></a>
      <button><svg role="img" aria-label="Close"></svg></button>
      <div role="button"><svg><title>Menu</title></svg></div>
    </body></html>`;
    const a = await inBrowser(html, (page) => AccessibilityAnalyzer.analyzeAccessibility(page));
    assert.strictEqual(a.forms.inputsWithoutLabels, 0, a.forms.issues.join('; '));
    assert.strictEqual(a.interactive.linksWithoutText, 0);
    assert.strictEqual(a.interactive.buttonsWithoutText, 0);
    assert.strictEqual(a.aria.missingLabels, 0);
  });

  void it('still deducts for a field and an image link with no name', async () => {
    const { AccessibilityAnalyzer } = await import('../lib/analyzers/accessibility/accessibility-analyzer');
    const html =
      '<!doctype html><html lang="en"><body><form><input type="text"></form><a href="/x"><img src="/x.png"></a></body></html>';
    const a = await inBrowser(html, (page) => AccessibilityAnalyzer.analyzeAccessibility(page));
    assert.strictEqual(a.forms.inputsWithoutLabels, 1);
    assert.strictEqual(a.interactive.linksWithoutText, 1);
  });
});

void describe('render-blocking resources', () => {
  const JS: [string, string] = ['application/javascript', '/* js */'];
  const CSS: [string, string] = ['text/css', 'body{}'];

  void it('counts only parser-blocking <head> scripts and stylesheets', async () => {
    const { ResourceOptimizationAnalyzer } =
      await import('../lib/analyzers/performance/resource-optimization-analyzer');
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="/main.css">
      <script src="/head.js"></script>
      <link rel="stylesheet" href="/print.css" media="print" onload="this.media='all'">
      <link rel="preload" as="style" href="/late.css" onload="this.rel='stylesheet'">
      <link rel="stylesheet" href="/wide.css" media="(min-width: 2000px)">
      <script src="/legacy.js" nomodule></script>
      <script src="/mod.js" type="module"></script>
      <script src="/a.js" async></script><script src="/d.js" defer></script>
      </head><body><p>x</p>
      <script src="/b1.js"></script><script src="/b2.js"></script><script src="/b3.js"></script>
      <script src="/b4.js"></script><script src="/b5.js"></script>
      <script>for (const n of ['i1','i2','i3','i4','i5']) { const s = document.createElement('script'); s.src = '/' + n + '.js'; document.head.appendChild(s); }</script>
      </body></html>`;
    const scripts = ['head', 'legacy', 'mod', 'a', 'd', 'b1', 'b2', 'b3', 'b4', 'b5', 'i1', 'i2', 'i3', 'i4', 'i5'];
    const assets = Object.fromEntries([
      ...scripts.map((n) => [`/${n}.js`, JS] as const),
      ...['main', 'print', 'late', 'wide'].map((n) => [`/${n}.css`, CSS] as const),
    ]);
    const r = await inBrowser(
      html,
      (page) => ResourceOptimizationAnalyzer.analyzeResourceOptimization(page, [], 'https://site.test/page'),
      assets,
    );
    assert.strictEqual(r.renderBlocking.blockingScripts, 1);
    assert.strictEqual(r.renderBlocking.blockingStyles, 1);
    assert.deepStrictEqual(r.issues, []);
  });

  void it('still reports a <head> full of parser-blocking files', async () => {
    const { ResourceOptimizationAnalyzer } =
      await import('../lib/analyzers/performance/resource-optimization-analyzer');
    const names = ['s1', 's2', 's3', 's4'];
    const html = `<!doctype html><html><head>${names.map((n) => `<script src="/${n}.js"></script>`).join('')}
      <link rel="stylesheet" href="/c1.css"><link rel="stylesheet" href="/c2.css"></head><body>x</body></html>`;
    const assets = Object.fromEntries([
      ...names.map((n) => [`/${n}.js`, JS] as const),
      ['/c1.css', CSS] as const,
      ['/c2.css', CSS] as const,
    ]);
    const r = await inBrowser(
      html,
      (page) => ResourceOptimizationAnalyzer.analyzeResourceOptimization(page, [], 'https://site.test/page'),
      assets,
    );
    assert.strictEqual(r.renderBlocking.totalBlocking, 6);
    assert.strictEqual(r.issues[0]?.message, 'Some pages have too many render-blocking resources');
    assert.match(r.issues[0]!.detail!, /4 scripts, 2 styles/);
  });
});

void describe('Shadow DOM share', () => {
  /** Attaches an open shadow root with `inner` to every element matching `selector`. */
  const shadow = (selector: string, inner: string) =>
    `<script>for (const el of document.querySelectorAll(${JSON.stringify(selector)})) el.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(inner)};</script>`;
  const run = async (html: string) => {
    const { WebComponentAnalyzer } = await import('../lib/analyzers/seo/web-component-analyzer');
    return inBrowser(html, (page) =>
      WebComponentAnalyzer.analyze(
        page,
        parse(html) as unknown as Parameters<typeof WebComponentAnalyzer.analyze>[1],
        PAGE,
      ),
    );
  };
  const article = '<main><h1>Our guide</h1><p>' + 'Plain light DOM paragraph text. '.repeat(20) + '</p></main>';

  void it('a cookie widget with styles, links and a heading in its shadow root yields no finding', async () => {
    const widget =
      '<style>' +
      '.x{color:red}'.repeat(300) +
      '</style><h2>We use cookies</h2><p>Read our <a href="/privacy">policy</a>.</p><div hidden>' +
      'Hidden vendor list. '.repeat(100) +
      '</div>';
    const r = await run(
      `<!doctype html><body>${article}<cookie-consent></cookie-consent>${shadow('cookie-consent', widget)}</body>`,
    );
    assert.deepStrictEqual([...r.issues, ...r.warnings], []);
    assert.strictEqual(r.webComponentData.shadowDomTextLength, 0);
    assert.ok(r.webComponentData.lightDomTextLength > 500);
  });

  void it('reads the shadow text of a host styled display: contents', async () => {
    const body = '<h2>Main article</h2><p>' + 'Shadow rendered article text. '.repeat(40) + '</p>';
    const r = await run(
      `<!doctype html><body><style>article-body{display:contents}</style><article-body></article-body>${shadow('article-body', body)}</body>`,
    );
    assert.ok(r.webComponentData.shadowDomTextLength > 500, String(r.webComponentData.shadowDomTextLength));
  });

  void it('counts only visible shadow text: style text and hidden panels are left out', async () => {
    const card =
      '<style>' +
      '.card{margin:0}'.repeat(200) +
      '</style><p>Short card</p><div style="display:none">' +
      'Hidden tab. '.repeat(200) +
      '</div>';
    const r = await run(
      `<!doctype html><body>${article}<product-card></product-card>${shadow('product-card', card)}</body>`,
    );
    assert.strictEqual(r.webComponentData.shadowDomTextLength, 'Short card'.length);
    assert.ok(!r.issues.some((i) => i.message === 'Most content in Shadow DOM'));
  });

  void it('still reports a page whose readable content sits in a shadow root', async () => {
    const app =
      '<h1>Catalogue</h1><a href="/p/1">Product one</a><p>' + 'Visible shadow paragraph text. '.repeat(30) + '</p>';
    const r = await run(`<!doctype html><body><p>Footer</p><shop-app></shop-app>${shadow('shop-app', app)}</body>`);
    const messages = r.issues.map((i) => i.message);
    assert.ok(messages.includes('Most content in Shadow DOM'));
    assert.ok(messages.includes('Heading content in Shadow DOM'));
    assert.ok(messages.includes('Links inside Shadow DOM'));
  });

  void it('does not restate the per-page findings site-wide', async () => {
    const { WebComponentAnalyzer } = await import('../lib/analyzers/seo/web-component-analyzer');
    const page = {
      webComponentData: { totalShadowRoots: 1, contentInShadowDom: { headings: true, links: true } },
    } as unknown as PageInfo;
    assert.deepStrictEqual(WebComponentAnalyzer.analyzeSiteWide({ [PAGE]: page }).issues, []);
  });
});

void describe('LCP image preload', () => {
  const HERO = 'https://site.test/img/hero-1200.jpg';
  const findings = async (html: string, servedHtml?: string) => {
    const { ResourceHintsAnalyzer, collectResourceHints } =
      await import('../lib/analyzers/performance/resource-hints-analyzer');
    const pageData = {
      lcpUrl: HERO,
      resourceHints: collectResourceHints(parse(html), PAGE, servedHtml),
    } as unknown as PageInfo;
    return {
      page: ResourceHintsAnalyzer.analyze(pageData, PAGE).issues,
      site: ResourceHintsAnalyzer.analyzeSiteWide({ [PAGE]: pageData }).issues,
    };
  };

  void it('a preload with only imagesrcset counts', async () => {
    const r = await findings(
      '<head><link rel="preload" as="image" imagesrcset="/img/hero-600.jpg 600w, /img/hero-1200.jpg 1200w" imagesizes="100vw"></head>',
    );
    assert.deepStrictEqual(r.page, []);
    assert.deepStrictEqual(r.site, []);
  });

  void it('an LCP <img fetchpriority="high"> in the HTML needs no preload; loading="eager" is the default', async () => {
    assert.deepStrictEqual((await findings('<img src="/img/hero-1200.jpg" fetchpriority="high">')).page, []);
    assert.deepStrictEqual(
      (await findings('<img src="/img/hero-600.jpg" srcset="/img/hero-1200.jpg 2x" fetchpriority="high">')).page,
      [],
    );
    assert.strictEqual((await findings('<img src="/img/hero-1200.jpg" loading="eager">')).page.length, 1);
    // The served HTML decides when given.
    assert.deepStrictEqual(
      (await findings('<img src="/img/hero-1200.jpg">', '<img src="/img/hero-1200.jpg" fetchpriority="high">')).page,
      [],
    );
  });

  void it('an LCP image with no hint is reported at MEDIUM, and the site-wide finding carries the page count', async () => {
    const r = await findings('<img src="/img/hero-1200.jpg">');
    assert.deepStrictEqual(
      r.page.map((i) => [i.message, i.severity]),
      [['LCP image not preloaded', 'medium']],
    );
    assert.strictEqual(r.site[0]?.message, 'LCP images not preloaded across site');
    assert.strictEqual(r.site[0]?.severity, 'medium');
    assert.strictEqual(r.site[0]?.pages, 1);
  });
});

void describe('unused code: first-party bytes decide', () => {
  /** A page whose coverage client reports these scripts (length / unused in characters, wire = ×0.3). */
  const coverage = async (scripts: { url: string; length: number; unused: number }[]) => {
    const { CodeCoverageAnalyzer } = await import('../lib/analyzers/performance/code-coverage-analyzer');
    const client = {
      send: async (method: string) => {
        if (method === 'Profiler.takePreciseCoverage') {
          return {
            result: scripts.map((s) => ({
              url: s.url,
              functions: [
                {
                  ranges: [
                    { startOffset: 0, endOffset: s.length, count: 1 },
                    { startOffset: 0, endOffset: s.unused, count: 0 },
                  ],
                },
              ],
            })),
          };
        }
        if (method === 'CSS.stopRuleUsageTracking') return { ruleUsage: [] };
        return {};
      },
      detach: async () => {},
      on: () => {},
    };
    const page = { __coverageClient: client, __cssStyleSheets: new Map(), evaluate: async () => ({}) };
    const r = await CodeCoverageAnalyzer.analyze(page as never, [], 'https://www.site.test/page');
    return [...r.issues, ...r.warnings];
  };

  void it('third-party tags cannot push a page over the "Large amount of unused code" threshold', async () => {
    const fs = await coverage([
      { url: 'https://www.site.test/app.js', length: 1_000_000, unused: 900_000 },
      { url: 'https://www.googletagmanager.com/gtm.js', length: 3_000_000, unused: 2_700_000 },
    ]);
    assert.ok(!fs.some((f) => f.message === 'Large amount of unused code'));
    assert.ok(fs.some((f) => f.message === 'High percentage of unused JavaScript'));
  });

  void it('own code over the threshold is reported once, naming third-party bytes apart', async () => {
    const fs = await coverage([
      { url: 'https://static.site.test/app.js', length: 2_000_000, unused: 1_900_000 },
      { url: 'https://www.googletagmanager.com/gtm.js', length: 1_000_000, unused: 900_000 },
    ]);
    assert.deepStrictEqual(
      fs.map((f) => [f.message, f.severity]),
      [['Large amount of unused code', 'high']],
    );
    assert.match(fs[0]!.detail!, /site's own JavaScript and CSS/);
    assert.match(fs[0]!.detail!, /Third-party .*\(www\.googletagmanager\.com\), not counted here/);
    assert.match(fs[0]!.detail!, /app\.js/);
    assert.doesNotMatch(fs[0]!.detail!, /gtm\.js/);
  });
});

void describe('content rendered by JavaScript', () => {
  const words = (n: number, w = 'word') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');
  const run = async (raw: string, rendered: string) => {
    const { JavaScriptRenderingAnalyzer } = await import('../lib/analyzers/seo/javascript-rendering-analyzer');
    const r = JavaScriptRenderingAnalyzer.analyze(
      { rawHtml: raw, renderedHtml: rendered } as unknown as PageInfo,
      PAGE,
    );
    return r.issues.filter((i) => i.message === 'Significant content rendered by JavaScript');
  };
  const doc = (body: string) => `<html><head><title>T</title></head><body>${body}</body></html>`;

  void it('250 JS-added words on a 3,000-word article are not "significant"', async () => {
    const article = `<main><h1>Guide</h1><p>${words(3000)}</p></main>`;
    assert.deepStrictEqual(await run(doc(article), doc(`${article}<section>${words(250, 'review')}</section>`)), []);
  });

  void it('hidden markup and JSON/script text added by JavaScript are not words', async () => {
    const base = `<main><p>${words(300)}</p></main>`;
    const added =
      `<div style="display:none">${words(400, 'menu')}</div><div hidden>${words(300, 'modal')}</div>` +
      `<script type="application/json">${JSON.stringify({ text: words(500, 'blob') })}</script><template>${words(300, 'tpl')}</template>`;
    assert.deepStrictEqual(await run(doc(base), doc(base + added)), []);
  });

  void it('a page whose visible body comes from JavaScript is still reported', async () => {
    const fs = await run(doc('<div id="app"></div>'), doc(`<div id="app"><p>${words(400)}</p></div>`));
    assert.strictEqual(fs.length, 1);
    assert.match(fs[0]!.detail!, /100% of the rendered page/);
  });
});

void describe('interaction probe: which errors a click or a search is blamed for', () => {
  const pageUrl = 'https://www.site.test/page';

  void it('a click keeps errors thrown inside the handler or from first-party scripts only', async () => {
    const { clickErrors } = await import('../lib/analyzers/visual/interaction-probe');
    const errors = clickErrors(
      [
        { message: 'handler broke', inClick: true, file: 'https://ads.other.test/x.js' },
        { message: 'own bundle broke', inClick: false, file: 'https://static.site.test/app.js' },
        { message: 'own inline broke', inClick: false, stack: 'Error: x\n    at https://www.site.test/page:12:3' },
        { message: 'ad timer broke', inClick: false, file: 'https://ads.other.test/x.js' },
        { message: 'unknown source', inClick: false },
        { message: 'page noise', inClick: true },
      ],
      pageUrl,
      new Set(['page noise']),
    );
    assert.deepStrictEqual(errors, ['handler broke', 'own bundle broke', 'own inline broke']);
  });

  void it('a search keeps only errors before the page navigated, minus background errors', async () => {
    const { searchErrors } = await import('../lib/analyzers/visual/interaction-probe');
    const errors = ['loaded: x', 'typing broke', 'background tick', 'results page broke'];
    assert.deepStrictEqual(searchErrors(errors, 1, 3, new Set(['background tick'])), ['typing broke']);
    assert.deepStrictEqual(searchErrors(errors, 3, null), ['results page broke']);
  });

  void it('in a real page, a third-party timer error is not blamed on a working button; a throwing handler is', async () => {
    const { InteractionProbe, CLICK_ERROR_MESSAGE } = await import('../lib/analyzers/visual/interaction-probe');
    const html = `<!doctype html><html><body><main>
      <p>Content</p>
      <button type="button" id="ok" onclick="this.classList.toggle('on')">Show details</button>
      <button type="button" id="bad" onclick="window.notDefinedFn()">Load more</button>
      </main><script src="https://cdn.ads.test/tick.js"></script></body></html>`;
    const tick = "setInterval(function () { throw new Error('ad tick ' + Date.now()); }, 150);";
    const data = await inBrowser(
      html,
      (page) => InteractionProbe.run(page, pageUrl),
      { 'https://cdn.ads.test/tick.js': ['application/javascript', tick] },
      pageUrl,
    );
    const clickErrorsFound = data.issues.filter((i) => i.message === CLICK_ERROR_MESSAGE);
    assert.strictEqual(clickErrorsFound.length, 1, JSON.stringify(data));
    assert.match(clickErrorsFound[0]!.detail!, /Load more/);
    assert.match(clickErrorsFound[0]!.detail!, /notDefinedFn/);
  });
});

void describe('failed media requests: tracking beacons are not visible images', () => {
  void it('drops beacons to tracker hosts and beacon paths, keeps real images', async () => {
    const { classifyFailedMediaRequests } = await import('../lib/analyzers/visual/broken-media-analyzer');
    const img = (status: number) => ({ resourceType: 'image', status });
    const failed = classifyFailedMediaRequests({
      'https://www.google-analytics.com/g/collect?v=2&tid=G-1': img(503),
      'https://www.facebook.com/tr/?id=1&ev=PageView': img(400),
      'https://bat.bing.com/action/0?ti=1': img(404),
      'https://px.ads.linkedin.com/collect/?pid=1': img(403),
      'https://site.test/pixel.gif?e=view': img(404),
      'https://site.test/track?e=view': img(500),
      'https://site.test/img/hero.jpg': img(404),
      'https://site.test/img/pixel-art.png': img(404),
      'https://cdn.site.test/logo.png': img(500),
    });
    assert.deepStrictEqual(
      failed.map((f) => f.url),
      ['https://site.test/img/hero.jpg', 'https://site.test/img/pixel-art.png', 'https://cdn.site.test/logo.png'],
    );
  });
});

void describe('unrendered template tokens: prose and code are not page defects', () => {
  void it('prose about code is not flagged', async () => {
    const { findTemplateTokens } = await import('../lib/analyzers/visual/text-integrity-analyzer');
    for (const text of [
      'Check whether value === undefined before reading it.',
      'Returns: NaN',
      'Return value: undefined',
      'In your theme, write {{ product.title }} to show the name.',
      'Use the {{ cart.total }} variable in the footer.',
      'The tag "{{ shop.name }}" prints the store name.',
      'Logging an object prints [object Object] instead of its fields.',
    ]) {
      assert.deepStrictEqual(findTemplateTokens(text), [], text);
    }
  });

  void it('a value slot that shows undefined / NaN / [object Object] is still flagged', async () => {
    const { findTemplateTokens } = await import('../lib/analyzers/visual/text-integrity-analyzer');
    assert.deepStrictEqual(findTemplateTokens('Price: $NaN'), ['NaN']);
    assert.deepStrictEqual(findTemplateTokens('Name:undefined'), ['undefined']);
    assert.deepStrictEqual(findTemplateTokens('Total €NaN'), ['NaN']);
    assert.deepStrictEqual(findTemplateTokens('Author: [object Object]'), ['[object Object]']);
    assert.deepStrictEqual(findTemplateTokens('Hello {{ user.name }}, welcome back'), ['{{ user.name }}']);
  });

  void it('in a real page, highlighted and monospace code is skipped; a broken value slot is not', async () => {
    const { TextIntegrityAnalyzer } = await import('../lib/analyzers/visual/text-integrity-analyzer');
    const html = `<!doctype html><html><body>
      <div class="highlight"><span class="token">value === undefined</span></div>
      <div class="language-liquid">{{ product.title }}</div>
      <p>Call <span style="font-family: Menlo, monospace">parseInt('x') // NaN</span> to see it.</p>
      <div class="code-sample">Price: $NaN</div>
      <dl><dt>Price</dt><dd>$NaN</dd></dl>
    </body></html>`;
    const r = await inBrowser(html, (page) => TextIntegrityAnalyzer.analyze(page, PAGE));
    assert.deepStrictEqual(r.templateTokens, ['NaN']);
  });
  void it('a page-level lang- class or a promo-code box does not switch the text checks off', async () => {
    const { TextIntegrityAnalyzer } = await import('../lib/analyzers/visual/text-integrity-analyzer');
    const html = `<!doctype html><html class="language-de"><body class="lang-en">
      <p>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>
      <div class="promo-code">Total: $NaN</div>
      <div class="hljs">{{ not.a.finding }}</div>
    </body></html>`;
    const r = await inBrowser(html, (page) => TextIntegrityAnalyzer.analyze(page, PAGE));
    assert.deepStrictEqual(r.templateTokens, ['NaN']);
    assert.strictEqual(r.placeholderText, true);
  });
});
