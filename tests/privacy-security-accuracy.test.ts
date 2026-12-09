import { describe, it } from 'node:test';
import assert from 'node:assert';
import { CSPQualityAnalyzer } from '../lib/analyzers/security/csp-quality-analyzer';
import { JsSecretsScanner, findSecrets } from '../lib/analyzers/site-checks/js-secrets-scanner';
import { BotParityProbe, type RawFetcher } from '../lib/analyzers/site-checks/bot-parity-probe';
import { ConsentModeAnalyzer, type ConsentState } from '../lib/analyzers/analytics/consent-mode-analyzer';
import { CorsProbe } from '../lib/analyzers/site-checks/cors-probe';
import type { HttpProbeFetcher } from '../lib/analyzers/site-checks/http-probe';
import { SEVERITY } from '../lib/constants';
import { CookieConsentAnalyzer } from '../lib/analyzers/security/cookie-consent-analyzer';
import { SecurityAnalyzer, isSensitiveCookieName } from '../lib/analyzers/security/security-analyzer';
import { SRIAnalyzer, needsSri } from '../lib/analyzers/security/sri-analyzer';
import {
  duplicatePageViews,
  findEmail,
  findPii,
  isPiiParam,
  tagRuntimeIssues,
  type Ga4Event,
  type TagPageInput,
} from '../lib/analyzers/analytics/tag-runtime-analyzer';
import {
  ConsentRejectTest,
  REJECT_BUTTON_SELECTOR,
  REJECT_TEXT_SELECTOR,
  cookiesSetAfter,
  findRejectButton,
  trackerVendor,
  type ConsentBrowser,
  type ConsentCookie,
  type ConsentFrame,
  type ConsentLocator,
  type ConsentPage,
  type ConsentRequest,
} from '../lib/analyzers/site-checks/consent-reject-test';
import {
  AnalyticsTrackingAnalyzer,
  extractTagIds,
  isPlaceholderTagId,
} from '../lib/analyzers/analytics/analytics-tracking-analyzer';
import { GtmContainerAnalyzer, normalizeGtmIds } from '../lib/analyzers/analytics/gtm-container-analyzer';
import { AnalyticsValidator } from '../lib/analyzers/site-wide/analytics-validator';
import { parse } from 'node-html-parser';
import type { ChromePage, Issue, PageInfo, ParsedPage } from '../lib/types';

const csp = (policy: string) =>
  CSPQualityAnalyzer.analyze({ responseHeaders: { 'content-security-policy': policy } } as unknown as PageInfo, '');

void describe('CSP quality: what the browser actually enforces', () => {
  void it("does not flag 'unsafe-inline' next to a nonce, a hash or 'strict-dynamic'", () => {
    for (const policy of [
      "default-src 'self'; script-src 'self' 'nonce-r4nd0m' 'unsafe-inline'",
      "default-src 'self'; script-src 'self' 'sha256-abc=' 'unsafe-inline'",
      "default-src 'self'; script-src 'strict-dynamic' 'nonce-r4nd0m' 'unsafe-inline' https: *",
    ]) {
      const r = csp(policy);
      assert.deepStrictEqual(r.info.dangerousDirectives, [], policy);
      assert.strictEqual(r.issues.length, 0, policy);
    }
  });

  void it("still flags 'unsafe-eval' when a nonce is present", () => {
    const r = csp("default-src 'self'; script-src 'nonce-r4nd0m' 'unsafe-inline' 'unsafe-eval'");
    assert.deepStrictEqual(
      r.info.dangerousDirectives.map((d) => d.value),
      ["'unsafe-eval'"],
    );
  });

  void it('reports one weak script-src once, not again for script-src-elem / -attr', () => {
    const r = csp("default-src 'self'; script-src 'self' 'unsafe-inline'");
    assert.deepStrictEqual(
      r.info.dangerousDirectives.map((d) => `${d.directive} ${d.value}`),
      ["script-src 'unsafe-inline'"],
    );
  });

  void it('lets script-src-elem fall back to script-src before default-src', () => {
    // default-src is weak but script-src (the fallback of script-src-elem) is strict.
    const r = csp("default-src 'self' 'unsafe-inline'; script-src 'self'; script-src-attr 'none'");
    assert.deepStrictEqual(r.info.dangerousDirectives, []);
  });
});

