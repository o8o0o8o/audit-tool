import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as https from 'https';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { chromium, type BrowserContextOptions, type LaunchOptions } from 'playwright';
import { pageLinkOrigin, recordRedirect, redirectKind } from '../lib/crawler/crawler-engine';
import {
  followHomeDomainMove,
  HOME_REDIRECT_TITLE,
  homeRedirectFinding,
  normalizeHost,
  resolveHomeDomainMove,
  type HomeRedirect,
} from '../lib/crawler/home-redirect';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import { classifyIssue, ISSUE_CATALOG } from '../lib/scoring/seo-catalog';
import { buildReportMarkdown, loadArtifacts } from '../lib/phase2/phase2-runner';
import { SEOData } from '../lib/seo-data';
import { generateHTML } from '../generateHTML';
import type { PageInfo } from '../lib/types';
import { startTestBrowser } from './helpers/browser';

const ORIGIN = 'https://brand.com';
const ALIASES = ['https://www.brand.co.uk'];

/** Throwaway self-signed certificate for brand.co.uk, used only by the local test server. */
const BRAND_CO_UK_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgIDyEcCdR0SNjgTKy
Cclz6w2FMcJnoY6JIP+SR28CUxuhRANCAATmplF961ly6uYRIyQVR+hx6qSrMqhT
kRH2Kf8t7saVlxxoQA9CogvcjUWlkBJk8K8niHaEPWLJQn5TE4x6Aj0a
-----END PRIVATE KEY-----`;
const BRAND_CO_UK_CERT = `-----BEGIN CERTIFICATE-----
MIIBeTCCASCgAwIBAgIUL+qMk0bp9ZqsVxIfs8DRuFqXMWQwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLYnJhbmQuY28udWswIBcNMjYxMjA5MTYzODQ4WhgPMjEyNjEx
MTUxNjM4NDhaMBYxFDASBgNVBAMMC2JyYW5kLmNvLnVrMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAE5qZRfetZcurmESMkFUfoceqkqzKoU5ER9in/Le7GlZccaEAP
QqIL3I1FpZASZPCvJ4h2hD1iyUJ+UxOMegI9GqNKMEgwHQYDVR0OBBYEFJi/DlkR
Qx3MhSnuFyqCk8eM0hvyMA8GA1UdEwEB/wQFMAMBAf8wFgYDVR0RBA8wDYILYnJh
bmQuY28udWswCgYIKoZIzj0EAwIDRwAwRAIgSJeS6bnhaswedFBqd7UjJr8PUfa+
0w3g1pk6J/WhOCsCIFuxZIhTVrDx/xumw4neLthEcqb+FLI2NoWGPOKlJjF5
-----END CERTIFICATE-----`;

/** The homepage redirects once to `finalUrl` (unless it is the homepage), which answers `status`. */
function fakeFetch(
  finalUrl: string,
  status = 200,
  contentType = 'text/html; charset=utf-8',
  requested: string[] = [],
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url !== finalUrl) return new Response(null, { status: 301, headers: { location: finalUrl } });
    return new Response('<html></html>', { status, headers: { 'content-type': contentType } });
  }) as typeof fetch;
}

void describe('home domain move', () => {
  void it('moved homepage domain counts as the site', () => {
    const page = `${ORIGIN}/x`;
    assert.strictEqual(redirectKind(page, 'https://brand.co.uk/x', ORIGIN, ALIASES), 'same-site');
    assert.strictEqual(redirectKind(page, 'https://www.brand.co.uk/x', ORIGIN, ALIASES), 'same-site');
    assert.strictEqual(
      redirectKind(page, 'https://shop.brand.co.uk/x', ORIGIN, ALIASES),
      redirectKind(page, 'https://shop.brand.com/x', ORIGIN, ALIASES),
    );
    assert.strictEqual(redirectKind(page, 'https://other.org/x', ORIGIN, ALIASES), 'off-site');
    assert.strictEqual(redirectKind(page, 'https://brand.co.uk/x', ORIGIN), 'off-site');
  });

  void it('crawl queues the moved page and analyses it there', () => {
    const frontier = {
      sitemapUrls: {},
      collectedURLs: new Set<string>(),
      uniquePages: new Set<string>(),
      crawlFrontierKeys: new Set<string>(),
      pagesToCrawl: [] as string[],
      discoveredLinksSource: new Map<string, string>(),
    };
    const load = (url: string, chain: string[], aliases = ALIASES) => {
      const pageData = { url } as PageInfo;
      const redirectChain = chain.map((to) => ({ url: to, status: 301 }));
      return { pageData, recorded: recordRedirect(pageData, redirectChain, 200, ORIGIN, aliases, frontier) };
    };

    const moved = load(`${ORIGIN}/x`, ['https://brand.co.uk/x']);
    assert.strictEqual(moved.recorded, true);
    assert.deepStrictEqual(moved.pageData, {
      url: `${ORIGIN}/x`,
      redirectOnly: true,
      finalUrl: 'https://brand.co.uk/x',
      status: 301,
    });
    assert.deepStrictEqual(frontier.pagesToCrawl, ['https://brand.co.uk/x']);
    assert.strictEqual(frontier.discoveredLinksSource.get('https://brand.co.uk/x'), `${ORIGIN}/x`);
    assert.strictEqual(load('https://brand.co.uk/x', []).recorded, false, 'the final URL is analysed');

    const offSite = load(`${ORIGIN}/y`, ['https://other.org/y']);
    assert.strictEqual(offSite.recorded, true);
    assert.strictEqual(offSite.pageData.redirectOnly, true);
    assert.strictEqual(load(`${ORIGIN}/z`, ['https://brand.co.uk/z'], []).pageData.redirectOnly, true);
    assert.deepStrictEqual(frontier.pagesToCrawl, ['https://brand.co.uk/x'], 'off-site targets are not queued');
  });

  void it('homepage redirect is resolved before the crawl', async () => {
    assert.deepStrictEqual(await resolveHomeDomainMove(ORIGIN, fakeFetch('https://www.brand.co.uk/en/')), {
      from: ORIGIN,
      to: 'https://www.brand.co.uk',
    });
    assert.strictEqual(await resolveHomeDomainMove(ORIGIN, fakeFetch('https://de.brand.com/')), null);
    assert.strictEqual(await resolveHomeDomainMove(ORIGIN, fakeFetch(`${ORIGIN}/`)), null);
    const failing = (async () => {
      throw new Error('ECONNRESET');
    }) as typeof fetch;
    assert.strictEqual(await resolveHomeDomainMove(ORIGIN, failing), undefined);
    assert.strictEqual(await resolveHomeDomainMove(ORIGIN, fakeFetch('https://brand.co.uk/', 503)), undefined);
    assert.strictEqual(
      await resolveHomeDomainMove(ORIGIN, fakeFetch('https://brand.co.uk/', 200, 'image/png')),
      undefined,
    );
    assert.strictEqual(await resolveHomeDomainMove(ORIGIN, fakeFetch('https://brand.okta.com/login')), undefined);
    assert.strictEqual(
      await resolveHomeDomainMove(ORIGIN, fakeFetch('https://sedo.com/search?d=brand.com')),
      undefined,
    );
  });

  void it('a redirect hop to a private address is never requested', async () => {
    const requested: string[] = [];
    const move = await resolveHomeDomainMove(
      ORIGIN,
      fakeFetch('http://169.254.169.254/latest/', 200, 'text/html', requested),
    );
    assert.strictEqual(move, undefined);
    assert.deepStrictEqual(requested, [`${ORIGIN}/`]);
  });

  void it('domain move is one classified finding', () => {
    const finding = homeRedirectFinding({ from: ORIGIN, to: 'https://www.brand.co.uk' });
    assert.strictEqual(finding.title, HOME_REDIRECT_TITLE);
    assert.strictEqual(finding.severity, 'low');
    assert.match(finding.detail, /https:\/\/brand\.com[\s\S]*https:\/\/www\.brand\.co\.uk/);
    assert.deepStrictEqual(classifyIssue(HOME_REDIRECT_TITLE), ISSUE_CATALOG[HOME_REDIRECT_TITLE]);
  });

  void it('single page follows the moved domain', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-move-page-'));
    const sitemap = path.join(dir, 'sitemap.xml');
    fs.writeFileSync(sitemap, `<urlset><url><loc>${ORIGIN}/x</loc></url></urlset>`);
    const moved = 'https://brand.co.uk';
    t.mock.method(globalThis, 'fetch', fakeFetch(`${moved}/`));
    const loaded: string[] = [];
    // Playwright never routes a redirect's follow-up request (crNetworkManager: "We do not support
    // intercepting redirects"), so the moved domain is served for real over TLS: Chromium resolves
    // it to this local server and accepts its self-signed certificate.
    const server = https.createServer({ key: BRAND_CO_UK_KEY, cert: BRAND_CO_UK_CERT }, (req, res) => {
      loaded.push(`${moved}${req.url}`);
      if (req.url !== '/x') return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Brand</title></head><body><h1>Brand</h1></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    t.mock.method(chromium, 'launch', async (options?: LaunchOptions) => {
      const browser = await startTestBrowser({
        ...options,
        args: [
          ...(options?.args ?? []),
          `--host-resolver-rules=MAP brand.co.uk 127.0.0.1:${port}`,
          '--ignore-certificate-errors',
        ],
      });
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (contextOptions?: BrowserContextOptions) => {
        const context = await newContext(contextOptions);
        await context.route('**/*', (route) => {
          const url = route.request().url();
          if (url.startsWith(moved)) return route.continue();
          if (route.request().resourceType() === 'document') loaded.push(url);
          if (url === `${ORIGIN}/x`) return route.fulfill({ status: 301, headers: { location: `${moved}/x` } });
          return route.fulfill({ status: 404, body: '' });
        });
        return context;
      };
      return browser;
    });
    const seo = new SEOData(null, false, false, false, 1, sitemap, {
      resultsBase: dir,
      page: `${ORIGIN}/x`,
      evidence: false,
    });
    await seo.audit();

    assert.deepStrictEqual(loaded.slice(0, 2), [`${ORIGIN}/x`, `${moved}/x`]);
    assert.deepStrictEqual([...seo.data.pageData.processedPages], [`${ORIGIN}/x`, `${moved}/x`]);
    const { metadata } = loadArtifacts(seo.fileManager.resultsDir) as unknown as {
      metadata: { singlePage?: { finalUrl?: string }; homeRedirect?: HomeRedirect };
    };
    assert.deepStrictEqual(metadata.homeRedirect, { from: ORIGIN, to: moved });
    assert.strictEqual(metadata.singlePage?.finalUrl, `${moved}/x`);
    const final = seo.data.pageData.pages[`${moved}/x`];
    assert.strictEqual(final?.status, 200);
    assert.strictEqual(final.redirectOnly, undefined);
    assert.deepStrictEqual(final.headings?.h1, ['Brand'], 'the moved page is analysed');
  });

  void it('domain move is noted in the report: one finding in the saved run, kept on --proceed', async () => {
    const MOVE = { from: ORIGIN, to: 'https://www.brand.co.uk' };
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-move-run-'));
    const runAudit = async (proceed: boolean, fetchImpl: typeof fetch) => {
      const seo = new SEOData(ORIGIN, proceed, false, false, 1, null, { resultsBase: base });
      const opts = { origin: seo.origin, proceed, saveError: seo.saveError.bind(seo) };
      await followHomeDomainMove(seo.data, opts, fetchImpl);
      const pm = new ProgressManager(seo.fileManager);
      pm.saveProgress(seo.data as unknown as ProgressResults);
      await pm.waitForPendingFlush();
      return seo.fileManager.resultsDir;
    };
    const countOf = (text: string, needle: string) => text.split(needle).length - 1;

    const runDir = await runAudit(false, fakeFetch('https://www.brand.co.uk/en/'));
    const { metadata, analysis } = loadArtifacts(runDir) as unknown as {
      metadata: { homeRedirect?: HomeRedirect };
      analysis: { overall: string[]; details: Record<string, { severity: string; examples: string[] }> };
    };
    assert.deepStrictEqual(metadata.homeRedirect, MOVE);
    assert.deepStrictEqual(
      analysis.overall.filter((t) => t === HOME_REDIRECT_TITLE),
      [HOME_REDIRECT_TITLE],
    );
    assert.strictEqual(analysis.details[HOME_REDIRECT_TITLE]?.severity, 'low');
    assert.match(
      analysis.details[HOME_REDIRECT_TITLE]?.examples.join(' ') ?? '',
      /brand\.com[\s\S]*www\.brand\.co\.uk/,
    );

    const out = path.join(runDir, 'brand.com.html');
    generateHTML(path.join(runDir, 'manifest.json.gz'), 'brand.com', out);
    const html = fs.readFileSync(out, 'utf8');
    assert.ok(html.includes(HOME_REDIRECT_TITLE), 'HTML report names the finding');
    assert.ok(
      html.includes('https://brand.com redirects to https://www.brand.co.uk'),
      'HTML report names both domains',
    );
    const md = buildReportMarkdown(loadArtifacts(runDir));
    assert.strictEqual(countOf(md, `— ${HOME_REDIRECT_TITLE}`), 1, 'Phase 2 markdown ranks the finding once');

    const notCalled = (async () => assert.fail('no fetch on --proceed')) as typeof fetch;
    const resumed = new SEOData(ORIGIN, true, false, false, 1, null, { resultsBase: base });
    const restored = await new ProgressManager(resumed.fileManager).loadProgress('brand.com', runDir);
    const findings: string[] = [];
    const resumeOpts = { origin: ORIGIN, proceed: true, saveError: (t: string) => void findings.push(t) };
    assert.deepStrictEqual((await followHomeDomainMove(restored.results, resumeOpts, notCalled)).move, MOVE);
    assert.deepStrictEqual(findings, [], 'no second finding on resume');

    const stayedDir = await runAudit(false, fakeFetch(`${ORIGIN}/`));
    const stayed = loadArtifacts(stayedDir) as unknown as { metadata: object; analysis: { overall: string[] } };
    assert.strictEqual('homeRedirect' in stayed.metadata, false);
    assert.strictEqual(stayed.analysis.overall.includes(HOME_REDIRECT_TITLE), false);
  });

  void it('domain move is noted in the report: SEOData.audit() gives the crawler the new domain before crawling', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-move-audit-'));
    const sitemap = path.join(dir, 'sitemap.xml');
    fs.writeFileSync(sitemap, `<urlset><url><loc>${ORIGIN}/a</loc></url></urlset>`);
    t.mock.method(globalThis, 'fetch', fakeFetch('https://www.brand.co.uk/en/'));
    let aliases: readonly string[] | undefined;
    t.mock.method(AuditOrchestrator, 'analyzePages', (opts: { crawlerEngine: { siteAliases: readonly string[] } }) => {
      aliases = opts.crawlerEngine.siteAliases;
      throw new Error('stop before the browser starts');
    });
    const seo = new SEOData(null, false, false, false, 1, sitemap, { resultsBase: dir });
    await assert.rejects(seo.audit(), /stop before the browser starts/);
    assert.deepStrictEqual(aliases, ['https://www.brand.co.uk']);
    const { metadata, analysis } = loadArtifacts(seo.fileManager.resultsDir) as unknown as {
      metadata: { homeRedirect?: HomeRedirect };
      analysis: { overall: string[] };
    };
    assert.deepStrictEqual(metadata.homeRedirect, { from: ORIGIN, to: 'https://www.brand.co.uk' });
    assert.strictEqual(analysis.overall.filter((x) => x === HOME_REDIRECT_TITLE).length, 1);
  });
});

void describe('pageLinkOrigin', () => {
  const aliases = ['https://brand.co.uk'];

  void it('judges a page on the moved-to domain by its own origin, www or not', () => {
    assert.strictEqual(
      pageLinkOrigin('https://brand.co.uk/about', 'https://brand.com', aliases),
      'https://brand.co.uk',
    );
    assert.strictEqual(
      pageLinkOrigin('https://www.brand.co.uk/about', 'https://brand.com', aliases),
      'https://www.brand.co.uk',
    );
  });

  void it('keeps the audit origin for its own pages and for other sites', () => {
    assert.strictEqual(pageLinkOrigin('https://www.brand.com/a', 'https://brand.com', aliases), 'https://brand.com');
    assert.strictEqual(pageLinkOrigin('https://other.com/a', 'https://brand.com', aliases), 'https://brand.com');
    assert.strictEqual(pageLinkOrigin('https://brand.co.uk/a', 'https://brand.com', []), 'https://brand.com');
  });

  void describe('guarded host', () => {
    const run = async (finalUrl: string, guardedHost: string) => {
      const results: ProgressResults = {} as ProgressResults;
      const findings: string[] = [];
      const opts = { origin: ORIGIN, proceed: false, guardedHost, saveError: (t: string) => void findings.push(t) };
      const out = await followHomeDomainMove(results, opts, fakeFetch(finalUrl));
      return { out, results, findings };
    };

    void it('guarded host: a move to another host is dropped and reported', async () => {
      const { out, results, findings } = await run('https://www.brand.co.uk/', 'brand.com');
      assert.strictEqual(out.move, undefined);
      assert.deepStrictEqual(out.dropped, { to: 'https://www.brand.co.uk', guardedHost: 'brand.com' });
      assert.strictEqual(results.homeRedirect, undefined);
      assert.deepStrictEqual(findings, []);
    });

    void it('guarded host: a refused move reaches metadata and is kept on --proceed', async () => {
      const REFUSED = { to: 'https://www.brand.co.uk', guardedHost: 'brand.com' };
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-refused-run-'));
      const seo = new SEOData(ORIGIN, false, false, false, 1, null, { resultsBase: base });
      const opts = { origin: ORIGIN, proceed: false, guardedHost: 'brand.com', saveError: seo.saveError.bind(seo) };
      await followHomeDomainMove(seo.data, opts, fakeFetch('https://www.brand.co.uk/'));
      const pm = new ProgressManager(seo.fileManager);
      pm.saveProgress(seo.data as unknown as ProgressResults);
      await pm.waitForPendingFlush();
      const runDir = seo.fileManager.resultsDir;

      const { metadata, analysis } = loadArtifacts(runDir) as unknown as {
        metadata: { homeRedirect?: HomeRedirect; homeRedirectRefused?: object };
        analysis: { overall: string[] };
      };
      assert.deepStrictEqual(metadata.homeRedirectRefused, REFUSED);
      assert.strictEqual(metadata.homeRedirect, undefined);
      assert.ok(!analysis.overall.includes(HOME_REDIRECT_TITLE));

      const resumed = new SEOData(ORIGIN, true, false, false, 1, null, { resultsBase: base });
      const restored = await new ProgressManager(resumed.fileManager).loadProgress('brand.com', runDir);
      assert.deepStrictEqual(restored.results.homeRedirectRefused, REFUSED);
      assert.strictEqual(restored.results.homeRedirect, undefined);
    });

    void it('guarded host: a move to the guarded host is kept', async () => {
      const { out, findings } = await run('https://www.brand.co.uk/', 'www.brand.co.uk');
      assert.deepStrictEqual(out.move, { from: ORIGIN, to: 'https://www.brand.co.uk' });
      assert.strictEqual(out.dropped, undefined);
      assert.deepStrictEqual(findings, [HOME_REDIRECT_TITLE]);
    });

    void it('guarded host: matches despite case, trailing dot, port and IDN form', async () => {
      for (const g of ['WWW.Brand.CO.UK.', 'www.brand.co.uk:443', 'https://www.brand.co.uk/']) {
        assert.ok((await run('https://www.brand.co.uk/', g)).out.move, g);
      }
      assert.ok((await run('https://xn--bcher-kva.de/', 'bücher.de')).out.move);
      assert.strictEqual(normalizeHost('Bücher.DE.'), 'xn--bcher-kva.de');
    });

    const resume = async (guardedHost?: string) => {
      const results = { homeRedirect: { from: ORIGIN, to: 'https://x.example' } } as ProgressResults;
      let fetched = 0;
      const fetchImpl = (async () => {
        fetched++;
        return new Response('');
      }) as typeof fetch;
      const opts = { origin: ORIGIN, proceed: true, guardedHost, saveError: () => undefined };
      const out = await followHomeDomainMove(results, opts, fetchImpl);
      return { out, results, fetched };
    };

    void it('resume drops a restored move to an unguarded host', async () => {
      const { out, results, fetched } = await resume('y.example');
      assert.strictEqual(out.move, undefined);
      assert.deepStrictEqual(out.dropped, { to: 'https://x.example', guardedHost: 'y.example' });
      assert.strictEqual(results.homeRedirect, undefined);
      assert.deepStrictEqual(results.homeRedirectRefused, out.dropped);
      assert.strictEqual(fetched, 0);
    });

    void it('resume keeps the restored move without a guarded host', async () => {
      const { out, fetched } = await resume();
      assert.deepStrictEqual(out.move, { from: ORIGIN, to: 'https://x.example' });
      assert.strictEqual(fetched, 0);
    });

    void it('guarded host: www. and apex do not match', async () => {
      assert.ok((await run('https://www.brand.co.uk/', 'brand.co.uk')).out.dropped);
    });
  });
});
