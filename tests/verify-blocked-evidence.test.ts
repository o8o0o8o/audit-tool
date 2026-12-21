/**
 * A blocked request is never evidence: Phase 3 live verification and the Phase 4 competitor
 * crawl treat a refusal (401/403/429/503/999) or a bot challenge as "not the page".
 */
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { blockedResponseReason, isChallengeBody, mentionsChallenge } from '../lib/utils/blocked-fetch';
import { blockReason } from '../lib/leads/fingerprint';
import {
  brokenOutboundVerdict,
  checkFindingSignals,
  fetchSitemapUrls,
  fetchText,
  paginationFarPageVerdict,
  verifyFindings,
  type LiveSignals,
  type ReportFinding,
} from '../lib/phase3/live-verifier';
import { SiteTextFilesAnalyzer, siteTextFileChecks } from '../lib/analyzers/seo/site-text-files-analyzer';
import {
  competitorHostKey,
  competitorPageSkipReason,
  uniqueCompetitorOrigins,
} from '../lib/phase4/competitor-crawl';
import { filterValidCompetitors } from '../lib/phase4/competitor-discovery';
import { countRefusedProbes } from '../lib/model/scan-quality';
import type { PageInfo } from '../lib/types';
import { useSuppliedBrowser } from './helpers/browser';

useSuppliedBrowser();

const CHALLENGE_HTML = '<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>';
const realFetch = globalThis.fetch;

void describe('blockedResponseReason', () => {
  void it('refusal statuses, challenge headers and small challenge bodies are blocked', () => {
    for (const status of [401, 403, 429, 999]) assert.ok(blockedResponseReason(status, {}), String(status));
    assert.match(blockedResponseReason(503, { server: 'cloudflare' }) ?? '', /bot challenge/);
    assert.match(blockedResponseReason(403, { server: 'cloudflare' }) ?? '', /bot challenge/);
    assert.match(blockedResponseReason(200, { 'cf-mitigated': 'challenge' }) ?? '', /bot challenge/);
    assert.match(blockedResponseReason(200, {}, CHALLENGE_HTML) ?? '', /bot challenge page/);
  });

  void it('a normal page, a 404, a 500 and a bare 503 are not blocked (a bare 503 is a failure)', () => {
    assert.equal(blockedResponseReason(200, {}, '<html><title>Home</title></html>'), null);
    assert.equal(blockedResponseReason(503, {}, 'Service Unavailable'), null);
    assert.equal(blockedResponseReason(404, {}, 'Not found'), null);
    assert.equal(blockedResponseReason(500, {}, 'oops'), null);
  });

  void it('a large real page that mentions a challenge phrase is not a challenge page', () => {
    const big = `<html><body>${'word '.repeat(5000)} are you a robot? </body></html>`;
    assert.equal(isChallengeBody(big, 403), false);
    assert.equal(isChallengeBody(CHALLENGE_HTML, 200), true);
  });

  // Real 2xx pages that mention bot protection: only challenge-only markers count on a 2xx.
  const realPages: Array<[string, string]> = [
    [
      'SPA shell with the PerimeterX sensor script',
      '<html><head><title>Shop</title><script src="https://client.perimeterx.net/PXabc123/main.min.js"></script></head><body><div id="root"></div></body></html>',
    ],
    [
      'contact form asking "Are you a robot?"',
      '<html><head><title>Contact</title></head><body><form><label>Are you a robot?</label><input type="checkbox"></form></body></html>',
    ],
    [
      'article about bot verification',
      '<html><head><title>How bot verification works</title></head><body><h1>How bot verification works</h1></body></html>',
    ],
    [
      'footer "Protected by DDoS-Guard"',
      '<html><head><title>Home</title></head><body><main>Welcome</main><footer>Protected by DDoS-Guard</footer></body></html>',
    ],
    [
      'text with "Just a moment..."',
      '<html><head><title>Loading</title></head><body><p>Just a moment... your order is on its way.</p></body></html>',
    ],
  ];
  for (const [name, body] of realPages) {
    void it(`a 2xx ${name} is not a challenge page`, () => {
      assert.equal(isChallengeBody(body, 200), false);
      assert.equal(blockedResponseReason(200, { 'content-type': 'text/html' }, body), null);
    });
  }

  void it('Imperva and DDoS-Guard challenge titles are challenges on a 2xx', () => {
    for (const title of [
      'Pardon Our Interruption',
      'DDoS-Guard',
      'Checking your browser...',
      'Checking your browser before accessing example.com',
    ])
      assert.equal(isChallengeBody(`<html><head><title>${title}</title></head><body></body></html>`, 200), true, title);
    // The same words outside the title, or a longer real title, are not.
    assert.equal(
      isChallengeBody('<html><head><title>Checking your browser compatibility</title></head></html>', 200),
      false,
    );
    assert.equal(isChallengeBody('<html><body><p>Pardon our interruption of service.</p></body></html>', 200), false);
  });

  void it('the same phrases on a non-2xx answer are a challenge', () => {
    assert.equal(isChallengeBody(realPages[1][1], 403), true);
    assert.equal(isChallengeBody(realPages[3][1], 503), true);
  });

  void it('the lead fingerprint keeps its looser check', () => {
    for (const [, body] of realPages) assert.equal(mentionsChallenge(body), true);
    assert.equal(blockReason(200, { 'content-type': 'text/html' }, realPages[1][1]), 'challenge-page');
    assert.equal(blockReason(200, { 'content-type': 'text/html' }, CHALLENGE_HTML), 'challenge-page');
  });
});