void describe('Twilio API key SID in public JavaScript', () => {
  // Built at run time so no secret-looking literal sits in the repo.
  const SID = 'SK' + '0123456789abcdef'.repeat(2);
  const SECRET = 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF';

  void it('is MEDIUM with an identifier-only explanation when no secret is next to it', () => {
    const [m] = findSecrets(`const twilio = { keySid: "${SID}" };`);
    assert.strictEqual(m.patternId, 'twilio-api-key');
    assert.strictEqual(m.severity, SEVERITY.MEDIUM);
    assert.match(m.why, /only names the key/);
    assert.doesNotMatch(m.why, /let anyone send SMS/);
  });

  void it('is HIGH when its secret sits next to it', () => {
    const m = findSecrets(`{ keySid: "${SID}", keySecret: "${SECRET}" }`).find((f) => f.patternId === 'twilio-api-key');
    assert.strictEqual(m?.severity, SEVERITY.HIGH);
    assert.match(m.why, /Together they let anyone use your Twilio account/);
  });

  void it('the scan report uses the explanation of the most severe match', async () => {
    const body = `a="${SID}";`;
    const r = await JsSecretsScanner.scan(['https://ex.com/app.js'], async () => ({
      status: 200,
      url: 'https://ex.com/app.js',
      headers: {},
      body,
    }));
    assert.strictEqual(r.issues[0].severity, SEVERITY.MEDIUM);
    assert.match(r.issues[0].detail ?? '', /only names the key/);
  });
});

void describe('bot parity compares Googlebot smartphone with a phone browser', () => {
  const page = (title: string) => `<html><head><title>${title}</title></head></html>`;
  // Dynamic serving: phones get the mobile page, desktops the desktop page.
  const fetcher: RawFetcher = async (_url, headers) => ({
    status: 200,
    body: page(/Mobile/.test(headers['User-Agent']) ? 'Mobile home' : 'Desktop home'),
  });

  void it('does not report mobile dynamic serving as a difference', async () => {
    const r = await BotParityProbe.probe('https://ex.com', { fetcher });
    assert.deepStrictEqual(r.issues, []);
  });

  void it('still reports tags that differ for Googlebot, without calling it cloaking', async () => {
    const r = await BotParityProbe.probe('https://ex.com', {
      fetcher: async (_url, headers) => ({
        status: 200,
        body: page(/Googlebot/.test(headers['User-Agent']) ? 'Bot' : 'Human'),
      }),
    });
    assert.strictEqual(r.issues[0]?.message, 'Googlebot is served different SEO tags than browsers');
    assert.doesNotMatch(r.issues[0].detail ?? '', /cloaking/i);
  });
});

void describe('Consent Mode is checked only for Google tags the page loads itself', () => {
  const page = (state: ConsentState) =>
    ({ evaluate: async () => state }) as unknown as { evaluate<R>(fn: () => R): Promise<R> };

  void it('ignores doubleclick.net requests from a YouTube embed', async () => {
    const r = await ConsentModeAnalyzer.analyze(page({ hasGoogleTagGlobal: false, consentTypes: [] }), [
      'https://googleads.g.doubleclick.net/pagead/id',
      'https://static.doubleclick.net/instream/ad_status.js',
    ]);
    assert.deepStrictEqual(r.issues, []);
  });

  void it('reports a gtag.js script in the main frame without a consent default', async () => {
    const r = await ConsentModeAnalyzer.analyze(
      page({ hasGoogleTagGlobal: false, hasGoogleTagScript: true, consentTypes: [] }),
      [],
    );
    assert.strictEqual(r.issues[0]?.message, 'Google tags run without Consent Mode');
  });
});

