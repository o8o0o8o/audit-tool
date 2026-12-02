/**
 * Wrong findings from the www.mammoet.com quick scan of 2026-12-02, rechecked against Lighthouse,
 * axe, CrUX and the live site. Each block checks that the false result is gone AND that the real
 * problem the check exists for is still reported.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parse } from 'node-html-parser';
import { stripConsentUi, isInsideConsentUi } from '../lib/utils/consent-ui';
import { JavaScriptRenderingAnalyzer } from '../lib/analyzers/seo/javascript-rendering-analyzer';
import { TechnicalSEOAnalyzer } from '../lib/analyzers/seo/technical-seo-analyzer';
import { checkFormLabels, checkInteractiveNames } from '../lib/analyzers/agentic/agentic-checks';
import { detectImportantPageLinks } from '../lib/utils';
import { KeywordCannibalisationAnalyzer } from '../lib/analyzers/site-wide/keyword-cannibalisation-analyzer';
import { problematicDisallowPatterns } from '../lib/parsers/robots-parser';
import { darkOnlyFailures, type ContrastFailure } from '../lib/analyzers/accessibility/dark-mode-contrast-analyzer';
import { LinkDepthAnalyzer } from '../lib/analyzers/site-wide/link-depth-analyzer';
import { PermissionsPolicyAnalyzer } from '../lib/analyzers/security/permissions-policy-analyzer';
import { CrossOriginPolicyAnalyzer } from '../lib/analyzers/security/cross-origin-policy-analyzer';
import { SecurityAnalyzer } from '../lib/analyzers/security/security-analyzer';
import { InformationDisclosureAnalyzer } from '../lib/analyzers/security/information-disclosure-analyzer';
import { IndexabilityAnalyzer } from '../lib/analyzers/seo/indexability-analyzer';
import { ResponseHeaderAnalyzer } from '../lib/analyzers/seo/response-header-analyzer';
import { isNoindex } from '../lib/analyzers/site-wide/crawl-graph-checks';
import { noindexCandidates } from '../lib/leads/sales-signals';
import type { RunData } from '../lib/leads/run-data';
import { checkFindingSignals, responseHeaderMap, type LiveSignals } from '../lib/phase3/live-verifier';
import {
  discoveryPassUrls,
  isPartialCrawl,
  recordUrlsLeft,
  resumeLosesFrontier,
  stopAtPageBudget,
} from '../lib/crawler/page-cap';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import { SEVERITY } from '../lib/constants';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PageInfo } from '../lib/types';

const words = (n: number, w = 'word') => Array.from({ length: n }, () => w).join(' ');
const ONETRUST = `<div id="onetrust-consent-sdk"><div id="onetrust-banner-sdk"><p>${words(670, 'cookie')}</p>
  <input id="ot-group-id-C0002" type="checkbox"></div></div>`;
const ONETRUST_STYLE = `<style id="onetrust-style">${'#onetrust-banner-sdk{color:red}'.repeat(4000)}</style>`;

void describe('consent manager UI is not site content', () => {
  void it('stripConsentUi removes known consent roots and leaves the rest', () => {
    const html = `<html><head>${ONETRUST_STYLE}</head><body><main><p>Site text</p></main>${ONETRUST}</body></html>`;
    const out = stripConsentUi(html);
    assert.doesNotMatch(out, /onetrust/);
    assert.match(out, /Site text/);
  });

  void it('HTML without consent markup is returned unchanged (same string)', () => {
    const html = '<html><body><div id="cookie-notes"><p>Our cookie recipes</p></div></body></html>';
    assert.strictEqual(stripConsentUi(html), html);
  });

  void it('generic "cookie" ids are kept: only known consent managers are matched', () => {
    const el = parse('<div id="cookie-banner"><p>x</p></div>').querySelector('p')!;
    assert.strictEqual(isInsideConsentUi(el), false);
  });

  void it('JS rendering: a OneTrust banner is not "content rendered by JavaScript"', () => {
    const raw = `<html><head><title>T</title></head><body><main><h1>Hi</h1><p>${words(300)}</p></main></body></html>`;
    const rendered = raw.replace('</body>', `${ONETRUST}</body>`).replace('</head>', `${ONETRUST_STYLE}</head>`);
    const r = JavaScriptRenderingAnalyzer.analyze(
      { rawHtml: raw, renderedHtml: rendered } as unknown as PageInfo,
      'https://x.com/',
    );
    const messages = [...r.issues, ...r.warnings].map((i) => i.message);
    assert.ok(!messages.includes('Significant content rendered by JavaScript'), messages.join(', '));
    assert.ok(!messages.includes('Page heavily relies on JavaScript for content'), messages.join(', '));
  });

  void it('JS rendering: real client-rendered content is still reported', () => {
    const raw = `<html><head><title>T</title></head><body><main><h1>Hi</h1><div id="app"></div></main>${ONETRUST}</body></html>`;
    const rendered = raw.replace('<div id="app"></div>', `<div id="app"><p>${words(400)}</p></div>`);
    const r = JavaScriptRenderingAnalyzer.analyze(
      { rawHtml: raw, renderedHtml: rendered } as unknown as PageInfo,
      'https://x.com/',
    );
    assert.ok(r.issues.some((i) => i.message === 'Significant content rendered by JavaScript'));
  });

  void it('inline CSS: the consent manager stylesheet is not counted, the site’s own is', () => {
    const page = parse(
      `<html><head>${ONETRUST_STYLE}<style>${'.a{color:red}'.repeat(10)}</style></head><body></body></html>`,
    );
    const { inlineCssSize } = TechnicalSEOAnalyzer.analyzeInlineResources(page as never);
    assert.strictEqual(inlineCssSize, '.a{color:red}'.length * 10);
  });
});

void describe('form labels and accessible names', () => {
  const page = (body: string) => parse(`<html><body>${body}</body></html>`);

  void it('a hidden reCAPTCHA response textarea is not an unlabelled field', () => {
    const root = page(`
      <textarea id="g-recaptcha-response-100000" class="g-recaptcha-response" style="width: 250px; display: none;"></textarea>
      <div hidden><input type="text" name="h"></div>
      <div aria-hidden="true"><input type="text" name="a"></div>`);
    assert.deepStrictEqual(checkFormLabels(root).offenders, []);
  });

  void it('visible unlabelled fields are still reported, a placeholder alone included', () => {
    const root = page(`<input type="text" name="q"><select name="s"><option>a</option></select>
      <input type="search" name="name" placeholder="Start typing to search">`);
    assert.deepStrictEqual(checkFormLabels(root).offenders, ['<input>', '<select>', '<input>']);
  });

  void it('a placeholder-only field with tabindex is reported once per check, by the label rule', () => {
    const root = page('<input type="text" class="multiselect__input" placeholder="Sector" tabindex="0">');
    assert.deepStrictEqual(checkInteractiveNames(root).offenders, ['<input.multiselect__input>']);
  });

  void it('an empty visible link is still reported; one inside aria-hidden is not', () => {
    const root = page(`<a href="/a" class="full-link"></a>
      <section aria-hidden="true"><a href="/b" class="clone" tabindex="-1"></a></section>`);
    assert.deepStrictEqual(checkInteractiveNames(root).offenders, ['<a.full-link>']);
  });

  void it('a labelled field with tabindex is not an unnamed interactive element', () => {
    const root = page('<label for="e">Email</label><input id="e" type="email" tabindex="0">');
    assert.deepStrictEqual(checkInteractiveNames(root).offenders, []);
  });
});

void describe('privacy policy link in other languages', () => {
  const links = (html: string) => detectImportantPageLinks(parse(html) as never).hasPrivacyPolicy;
  void it('German, French and Dutch privacy links count', () => {
    assert.ok(links('<a href="/de/ethik-und-compliance/datenschutzerklarung/">Datenschutz</a>'));
    assert.ok(links('<a href="/fr/legal">Politique de confidentialité</a>'));
    assert.ok(links('<a href="/nl/privacybeleid">Privacybeleid</a>'));
  });
  void it('a page with no privacy link is still reported as such', () => {
    assert.ok(!links('<a href="/de/kontakt">Kontakt</a><a href="/about">About</a>'));
  });
});

void describe('keyword cannibalisation', () => {
  const page = (title: string) => ({ status: 200, title }) as unknown as PageInfo;

  void it('the brand comes from the host without www.', () => {
    const brand = KeywordCannibalisationAnalyzer.detectBrandName({ 'https://www.mammoet.com/a': page('x') });
    assert.ok(brand.has('mammoet'), [...brand].join(','));
  });

  void it('no phrase across a title separator ("services | Mammoet")', () => {
    const titles = [
      'Refinery turnarounds services | Mammoet',
      'Mine maintenance services | Mammoet',
      'Onshore wind sector solutions and services| Mammoet',
    ];
    const pages = Object.fromEntries(titles.map((t, i) => [`https://www.mammoet.com/p${i}/`, page(t)]));
    const r = KeywordCannibalisationAnalyzer.analyze(pages);
    const details = [...r.issues, ...r.warnings].map((i) => i.detail ?? '').join('\n');
    assert.doesNotMatch(details, /services mammoet/);
    // Without a brand: still no phrase across "|".
    assert.ok(!KeywordCannibalisationAnalyzer.extractKeywords('Crane hire | Acme Lifting').includes('hire acme'));
  });

  void it('a phrase repeated inside the titles is still found', () => {
    const kws = KeywordCannibalisationAnalyzer.extractKeywords(
      'Heavy lifting services | Mammoet',
      new Set(['mammoet']),
    );
    assert.ok(kws.includes('heavy lifting'));
  });
});

void describe('robots.txt query-parameter rule', () => {
  const all = 'Blocks all URLs with query parameters';
  void it('"/*?gclid=" does not block every query string', () => {
    assert.ok(!problematicDisallowPatterns('/*?gclid=').includes(all));
    assert.ok(!problematicDisallowPatterns('/*?utm_source=').includes(all));
  });
  void it('the bare rule is still reported', () => {
    for (const p of ['/*?', '/*?*', '*?']) assert.ok(problematicDisallowPatterns(p).includes(all), p);
  });
  void it('the other patterns are unchanged', () => {
    assert.deepStrictEqual(problematicDisallowPatterns('/tag/'), ['Blocks tag pages']);
  });
});

void describe('dark-mode contrast', () => {
  const f = (over: Partial<ContrastFailure>): ContrastFailure => ({
    text: 'FEATURE',
    selector: 'strong',
    ratio: 4,
    fg: 'rgb(255, 255, 255)',
    bg: 'rgb(255, 0, 0)',
    large: false,
    ...over,
  });
  void it('the same failure in both schemes is not a dark-mode finding', () => {
    const r = darkOnlyFailures({ checked: 27, failures: [f({})] }, { checked: 27, failures: [f({})] });
    assert.strictEqual(r.failures.length, 0);
  });
  void it('a failure only the dark theme has is kept', () => {
    const dark = f({ fg: 'rgb(60, 60, 60)', bg: 'rgb(18, 18, 18)' });
    const r = darkOnlyFailures({ checked: 27, failures: [f({}), dark] }, { checked: 27, failures: [f({})] });
    assert.deepStrictEqual(r.failures, [dark]);
  });
  void it('without a light scan every dark failure is kept', () => {
    assert.strictEqual(darkOnlyFailures({ checked: 1, failures: [f({})] }, null).failures.length, 1);
  });
});

void describe('orphan pages on a sampled crawl', () => {
  const o = 'https://x.com';
  const pages = {
    [`${o}/`]: { status: 200 },
    [`${o}/a/`]: { status: 200 },
    [`${o}/b/`]: { status: 200 },
  } as unknown as Record<string, PageInfo>;
  const incoming = { [`${o}/a/`]: [`${o}/`] };
  const orphanish = (r: ReturnType<typeof LinkDepthAnalyzer.analyze>) =>
    [...r.issues, ...r.warnings].filter((i) => /^Orphan page|^Page unreachable/.test(i.message ?? ''));

  void it('a full crawl still reports a page nothing links to', () => {
    const r = LinkDepthAnalyzer.analyze(structuredClone(pages), incoming, o);
    assert.ok(orphanish(r).some((i) => (i.detail ?? '').includes('/b/')));
  });
  void it('a sampled crawl makes no orphan or unreachable claim', () => {
    const r = LinkDepthAnalyzer.analyze(structuredClone(pages), incoming, o, { sampledCrawl: true });
    assert.deepStrictEqual(orphanish(r), []);
  });
});

void describe('Permissions-Policy', () => {
  const run = (headers: Record<string, string>) =>
    PermissionsPolicyAnalyzer.analyze({ responseHeaders: headers } as unknown as PageInfo, 'https://x.com/');
  void it('a misspelled "permission-policy" header is named as the cause', () => {
    const r = run({ 'permission-policy': 'geolocation=(), camera=()' });
    assert.strictEqual(r.issues[0]?.message, 'Missing Permissions-Policy header');
    assert.match(r.issues[0]?.detail ?? '', /"permission-policy".*Rename it to "Permissions-Policy"/);
  });
  void it('no header: the usual finding; a correct header: none', () => {
    assert.match(run({}).issues[0]?.detail ?? '', /^No Permissions-Policy header found/);
    assert.strictEqual(run({ 'permissions-policy': 'camera=()' }).issues.length, 0);
  });
});

void describe('response headers reach the header checks', () => {
  // The document headers www.mammoet.com sent on 2026-12-02.
  const MAMMOET_HEADERS: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'permission-policy': 'geolocation=(), camera=(), microphone=(), payment=()',
    'x-frame-options': 'deny',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'cross-origin-embedder-policy': 'unsafe-none',
    'cross-origin-opener-policy': 'unsafe-none',
    'cross-origin-resource-policy': 'same-origin',
    server: 'cloudflare',
  };

  void it('the crawler keeps every response header, not only the freshness ones', () => {
    const src = readFileSync(join(__dirname, '..', 'lib', 'crawler', 'crawler-engine.ts'), 'utf8');
    assert.match(src, /Object\.assign\(responseHeaders, response\.headers\(\)\)/);
  });

  void it('security: only the header the site lacks (CSP) is counted missing', async () => {
    const chromePage = { context: () => ({ cookies: () => Promise.resolve([]) }) };
    const r = await SecurityAnalyzer.analyzeSecurity(
      chromePage as never,
      parse('<html><head></head><body></body></html>') as never,
      'https://www.mammoet.com/',
      MAMMOET_HEADERS,
    );
    assert.deepStrictEqual(r.missingHeaders, ['Content-Security-Policy']);
    assert.strictEqual(r.securityScore, 90);
  });

  void it('COOP/COEP sent as unsafe-none are not reported missing; absent ones are', () => {
    const present = CrossOriginPolicyAnalyzer.analyze({ responseHeaders: MAMMOET_HEADERS } as unknown as PageInfo, '');
    assert.ok(!present.warnings.some((w) => w.message === 'Missing cross-origin isolation headers'));
    const absent = CrossOriginPolicyAnalyzer.analyze({ responseHeaders: {} } as unknown as PageInfo, '');
    assert.ok(absent.warnings.some((w) => w.message === 'Missing cross-origin isolation headers'));
  });

  void it('server disclosure: a CDN naming itself is not reported; an origin server or version is', () => {
    const run = (headers: Record<string, string>) => {
      const r = InformationDisclosureAnalyzer.analyze(
        { responseHeaders: headers } as unknown as PageInfo,
        parse('<html><body></body></html>') as never,
        'https://x.com/',
      );
      return [...r.issues, ...r.warnings].map((i) => i.message);
    };
    assert.deepStrictEqual(run({ server: 'cloudflare' }), []);
    assert.deepStrictEqual(run({ server: 'Microsoft-IIS' }), ['Server technology disclosed in response headers']);
    assert.deepStrictEqual(run({ server: 'nginx/1.18.0' }), ['Server version disclosed in response headers']);
    assert.deepStrictEqual(run({ server: 'cloudflare', 'x-powered-by': 'PHP' }), [
      'Server technology disclosed in response headers',
    ]);
  });

  void it('Permissions-Policy: the mammoet misspelling is named', () => {
    const r = PermissionsPolicyAnalyzer.analyze({ responseHeaders: MAMMOET_HEADERS } as unknown as PageInfo, '');
    assert.match(r.issues[0]?.detail ?? '', /"permission-policy"/);
  });
});

void describe('X-Robots-Tag per bot: indexability', () => {
  const analyze = (header: string) =>
    IndexabilityAnalyzer.analyzeIndexability(
      null as never,
      parse('<html><head><meta name="robots" content="index, follow"></head><body></body></html>') as never,
      'https://x.com/',
      200,
      { 'x-robots-tag': header },
    );

  for (const header of ['GPTBot: noindex', 'googlebot-news: noindex']) {
    void it(`"${header}" leaves the page indexable for Google`, async () => {
      const r = await analyze(header);
      assert.strictEqual(r.isIndexable, true);
      assert.strictEqual(r.hasNoindexTag, false);
      assert.ok(!r.blockingFactors.includes('X-Robots-Tag: noindex'));
    });
  }
  for (const header of ['noindex', 'googlebot: noindex', 'unavailable_after: 25 Jun 2030 15:00:00 PST, noindex']) {
    void it(`"${header}" makes the page non-indexable`, async () => {
      const r = await analyze(header);
      assert.strictEqual(r.isIndexable, false);
      assert.ok(r.blockingFactors.includes('X-Robots-Tag: noindex'));
    });
  }
});

void describe('X-Robots-Tag per bot: robots conflict', () => {
  const conflicts = (header: string) => {
    const issues: Array<{ message?: string; severity?: string }> = [];
    TechnicalSEOAnalyzer.checkRobotsTagConflicts(
      { meta: [{ robots: 'index, follow' }], response: { headers: { 'x-robots-tag': header } } } as unknown as PageInfo,
      issues as never,
    );
    return issues.filter((i) => i.message === 'Conflicting robots directives');
  };
  void it('a header noindex for another bot is no conflict', () => {
    assert.deepStrictEqual(conflicts('GPTBot: noindex'), []);
  });
  void it('an unnamed header noindex against meta index is a HIGH conflict', () => {
    assert.strictEqual(conflicts('noindex')[0]?.severity, SEVERITY.HIGH);
  });
});

void describe('X-Robots-Tag per bot: other readers', () => {
  const url = 'https://x.com/';
  const headerFlags = (header: string) =>
    ResponseHeaderAnalyzer.analyze({ response: { headers: { 'x-robots-tag': header } } } as unknown as PageInfo, url)
      .info;
  const graphPage = (header: string) => ({ indexability: { xRobotsTag: header.toLowerCase() } }) as unknown as PageInfo;
  const leadRun = (header: string) =>
    ({
      metadata: { leadScan: { home: url, selected: [] } },
      pages: { [url]: { url, status: 200, indexability: { xRobotsTag: header.toLowerCase() } } },
    }) as unknown as RunData;

  void it('a header naming another bot sets no noindex or nofollow', () => {
    const info = headerFlags('GPTBot: noindex, nofollow');
    assert.ok(!info.noindexViaHeader);
    assert.ok(!info.nofollowViaHeader);
    assert.strictEqual(isNoindex(graphPage('GPTBot: noindex, nofollow')), false);
    assert.deepStrictEqual(noindexCandidates(leadRun('GPTBot: noindex, nofollow')), []);
  });
  void it('an unnamed header noindex is still read as noindex', () => {
    assert.strictEqual(headerFlags('noindex').noindexViaHeader, true);
    assert.strictEqual(isNoindex(graphPage('noindex')), true);
    assert.strictEqual(noindexCandidates(leadRun('noindex')).length, 1);
  });
});

void describe('X-Robots-Tag per bot: live verify', () => {
  const titles = ['Page is noindexed', 'X-Robots-Tag header contains noindex'];
  const signals = (header: string) =>
    ({
      finalUrl: 'https://x.com/',
      status: 200,
      hasNoindexMeta: false,
      headers: { 'x-robots-tag': header },
    }) as unknown as LiveSignals;

  void it('a header noindex for another bot does not confirm', () => {
    for (const t of titles)
      assert.notStrictEqual(checkFindingSignals(t, signals('GPTBot: noindex')).status, 'confirmed', t);
  });
  void it('an unnamed or googlebot header noindex confirms', () => {
    for (const header of ['noindex', 'googlebot: noindex']) {
      for (const t of titles) assert.strictEqual(checkFindingSignals(t, signals(header)).status, 'confirmed', t);
    }
  });
  void it('an unnamed noindex sent after a header naming another bot confirms', () => {
    const headers = responseHeaderMap([
      { name: 'X-Robots-Tag', value: 'GPTBot: noindex' },
      { name: 'x-robots-tag', value: 'noindex' },
    ]);
    for (const t of titles)
      assert.strictEqual(checkFindingSignals(t, { ...signals(''), headers } as LiveSignals).status, 'confirmed', t);
  });
});

const o = 'https://x.com';
const notMasked = () => false;
const orphanFindings = (sampledCrawl: boolean) => {
  const found: string[] = [];
  const pages = { [`${o}/b/`]: { foundIn: 'sitemap', hasIncomingLinks: false } } as unknown as Record<string, PageInfo>;
  AuditOrchestrator.reportOrphanedPages(pages, (message) => void found.push(message), { sampledCrawl });
  return found;
};
const fullCrawl = { lead: false, sitemapUrlsHeld: 0, urlsLeftUnloaded: 0, frontierLost: false };

void describe('partial crawl stopped at its page budget', () => {
  const processed = Array.from({ length: 100 }, (_, i) => `${o}/p${i}`);
  const masked = `${o}/masked`;

  void it('the budget stop counts only the queued URLs not loaded and not masked', () => {
    const pageData = { processedPages: new Set(processed), urlsLeftUnloaded: undefined as number | undefined };
    const rest = [...processed, `${o}/n1`, `${o}/n2`, `${o}/n3`, masked];
    assert.strictEqual(
      stopAtPageBudget(pageData, rest, 100, (u) => u === masked),
      true,
    );
    assert.strictEqual(pageData.urlsLeftUnloaded, 3);
  });
  void it('a budget reached with only loaded URLs queued leaves nothing', () => {
    const pageData = { processedPages: new Set(processed), urlsLeftUnloaded: undefined as number | undefined };
    assert.strictEqual(stopAtPageBudget(pageData, processed, 100, notMasked), true);
    assert.strictEqual(pageData.urlsLeftUnloaded, 0);
  });
  void it('under the budget the crawl goes on', () => {
    const pageData = { processedPages: new Set(processed.slice(1)), urlsLeftUnloaded: undefined as number | undefined };
    assert.strictEqual(stopAtPageBudget(pageData, [`${o}/n1`], 100, notMasked), false);
    assert.strictEqual(pageData.urlsLeftUnloaded, undefined);
  });
  void it('--limit cuts the found URLs; those loaded meanwhile are not counted', () => {
    const collected = new Set(Array.from({ length: 25 }, (_, i) => `${o}/f${i}`));
    const { toCrawl, cutByLimit } = discoveryPassUrls(collected, { limit: 10, processed: [] });
    assert.strictEqual(toCrawl.length, 10);
    assert.strictEqual(cutByLimit.length, 15);
    const pageData = { processedPages: new Set(cutByLimit.slice(0, 2)) };
    assert.strictEqual(recordUrlsLeft(pageData, cutByLimit, notMasked), 13);
  });
  void it('partial when a lead scan, held sitemap URLs, URLs left or a lost frontier; full otherwise', () => {
    assert.strictEqual(isPartialCrawl({ ...fullCrawl, lead: true }), true);
    assert.strictEqual(isPartialCrawl({ ...fullCrawl, sitemapUrlsHeld: 4 }), true);
    assert.strictEqual(isPartialCrawl({ ...fullCrawl, urlsLeftUnloaded: 3 }), true);
    assert.strictEqual(isPartialCrawl({ ...fullCrawl, frontierLost: true }), true);
    assert.strictEqual(isPartialCrawl(fullCrawl), false);
  });
  void it('no orphan claims when URLs were left; still made on a full crawl that used its budget', () => {
    assert.deepStrictEqual(orphanFindings(isPartialCrawl({ ...fullCrawl, urlsLeftUnloaded: 3 })), []);
    assert.deepStrictEqual(orphanFindings(isPartialCrawl(fullCrawl)), [
      'Some pages have no incoming links from other pages',
    ]);

    const pages = { [`${o}/`]: { status: 200 }, [`${o}/b/`]: { status: 200 } } as unknown as Record<string, PageInfo>;
    const orphans = (urlsLeftUnloaded: number) => {
      const r = LinkDepthAnalyzer.analyze(structuredClone(pages), {}, o, {
        sampledCrawl: isPartialCrawl({ ...fullCrawl, urlsLeftUnloaded }),
      });
      return [...r.issues, ...r.warnings].filter((i) => /^Orphan page|^Page unreachable/.test(i.message ?? ''));
    };
    assert.deepStrictEqual(orphans(3), []);
    assert.ok(orphans(0).some((i) => (i.detail ?? '').includes('/b/')));
  });
});

void describe('partial crawl after a resume', () => {
  void it('the checkpoint keeps the crawl state', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'resume-state-')), 'run');
    const results = {
      robots: {},
      sitemaps: {},
      timing: {},
      pageData: {
        pages: {},
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
        urlsLeftUnloaded: 3,
        crawlFinished: true,
        frontierLost: true,
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    } as unknown as ProgressResults;
    new ProgressManager(fm).saveProgress(results);
    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    assert.strictEqual(restored.pageData.urlsLeftUnloaded, 3);
    assert.strictEqual(restored.pageData.crawlFinished, true);
    assert.strictEqual(restored.pageData.frontierLost, true);
  });
  void it('a crawl that ran to the end leaves a checkpoint that resumes as a full crawl', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'crawl-finished-')), 'run');
    const pm = new ProgressManager(fm);
    const results = {
      robots: {},
      sitemaps: { urls: { [`${o}/`]: { loc: `${o}/` } }, total: 1 },
      timing: {},
      pageData: {
        pages: {} as Record<string, PageInfo>,
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    const saveData = async () => pm.saveProgress(results as unknown as ProgressResults);
    await AuditOrchestrator.analyzePages({
      results,
      crawlerEngine: {
        // Like CrawlerEngine.crawlPages, which saves a checkpoint at the end of each pass.
        crawlPages: async () => {
          results.pageData.pages[`${o}/`] = { url: `${o}/`, status: 200 } as PageInfo;
          results.pageData.processedPages.add(`${o}/`);
          await saveData();
          return { alternatesErrors: [], isMultiLang: false, failedPages: [] };
        },
        finalizeIncomingLinks: () => {},
      },
      incomingLinksTracking: new Map(),
      saveError: () => {},
      saveData,
      resultsDir: fm.runDir,
      origin: o,
    });
    const { results: restored } = await new ProgressManager(fm).loadProgress('x.com', fm.runDir);
    const frontierLost = resumeLosesFrontier({
      restoredPages: restored.pageData.processedPages.size,
      crawlFinished: restored.pageData.crawlFinished === true,
    });
    assert.strictEqual(restored.pageData.processedPages.size, 1);
    assert.strictEqual(frontierLost, false);
  });
  void it('a checkpoint saved mid-crawl lost the link frontier', () => {
    assert.strictEqual(resumeLosesFrontier({ restoredPages: 120, crawlFinished: false }), true);
    assert.strictEqual(resumeLosesFrontier({ restoredPages: 120, crawlFinished: true }), false);
    assert.strictEqual(resumeLosesFrontier({ restoredPages: 0, crawlFinished: false }), false);
  });
  void it('a resume of an unfinished crawl with nothing held or counted is partial', () => {
    const frontierLost = resumeLosesFrontier({ restoredPages: 100, crawlFinished: false });
    const sampled = isPartialCrawl({ ...fullCrawl, frontierLost });
    assert.strictEqual(sampled, true);
    assert.deepStrictEqual(orphanFindings(sampled), []);
  });
  void it('a resume of a finished crawl is partial only if it left URLs', () => {
    const frontierLost = resumeLosesFrontier({ restoredPages: 100, crawlFinished: true });
    assert.strictEqual(isPartialCrawl({ ...fullCrawl, urlsLeftUnloaded: 3, frontierLost }), true);
    const sampled = isPartialCrawl({ ...fullCrawl, frontierLost });
    assert.strictEqual(sampled, false);
    assert.deepStrictEqual(orphanFindings(sampled), ['Some pages have no incoming links from other pages']);
  });
});