void describe('live verify: per-page checks on a blocked load', () => {
  const challenge = {
    url: 'https://x.com/a',
    finalUrl: 'https://x.com/a',
    status: 403,
    blocked: 'bot challenge (HTTP 403)',
    title: 'Just a moment...',
    headers: { server: 'cloudflare' },
  } as unknown as LiveSignals;

  void it('a "Just a moment..." 403 does not refute "Title too long"', () => {
    const r = checkFindingSignals('Title too long', challenge);
    assert.equal(r.status, 'unverified');
    assert.equal(r.code, 'blocked');
  });

  void it('nor confirms "Title too short"', () => {
    const r = checkFindingSignals('Title too short', challenge);
    assert.equal(r.status, 'unverified');
    assert.equal(r.code, 'blocked');
  });

  void it('an error page (5xx, 404, bare 503) is unreachable, never evidence', () => {
    for (const status of [500, 502, 503, 504, 404, 410]) {
      const errorPage = { ...challenge, status, blocked: null, title: `${status} Internal Server Error` } as LiveSignals;
      const r = checkFindingSignals('Title too long', errorPage);
      assert.equal(r.status, 'unverified', String(status));
      assert.equal(r.code, 'unreachable', String(status));
    }
  });
});

void describe('live verify: broken outbound links', () => {
  void it('confirms only 404/410 and 5xx; refusals and challenges stay unverified', () => {
    for (const s of [404, 410, 500, 502]) assert.equal(brokenOutboundVerdict(s).status, 'confirmed', String(s));
    for (const s of [401, 403, 405, 429, 999]) {
      const r = brokenOutboundVerdict(s);
      assert.equal(r.status, 'unverified', String(s));
      assert.equal(r.code, 'blocked', String(s));
    }
    assert.equal(brokenOutboundVerdict(503, true).code, 'blocked');
    assert.equal(brokenOutboundVerdict(200).status, 'unverified');
  });
});

void describe('live verify: pagination far page', () => {
  void it('refutes only on 404/410', () => {
    assert.equal(paginationFarPageVerdict(404, 0).status, 'refuted');
    assert.equal(paginationFarPageVerdict(410, 0).status, 'refuted');
    for (const s of [400, 500, 502]) assert.equal(paginationFarPageVerdict(s, 0).status, 'unverified', String(s));
    assert.equal(paginationFarPageVerdict(200, 10).status, 'confirmed');
  });
});