void describe('credentialed CORS reflection depends on cookies', () => {
  const reflecting =
    (extra: Record<string, string> = {}): HttpProbeFetcher =>
    async (url, opts) => ({
      status: 200,
      url,
      body: '',
      headers: {
        'access-control-allow-origin': opts?.headers?.Origin ?? '',
        'access-control-allow-credentials': 'true',
        ...extra,
      },
    });
  const finding = (r: { issues: { message?: string; severity: string }[] }) =>
    r.issues.find((i) => i.message === 'CORS reflects arbitrary origins with credentials');

  void it('is MEDIUM when the host sets no cookies', async () => {
    const r = await CorsProbe.probe('https://ex.com', [], reflecting());
    assert.strictEqual(finding(r)?.severity, SEVERITY.MEDIUM);
  });

  void it('is HIGH when the endpoint sets a cookie or the crawl saw one for its host', async () => {
    const own = await CorsProbe.probe('https://ex.com', [], reflecting({ 'set-cookie': 'sid=1; Secure' }));
    assert.strictEqual(finding(own)?.severity, SEVERITY.HIGH);
    const crawled = await CorsProbe.probe('https://ex.com', [], reflecting(), ['.ex.com']);
    assert.strictEqual(finding(crawled)?.severity, SEVERITY.HIGH);
    const elsewhere = await CorsProbe.probe('https://ex.com', [], reflecting(), ['.doubleclick.net']);
    assert.strictEqual(finding(elsewhere)?.severity, SEVERITY.MEDIUM);
  });
});

interface FakeCookie {
  name: string;
  domain: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
}

/** A Playwright page stand-in whose cookie jar honours the URL filter like the real one. */
function cookiePage(pageUrl: string, jar: FakeCookie[], asked: string[][] = [], frameUrls: string[] = []): ChromePage {
  const reaches = (c: FakeCookie, u: string) => {
    const host = new URL(u).hostname;
    const d = c.domain.replace(/^\./, '');
    return host === d || host.endsWith(`.${d}`);
  };
  return {
    url: () => pageUrl,
    frames: () => [pageUrl, ...frameUrls].map((u) => ({ url: () => u })),
    evaluate: async () => false,
    context: () => ({
      cookies: async (urls?: string[]) => {
        asked.push(urls ?? []);
        const full = jar.map((c) => ({ secure: true, httpOnly: false, sameSite: 'Lax', expires: -1, ...c }));
        return urls?.length ? full.filter((c) => urls.some((u) => reaches(c, u))) : full;
      },
    }),
  } as unknown as ChromePage;
}

const emptyPage = parse(
  '<html><head></head><body><footer><a href="/privacy">Privacy policy</a></footer></body></html>',
);

