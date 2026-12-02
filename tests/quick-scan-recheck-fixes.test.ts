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
import { readFileSync } from 'node:fs';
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