void describe('live verify: fetchText', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const stub =
    (routes: Record<string, () => Response>): typeof fetch =>
    async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      const make = routes[url];
      return make ? make() : new Response('nope', { status: 404 });
    };

  void it('checks every redirect hop with the SSRF guard', async () => {
    const f = stub({
      'https://example.com/robots.txt': () =>
        new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/latest/meta-data' } }),
      'http://169.254.169.254/latest/meta-data': () => new Response('secret'),
    });
    assert.equal((await fetchText('https://example.com/robots.txt', 5000, 1000, f)).body, null);
  });

  void it('follows a redirect to a public host', async () => {
    const f = stub({
      'https://example.com/robots.txt': () =>
        new Response(null, { status: 301, headers: { location: 'https://www.example.com/robots.txt' } }),
      'https://www.example.com/robots.txt': () => new Response('Sitemap: https://www.example.com/s.xml'),
    });
    assert.equal(
      (await fetchText('https://example.com/robots.txt', 5000, 1000, f)).body,
      'Sitemap: https://www.example.com/s.xml',
    );
  });

  void it('caps the body read', async () => {
    const f = stub({ 'https://example.com/robots.txt': () => new Response('a'.repeat(10_000)) });
    assert.equal((await fetchText('https://example.com/robots.txt', 5000, 100, f)).body?.length, 100);
  });

  void it('a refusal or a challenge page is no robots.txt', async () => {
    const f = stub({
      'https://example.com/robots.txt': () => new Response(CHALLENGE_HTML, { status: 200 }),
      'https://example.com/r2': () => new Response('User-agent: *', { status: 429 }),
    });
    for (const url of ['https://example.com/robots.txt', 'https://example.com/r2']) {
      const r = await fetchText(url, 5000, 1000, f);
      assert.equal(r.body, null);
      assert.equal(r.body === null && r.failure, 'blocked');
    }
  });

  void it('a blocked or unreachable robots.txt leaves the sitemap set incomplete', async () => {
    const sitemap = '<urlset><url><loc>https://example.com/a</loc></url></urlset>';
    for (const robots of [
      () => new Response('Forbidden', { status: 403 }),
      () => new Response('down', { status: 502 }),
    ]) {
      const f = stub({
        'https://example.com/robots.txt': robots,
        'https://example.com/sitemap.xml': () => new Response(sitemap),
      });
      const r = await fetchSitemapUrls('https://example.com', 5000, f);
      assert.equal(r.urls.size, 1);
      assert.equal(r.capped, true);
    }
    // A robots.txt that is simply missing declares no sitemap: /sitemap.xml is the whole set.
    const f = stub({ 'https://example.com/sitemap.xml': () => new Response(sitemap) });
    assert.equal((await fetchSitemapUrls('https://example.com', 5000, f)).capped, false);
  });

  void it('tells a missing file from a failing one', async () => {
    const f = stub({ 'https://example.com/down.xml': () => new Response('oops', { status: 503 }) });
    const missing = await fetchText('https://example.com/stale.xml', 5000, 1000, f);
    const down = await fetchText('https://example.com/down.xml', 5000, 1000, f);
    assert.equal(missing.body === null && missing.failure, 'missing');
    assert.equal(down.body === null && down.failure, 'unreachable');
  });
});