void describe('cookie findings count only cookies that matter for the page', () => {
  void it('does not count CDN and load-balancer cookies as third-party cookies needing consent', async () => {
    const page = cookiePage(
      'https://www.ex.com/',
      [
        { name: '__cf_bm', domain: '.vimeo.com' },
        { name: 'cf_clearance', domain: '.cdn-provider.net' },
        { name: 'AWSALBCORS', domain: 'api.partner.io' },
        { name: 'visitor', domain: '.ex.com' }, // same site: first party
      ],
      [],
      ['https://player.vimeo.com/v', 'https://x.cdn-provider.net/', 'https://api.partner.io/w'],
    );
    const r = await CookieConsentAnalyzer.analyze(page, emptyPage as unknown as ParsedPage, [], 'https://www.ex.com/');
    assert.strictEqual(r.consentData.thirdPartyCookies, 0);
    assert.ok(!r.warnings.some((w) => w.message === 'Third-party cookies without consent'));
  });

  void it('still reports a third-party tracking cookie, by name', async () => {
    const page = cookiePage(
      'https://www.ex.com/',
      [
        { name: '__cf_bm', domain: '.vimeo.com' },
        { name: 'IDE', domain: '.doubleclick.net' },
      ],
      [],
      ['https://player.vimeo.com/video/1', 'https://googleads.g.doubleclick.net/pagead/x'],
    );
    const r = await CookieConsentAnalyzer.analyze(page, emptyPage as unknown as ParsedPage, [], 'https://www.ex.com/');
    const w = r.warnings.find((x) => x.message === 'Third-party cookies without consent');
    assert.ok(w?.detail?.includes('IDE (.doubleclick.net)'));
    assert.ok(!w?.detail?.includes('__cf_bm'));
  });

  void it("security check reads only the page's own cookies and lets CSRF tokens be readable by scripts", async () => {
    const asked: string[][] = [];
    const page = cookiePage(
      'https://www.ex.com/a',
      [
        { name: 'XSRF-TOKEN', domain: 'www.ex.com', httpOnly: false },
        { name: 'session_id', domain: '.other-site.com', secure: false }, // another host in the shared jar
        { name: 'auth_token', domain: '.ex.com', httpOnly: false },
      ],
      asked,
    );
    const r = await SecurityAnalyzer.analyzeSecurity(page, emptyPage as unknown as ParsedPage, 'https://www.ex.com/a');
    assert.deepStrictEqual(asked, [['https://www.ex.com/a']]);
    assert.deepStrictEqual(
      (r.insecureCookieDetails as { name: string }[]).map((d) => d.name),
      ['auth_token'],
    );
    assert.strictEqual(isSensitiveCookieName('XSRF-TOKEN'), false);
    assert.strictEqual(isSensitiveCookieName('csrftoken'), false);
    assert.strictEqual(isSensitiveCookieName('sessionid'), true);
  });
});

void describe('SRI is asked only where an integrity hash can work', () => {
  const served = `<html><head>
    <script src="https://www.googletagmanager.com/gtm.js?id=GTM-ABC1234"></script>
    <script src="https://www.googletagmanager.com/gtag/js?id=G-ABCDEF1234"></script>
    <script src="https://js.stripe.com/v3/"></script>
    <script src="https://cdn.example.com/app.3f9a.js"></script>
    <script src="/local.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/lodash@4.17.21/lodash.min.js"></script>
  </head><body></body></html>`;
  // GTM injected a third-party script at run time: it is in the rendered DOM only.
  const rendered = parse(
    served.replace('</body>', '<script src="https://cdn.vendor-widget.io/w.js"></script></body>'),
  ) as unknown as ParsedPage;

  void it('counts only versioned third-party files from the served HTML', () => {
    const r = SRIAnalyzer.analyze(rendered, 'https://www.example.com/', served);
    assert.strictEqual(r.info.externalScripts, 1);
    assert.deepStrictEqual(
      r.info.missingIntegrity.map((m) => m.src),
      ['cdn.jsdelivr.net/lodash.min.js'],
    );
  });

  void it('treats the same registrable domain as first party and skips vendor loaders', () => {
    assert.strictEqual(needsSri('https://cdn.example.com/app.js', 'https://www.example.com/'), false);
    assert.strictEqual(needsSri('https://js.stripe.com/v3/', 'https://www.example.com/'), false);
    assert.strictEqual(needsSri('https://www.googletagmanager.com/gtag/js?id=G-1', 'https://www.example.com/'), false);
    assert.strictEqual(needsSri('https://cdnjs.cloudflare.com/ajax/libs/x/1.0/x.js', 'https://www.example.com/'), true);
  });
});

const ga4 = (params: Record<string, string>): Ga4Event => ({
  tid: 'G-AAAA111111',
  en: 'page_view',
  host: 'region1.google-analytics.com',
  params: { tid: 'G-AAAA111111', en: 'page_view', ...params },
  dl: params.dl,
});
const ga4Hit = (q: string) => `https://region1.google-analytics.com/g/collect?v=2&tid=G-AAAA111111&${q}`;
const tagInput = (requests: TagPageInput['requests']): TagPageInput => ({
  url: 'https://www.ex.com/',
  requests,
  htmlGa4Ids: ['G-AAAA111111'],
  htmlGtmIds: [],
  anchors: [],
  hasProductSchema: false,
  consentToolDetected: false,
});