void describe('site text files: a blocked fetch is not a missing file', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  void it('a 403 or a challenge page gives no "security.txt missing"', async () => {
    for (const make of [
      () => new Response('Forbidden', { status: 403 }),
      () => new Response(CHALLENGE_HTML, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]) {
      globalThis.fetch = (async () => make()) as typeof fetch;
      const r = await SiteTextFilesAnalyzer.analyzeSecurityTxt('https://example.com');
      assert.deepEqual(r.issues, []);
      assert.equal(r.info.found, undefined);
      assert.ok(r.info.blocked);
    }
  });

  void it('a bare 503 is not checked, not missing', async () => {
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
    const r = await SiteTextFilesAnalyzer.analyzeSecurityTxt('https://example.com');
    assert.deepEqual(r.issues, []);
    assert.equal(r.info.found, undefined);
    assert.equal(r.info.blocked, undefined);
  });

  void it('a security.txt that names a bot-protection vendor is read, not taken for a challenge', async () => {
    globalThis.fetch = (async () =>
      new Response('Contact: mailto:security@perimeterx.com\nExpires: 2099-01-01T00:00:00Z\n', {
        headers: { 'content-type': 'text/plain' },
      })) as typeof fetch;
    const r = await SiteTextFilesAnalyzer.analyzeSecurityTxt('https://example.com', new Date('2098-06-01T00:00:00Z'));
    assert.equal(r.info.found, true);
    assert.deepEqual(r.issues, []);
  });

  void it('sends a browser user agent', async () => {
    let ua: string | null = null;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      ua = new Headers(init?.headers).get('user-agent');
      return new Response('x', { status: 404 });
    }) as typeof fetch;
    await SiteTextFilesAnalyzer.analyzeAdsTxt('https://example.com');
    assert.match(ua ?? '', /Mozilla/);
  });

  void it('tries the legacy /security.txt when /.well-known/ is blocked', async () => {
    globalThis.fetch = (async (input: string | URL | Request) =>
      String(input).includes('/.well-known/')
        ? new Response('Forbidden', { status: 403 })
        : new Response('Contact: mailto:a@example.com\nExpires: 2099-01-01T00:00:00Z\n', {
            headers: { 'content-type': 'text/plain' },
          })) as typeof fetch;
    const r = await SiteTextFilesAnalyzer.analyzeSecurityTxt('https://example.com', new Date('2098-06-01T00:00:00Z'));
    assert.equal(r.info.found, true);
    // /.well-known/ was not read, so "found only at the legacy location" is not claimed.
    assert.deepEqual(r.issues, []);
  });

  void it('does not follow a redirect to a private host', async () => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/security.txt' } })) as typeof fetch;
    const r = await SiteTextFilesAnalyzer.analyzeSecurityTxt('https://example.com');
    assert.equal(r.info.found, undefined);
    assert.deepEqual(r.issues, []);
  });

  const adPages = {
    'https://example.com/': { adDensityData: { adNetworks: ['Google AdSense'] } },
  } as unknown as Record<string, PageInfo>;

  void it('a blocked or failed file shows as a "Not checked" row; a read file adds none', () => {
    const rows = siteTextFileChecks(
      {
        securityTxt: { found: undefined, blocked: 'the site refused the request (HTTP 403)' },
        adsTxt: { found: undefined },
        appAdsTxt: { found: false },
      },
      adPages,
    );
    assert.deepEqual(
      rows.map((r) => [r.id, r.status, r.note]),
      [
        ['security-txt', 'skipped', 'Not checked (blocked): the site refused the request (HTTP 403)'],
        ['ads-txt', 'skipped', 'Not checked: the file could not be fetched'],
      ],
    );
  });

  void it('an S3/CloudFront static site that 403s every missing file is not a partial scan', async () => {
    // S3 answers 403 AccessDenied for any key that does not exist.
    globalThis.fetch = (async () =>
      new Response('<Error><Code>AccessDenied</Code></Error>', {
        status: 403,
        headers: { 'content-type': 'application/xml', server: 'AmazonS3' },
      })) as typeof fetch;
    const sec = await SiteTextFilesAnalyzer.analyzeSecurityTxt('https://example.com');
    const ads = await SiteTextFilesAnalyzer.analyzeAdsTxt('https://example.com');
    const files = { securityTxt: sec.info, ...ads.info };
    const noAds = { 'https://example.com/': {} } as unknown as Record<string, PageInfo>;
    const rows = siteTextFileChecks(files, noAds);
    // No ad network on the site: only security.txt is shown, ads.txt / app-ads.txt are irrelevant.
    assert.deepEqual(
      rows.map((r) => r.id),
      ['security-txt'],
    );
    // A site text file the host refuses never makes the scan partial.
    assert.equal(countRefusedProbes([...rows, ...siteTextFileChecks(files, adPages)]), 0);
  });

  void it('only a refusable probe that marked itself blocked counts as refused', () => {
    assert.equal(
      countRefusedProbes([
        { id: 'exposed-files', status: 'skipped', note: 'probes blocked by the server (403/429); result incomplete', blocked: true },
        { id: 'exposed-files', status: 'skipped', note: 'not run in passive mode' },
        { id: 'wp-plugins', status: 'skipped', note: 'WPScan API refused the token or rate-limited' },
        { id: 'security-txt', status: 'skipped', note: 'Not checked (blocked): HTTP 403' },
      ]),
      1,
    );
    // A run made before probes carried `blocked`.
    assert.equal(
      countRefusedProbes([{ id: 'exposed-files', status: 'skipped', note: 'probes blocked by the server (403/429); result incomplete' }]),
      1,
    );
  });
});