void describe('personal data in GA4 hits', () => {
  void it('does not read image names like hero@2x.png as email addresses', () => {
    assert.strictEqual(findPii(ga4({ dl: 'https://ex.com/', ep_img: 'https://ex.com/img/hero@2x.png' })), null);
    assert.strictEqual(findEmail('logo@3x.webp and bundle@1.2.3.js'), null);
    assert.strictEqual(findEmail('write to jane.doe@mail.com'), 'jane.doe@mail.com');
  });

  void it('counts session / auth / tel parameters only with values that look like a token or phone number', () => {
    for (const dl of [
      'https://ex.com/offers?session=spring',
      'https://ex.com/login?auth=google',
      'https://ex.com/contact?tel=yes',
      'https://ex.com/reset?password=reset',
    ])
      assert.strictEqual(findPii(ga4({ dl })), null, dl);
    assert.strictEqual(findPii(ga4({ dl: 'https://ex.com/?session=a8f3k29xLq0Zp4Rt7c' }))?.sample, 'session=…');
    assert.strictEqual(findPii(ga4({ dl: 'https://ex.com/?tel=%2B49%20170%201234567' }))?.sample, 'tel=…');
    assert.strictEqual(isPiiParam('email', 'jane@mail.com'), true);
  });

  void it('reports an email address in the page title as MEDIUM, with plain wording', () => {
    const { issues } = tagRuntimeIssues(
      tagInput({ [ga4Hit('en=page_view&dl=https%3A%2F%2Fwww.ex.com%2Fcontact&dt=Contact%20info%40ex.com')]: {} }),
    );
    const pii = issues.find((i) => i.message === 'Personal data sent to Google Analytics');
    assert.strictEqual(pii?.severity, SEVERITY.MEDIUM);
    assert.match(pii.detail ?? '', /email address in the page title/);
  });

  void it('keeps HIGH for an email address in the page URL', () => {
    const { issues } = tagRuntimeIssues(
      tagInput({ [ga4Hit('en=page_view&dl=https%3A%2F%2Fwww.ex.com%2Fthanks%3Femail%3Djane%40mail.com')]: {} }),
    );
    assert.strictEqual(
      issues.find((i) => i.message === 'Personal data sent to Google Analytics')?.severity,
      SEVERITY.HIGH,
    );
  });
});

void describe('duplicate GA4 page_view is counted per page location', () => {
  void it('does not count a client-side redirect from / to /en/ as a duplicate', () => {
    const events = [ga4({ dl: 'https://www.ex.com/' }), ga4({ dl: 'https://www.ex.com/en/' })];
    assert.deepStrictEqual(duplicatePageViews(events), []);
    const { issues } = tagRuntimeIssues(
      tagInput({
        [ga4Hit('en=page_view&dl=https%3A%2F%2Fwww.ex.com%2F')]: {},
        [ga4Hit('en=page_view&dl=https%3A%2F%2Fwww.ex.com%2Fen%2F')]: {},
      }),
    );
    assert.ok(!issues.some((i) => i.message === 'Duplicate GA4 page_view on page load'));
  });

  void it('still counts two page_views for the same location', () => {
    const d = duplicatePageViews([ga4({ dl: 'https://www.ex.com/en/' }), ga4({ dl: 'https://www.ex.com/en/#top' })]);
    assert.deepStrictEqual(d, [{ tid: 'G-AAAA111111', dl: 'https://www.ex.com/en/', count: 2 }]);
  });
});