void describe('Phase 4 competitors', () => {
  void it('dedupes apex and www., trailing dots and case, and drops our own site', () => {
    assert.equal(competitorHostKey('https://WWW.Example.com./blog'), 'example.com');
    assert.deepEqual(
      uniqueCompetitorOrigins(
        ['www.rival.com', 'https://rival.com/blog', 'Rival.com.', 'https://www.oursite.com', 'other.io', 'ftp://bad'],
        'https://oursite.com',
        5,
      ),
      ['https://www.rival.com', 'https://other.io'],
    );
  });

  void it('LLM discovery dedupes the same way', () => {
    assert.deepEqual(filterValidCompetitors(['https://www.a.com', 'https://a.com', 'https://www.us.com'], 'us.com'), [
      'https://www.a.com',
    ]);
  });

  void it('skips non-2xx and challenge pages', () => {
    assert.equal(competitorPageSkipReason(200, {}, '<html><title>Guide</title></html>'), null);
    assert.equal(competitorPageSkipReason(404, {}, 'Not found'), 'HTTP 404');
    assert.ok(competitorPageSkipReason(403, { server: 'cloudflare' }, CHALLENGE_HTML));
    assert.ok(competitorPageSkipReason(200, {}, CHALLENGE_HTML));
  });
});

void describe('live verify against a local site (browser)', () => {
  let server: http.Server;
  let base = '';
  let flakyHits = 0;
  let dyingHits = 0;

  before(async () => {
    const html = (title: string) =>
      `<html><head><title>${title}</title></head><body><main>content</main></body></html>`;
    // path → [status, body, extra headers]
    const route = (url: string): [number, string, Record<string, string>] => {
      if (url === '/challenge-200') return [200, CHALLENGE_HTML, {}];
      if (url.startsWith('/challenge')) return [403, CHALLENGE_HTML, { server: 'cloudflare' }];
      if (url === '/long')
        return [200, html('A very long page title that goes on and on well past the sixty character limit'), {}];
      if (url === '/list/page/9999') return [500, html('Error'), {}];
      if (url === '/blog/page/9999') return [404, html('Not found'), {}];
      if (url === '/flaky') return [++flakyHits === 1 ? 500 : 200, html('Flaky'), {}];
      if (url === '/down') return [500, html('Down'), {}];
      if (url === '/linkedin') return [999, html('Refused'), {}];
      if (url.startsWith('/error')) return [500, html('500 Internal Server Error'), {}];
      if (url === '/js-challenge')
        return [
          403,
          '<html><head><title>Just a moment...</title></head><body><script>setTimeout(() => location.replace("/long"), 300)</script></body></html>',
          { server: 'cloudflare' },
        ];
      return [200, html('Home page of the local test site'), {}];
    };
    server = http.createServer((req, res) => {
      // First load answers 500, every later load fails at the network level.
      if (req.url === '/dying' && ++dyingHits > 1) {
        req.socket.destroy();
        return;
      }
      const [status, body, headers] = route(req.url === '/dying' ? '/down' : (req.url ?? '/'));
      res.writeHead(status, { 'content-type': 'text/html', ...headers });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => new Promise<void>((r) => server.close(() => r())));

  const finding = (title: string, urls: string[], count = urls.length || 1): ReportFinding => ({
    title,
    severity: 'MEDIUM',
    count,
    exampleUrl: urls[0],
    exampleUrls: urls,
  });

  void it('keeps findings on challenge pages unverified, never refuted or confirmed', async () => {
    const { verdicts } = await verifyFindings(
      [
        finding('Title too long', [`${base}/challenge`]),
        finding('Title too long', [`${base}/challenge-200`]),
        finding('Duplicate title', [`${base}/challenge`, `${base}/challenge-b`], 2),
        finding('Title too long', [`${base}/long`]),
        finding('Title too long', [`${base}/error`]),
        finding('Duplicate title', [`${base}/error-a`, `${base}/error-b`], 2),
        finding('Title too long', [`${base}/js-challenge`]),
      ],
      { timeoutMs: 10_000 },
    );
    const [blocked403, blocked200, dup, ok, error500, dup500, cleared] = verdicts;
    // A 500 error page neither refutes nor confirms; two "500 Internal Server Error" titles are no duplicate.
    assert.equal(error500.status, 'unverified');
    assert.equal(error500.reasonCode, 'unreachable');
    assert.equal(dup500.status, 'unverified');
    assert.equal(dup500.reasonCode, 'unreachable');
    // A challenge that clears itself is judged by the page it navigates on to.
    assert.equal(cleared.status, 'confirmed');
    assert.equal(blocked403.status, 'unverified');
    assert.equal(blocked403.reasonCode, 'blocked');
    assert.equal(blocked200.status, 'unverified');
    assert.equal(blocked200.reasonCode, 'blocked');
    assert.equal(dup.status, 'unverified');
    assert.equal(dup.reasonCode, 'blocked');
    assert.equal(ok.status, 'confirmed');
  });

  void it('pagination refutes on 404 only; outbound links confirm only a dead or persistently failing link', async () => {
    const { verdicts } = await verifyFindings(
      [
        finding(`Broken pagination: ${base}/list/page/{N}`, [`${base}/list`]),
        finding(`Broken pagination: ${base}/blog/page/{N}`, [`${base}/blog`]),
        finding(`Broken pagination: ${base}/challenge/page/{N}`, [`${base}/x`]),
        finding('Broken outbound link', [`${base}/flaky`]),
        finding('Broken outbound link', [`${base}/down`]),
        finding('Broken outbound link', [`${base}/linkedin`]),
        finding('Broken "next" pagination wastes crawl budget', [`${base}/challenge-list`]),
        finding('Broken "next" pagination wastes crawl budget', [`${base}/error-list`]),
        finding('Broken outbound link', [`${base}/dying`]),
      ],
      { timeoutMs: 10_000 },
    );
    const [p500, p404, pBlocked, flaky, down, refused, nextProbe, nextProbe500, dying] = verdicts;
    assert.equal(nextProbe500.status, 'unverified');
    assert.equal(nextProbe500.reasonCode, 'unreachable');
    // A 5xx whose second load fails is not a "persistent" 5xx.
    assert.equal(dying.status, 'unverified');
    assert.equal(dying.reasonCode, 'unreachable');
    assert.equal(p500.status, 'unverified');
    assert.equal(p404.status, 'refuted');
    assert.equal(pBlocked.status, 'unverified');
    assert.equal(pBlocked.reasonCode, 'blocked');
    assert.equal(flaky.status, 'unverified');
    assert.equal(down.status, 'confirmed');
    assert.equal(refused.status, 'unverified');
    assert.equal(refused.reasonCode, 'blocked');
    // A challenge page has no "next" control; that must not read as healthy pagination.
    assert.equal(nextProbe.status, 'unverified');
    assert.equal(nextProbe.reasonCode, 'blocked');
  });
});