void describe('trackers after consent is rejected', () => {
  /** A browser whose jar holds `before` until the reject click, then `after`. */
  function rejectBrowser(opts: {
    before: ConsentCookie[];
    after: ConsentCookie[];
    requests?: { url: string; type?: string }[];
    visibleSelector?: string;
    frameUrl?: string;
  }): ConsentBrowser {
    let clicked = false;
    let listener: ((r: ConsentRequest) => void) | null = null;
    const loc = (sel: string): ConsentLocator => ({
      first: () => loc(sel),
      isVisible: async () => sel === (opts.visibleSelector ?? '#onetrust-reject-all-handler'),
      click: async () => {
        clicked = true;
        for (const r of opts.requests ?? []) listener?.({ url: () => r.url, resourceType: () => r.type ?? 'image' });
      },
    });
    const main: ConsentFrame = { locator: loc, url: () => 'https://ex.com/' };
    const frames: ConsentFrame[] = [main];
    if (opts.frameUrl) frames.push({ locator: loc, url: () => opts.frameUrl! });
    const page: ConsentPage = {
      locator: loc,
      goto: async () => undefined,
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      on: (_e, l) => {
        listener = l;
      },
      frames: () => frames,
      mainFrame: () => main,
    };
    return {
      newContext: async () => ({
        newPage: async () => page,
        cookies: async () => (clicked ? opts.after : opts.before),
        close: async () => undefined,
      }),
    };
  }

  void it('does not blame cookies that were set before the reject click', async () => {
    const ga = { name: '_ga', domain: '.ex.com', value: 'GA1.1.111.222' };
    const r = await ConsentRejectTest.probe(rejectBrowser({ before: [ga], after: [ga] }), 'https://ex.com/', {
      cmpWaitMs: 0,
    });
    assert.deepStrictEqual(r.issues, []);
    assert.strictEqual(r.checks[0].status, 'pass');
  });

  void it('reports a tracking cookie set or rewritten after the click', async () => {
    const r = await ConsentRejectTest.probe(
      rejectBrowser({
        before: [{ name: '_ga', domain: '.ex.com', value: 'GA1.1.111.222' }],
        after: [
          { name: '_ga', domain: '.ex.com', value: 'GA1.1.111.222' },
          { name: '_fbp', domain: '.ex.com', value: 'fb.1.2.3' },
        ],
      }),
      'https://ex.com/',
      { cmpWaitMs: 0 },
    );
    assert.match(r.issues[0]?.detail ?? '', /_fbp/);
    assert.doesNotMatch(r.issues[0]?.detail ?? '', /_ga\b/);
    assert.deepStrictEqual(
      cookiesSetAfter([{ name: 'a', domain: 'x', value: '1' }], [{ name: 'a', domain: 'x', value: '2' }]).map(
        (c) => c.name,
      ),
      ['a'],
    );
  });

  void it('counts tracker hits, not tag script downloads', async () => {
    assert.strictEqual(trackerVendor('https://connect.facebook.net/en_US/fbevents.js'), null);
    assert.strictEqual(trackerVendor('https://connect.facebook.net/signals/config/123?v=2.9'), null);
    assert.strictEqual(trackerVendor('https://snap.licdn.com/li.lms-analytics/insight.min.js'), null);
    assert.strictEqual(trackerVendor('https://www.clarity.ms/tag/abc123'), null);
    assert.strictEqual(trackerVendor('https://www.google-analytics.com/analytics.js'), null);
    assert.strictEqual(trackerVendor('https://www.facebook.com/tr/?id=1&ev=PageView'), 'Meta Pixel');
    assert.strictEqual(trackerVendor('https://px.ads.linkedin.com/collect?pid=1'), 'LinkedIn Insight');
    const r = await ConsentRejectTest.probe(
      rejectBrowser({
        before: [],
        after: [],
        requests: [{ url: 'https://analytics.tiktok.com/i18n/pixel/static/main.abc.js', type: 'script' }],
      }),
      'https://ex.com/',
      { cmpWaitMs: 0 },
    );
    assert.deepStrictEqual(r.issues, []);
  });

  void it('clicks a "Decline" text button only inside a consent container or a consent tool iframe', async () => {
    // A bare "Decline" button outside any consent container is never clicked.
    const bare = rejectBrowser({ before: [], after: [], visibleSelector: REJECT_BUTTON_SELECTOR });
    const r = await ConsentRejectTest.probe(bare, 'https://ex.com/', { cmpWaitMs: 0 });
    assert.strictEqual(r.checks[0].status, 'skipped');
    assert.ok(REJECT_TEXT_SELECTOR.startsWith(':is([id*="cookie" i]'));
    // Inside Sourcepoint's iframe the whole frame is the prompt.
    const inCmp = rejectBrowser({
      before: [],
      after: [],
      visibleSelector: REJECT_BUTTON_SELECTOR,
      frameUrl: 'https://cdn.privacy-mgmt.com/index.html?message_id=1',
    });
    const found = await findRejectButton(
      (await (await inCmp.newContext()).newPage()) as unknown as Parameters<typeof findRejectButton>[0],
    );
    assert.strictEqual(found?.via, 'button text');
  });
});

void describe('tag IDs are read only from tag contexts', () => {
  void it('ignores an image named like a GA4 ID and placeholder IDs', () => {
    const doc = parse(`<html><head>
      <script async src="https://www.googletagmanager.com/gtag/js?id=G-R3AL1D0001"></script>
      <script>gtag('config', 'G-R3AL1D0001'); var c = 'GTM-XXXXXXX';</script>
      <script>(function(w,d,s,l,i){})(window,document,'script','dataLayer','GTM-K7Q2Z9P');</script>
      <script type="application/ld+json">{"logo":"G-JSONLD0001"}</script>
    </head><body><img src="/img/G-ABCDEFGHIJKL.png"><p>Our ID is G-TEXT000001</p></body></html>`);
    const ids = extractTagIds(doc as unknown as ParsedPage);
    assert.deepStrictEqual(ids, { ga4: ['G-R3AL1D0001'], ua: [], gtm: ['GTM-K7Q2Z9P'] });
    assert.ok(isPlaceholderTagId('GTM-XXXXXXX'));
    assert.ok(isPlaceholderTagId('G-1234567890'));
    assert.ok(!isPlaceholderTagId('GTM-K7Q2Z9P'));
  });

  void it('does not try to load a placeholder GTM container', async () => {
    assert.deepStrictEqual(normalizeGtmIds(['GTM-XXXXXXX', 'gtm-k7q2z9p']), ['GTM-K7Q2Z9P']);
    const calls: string[] = [];
    const r = await GtmContainerAnalyzer.analyze(['GTM-XXXXXX'], [], [], async (url) => {
      calls.push(url);
      return null;
    });
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(r.issues, []);
  });
});

const sitePage = (o: {
  ga4?: string[];
  gtm?: string[];
  banner?: boolean;
  cookies?: string[];
  scripts?: boolean;
}): PageInfo =>
  ({
    analytics: {
      hasGA4: !!o.ga4?.length || !!o.scripts,
      hasGTM: !!o.gtm?.length,
      hasCookieConsent: !!o.banner,
      hasPrivacyPolicy: true,
      trackingIds: { ga4: o.ga4 ?? [], gtm: o.gtm ?? [], ua: [] },
    },
    consentData: { hasConsentBanner: !!o.banner, cookiesBeforeConsent: o.cookies ?? [] },
  }) as unknown as PageInfo;
const siteIssues = (pages: Record<string, PageInfo>) =>
  AnalyticsValidator.validateAnalyticsImplementation(pages).issues as Issue[];

void describe('site-wide analytics findings', () => {
  void it('does not call the same pair of IDs on every page inconsistent', () => {
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 5; i++) pages[`https://ex.com/${i}`] = sitePage({ ga4: ['G-AAAAAAAAA1', 'G-BBBBBBBBB2'] });
    assert.ok(!siteIssues(pages).some((x) => x.message?.startsWith('Inconsistent GA4')));
  });

  void it('reports pages with different ID sets as MEDIUM, by group, with a page count', () => {
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 4; i++)
      pages[`https://ex.com/${i}`] = sitePage({ ga4: ['G-AAAAAAAAA1'], gtm: ['GTM-K7Q2Z9P'] });
    pages['https://ex.com/shop'] = sitePage({ ga4: ['G-CCCCCCCCC3'], gtm: ['GTM-K7Q2Z9P'] });
    const ga = siteIssues(pages).find((x) => x.message === 'Inconsistent GA4 measurement IDs across pages');
    assert.strictEqual(ga?.severity, SEVERITY.MEDIUM);
    assert.strictEqual(ga.pages, 1);
    assert.match(ga.detail ?? '', /G-CCCCCCCCC3: 1 page\(s\), e\.g\. <a href="https:\/\/ex\.com\/shop">/);
    assert.ok(!siteIssues(pages).some((x) => x.message === 'Inconsistent GTM container IDs across pages'));
  });

  void it('does not report low GA4 coverage on a site without GA4', () => {
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 12; i++) pages[`https://ex.com/${i}`] = sitePage({ gtm: ['GTM-K7Q2Z9P'] });
    assert.ok(!siteIssues(pages).some((x) => x.message === 'Low GA4 coverage across site'));
  });

  void it('reports a missing consent banner only when tracking cookies were measured, HIGH, without CCPA', () => {
    const scriptsOnly = { 'https://ex.com/': sitePage({ ga4: ['G-AAAAAAAAA1'] }) };
    assert.ok(!siteIssues(scriptsOnly).some((x) => x.message === 'Tracking cookies without consent banner'));
    const withCookies = {
      'https://ex.com/': sitePage({ ga4: ['G-AAAAAAAAA1'], cookies: ['_ga'] }),
      'https://ex.com/a': sitePage({ ga4: ['G-AAAAAAAAA1'], cookies: ['_ga', '_fbp'] }),
    };
    const f = siteIssues(withCookies).find((x) => x.message === 'Tracking cookies without consent banner');
    assert.strictEqual(f?.severity, SEVERITY.HIGH);
    // The per-page analyzer counts these pages under this title too: the restatement's
    // reach overlaps theirs, so the aggregator keeps the larger count.
    assert.strictEqual(f.pages, 2);
    assert.strictEqual(f.pagesOverlap, true);
    assert.match(f.detail ?? '', /only to visitors in some regions/);
    assert.doesNotMatch(f.detail ?? '', /CCPA/);
  });

  void it('takes the rendered consent banner into account, not only known tool markup', () => {
    const pages = {
      'https://ex.com/': {
        ...sitePage({ ga4: ['G-AAAAAAAAA1'], cookies: ['_ga'] }),
        consentData: { hasConsentBanner: true, cookiesBeforeConsent: ['_ga'] },
      } as unknown as PageInfo,
    };
    assert.ok(!siteIssues(pages).some((x) => x.message === 'Tracking cookies without consent banner'));
  });
});

void describe('consent tools are recognised', () => {
  for (const [tool, html] of [
    ['Usercentrics', '<script id="usercentrics-cmp" src="https://web.cmp.usercentrics.eu/ui/loader.js"></script>'],
    ['CookieYes', '<script id="cookieyes" src="https://cdn-cookieyes.com/client_data/abc/script.js"></script>'],
    ['Sourcepoint', '<iframe id="sp_message_iframe_123" src="https://cdn.privacy-mgmt.com/index.html"></iframe>'],
  ]) {
    void it(tool, async () => {
      const doc = parse(`<html><head>${html}</head><body></body></html>`);
      const r = await AnalyticsTrackingAnalyzer.analyzeAnalyticsTracking(
        null as unknown as ChromePage,
        doc as unknown as ParsedPage,
        'https://ex.com/',
      );
      assert.strictEqual(r.hasCookieConsent, true);
      assert.strictEqual(r.consentTool, tool);
    });
  }

  void it('the per-page notes no longer cite CCPA', async () => {
    const doc = parse(
      `<html><head><script src="https://www.googletagmanager.com/gtag/js?id=G-R3AL1D0001"></script></head><body></body></html>`,
    );
    const r = await AnalyticsTrackingAnalyzer.analyzeAnalyticsTracking(
      null as unknown as ChromePage,
      doc as unknown as ParsedPage,
      'https://ex.com/',
    );
    assert.ok(r.issues.some((i) => /no cookie consent mechanism/.test(i)));
    assert.ok(!r.issues.some((i) => /CCPA/.test(i)));
  });
});
