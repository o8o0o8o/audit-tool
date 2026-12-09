/**
 * The crawl loop against a local server in a real Chromium: pages are not passed over, lost or
 * counted twice when pages fail, the browser dies or a page moves on by itself.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type LaunchOptions } from 'playwright';
import { CrawlerEngine } from '../lib/crawler/crawler-engine';
import type { CrawlResults } from '../lib/crawler/crawler-types';
import { CRAWL_SETTINGS, CPU_CONDITIONS, NETWORK_CONDITIONS, THRESHOLDS } from '../lib/constants';
import { normalizeUrlForComparison } from '../lib/utils';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const html = (body: string, title = 'A page title that is long enough') =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body>${body}</body></html>`;

async function serve(t: TestContext, handler: Handler): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A port on 127.0.0.1 nothing listens on: loading it fails at once with connection refused. */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Sets crawl settings for one test (the shared object is restored afterwards). */
function settings(t: TestContext, values: Partial<Record<keyof typeof CRAWL_SETTINGS, number>>): void {
  const target = CRAWL_SETTINGS as unknown as Record<string, number>;
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, target[k]]));
  Object.assign(target, values);
  t.after(() => Object.assign(target, before));
}

function quiet(t: TestContext): void {
  for (const method of ['log', 'warn', 'error', 'debug'] as const) t.mock.method(console, method, () => {});
}

/** Records every browser the crawler launches; `crash()` makes the newest one crash. */
function trackBrowsers(t: TestContext) {
  const launched: Browser[] = [];
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, 'launch', async (options?: LaunchOptions) => {
    const browser = await launch(options);
    launched.push(browser);
    return browser;
  });
  const crash = () => {
    const browser = launched[launched.length - 1];
    void browser
      .newBrowserCDPSession()
      .then((cdp) => cdp.send('Browser.crash'))
      .catch(() => undefined);
  };
  return { launched, crash };
}

function crawler(origin: string, concurrency = 3) {
  const findings: string[] = [];
  const results: CrawlResults = {
    pageData: {
      pages: {},
      processedPages: new Set(),
      totalWithoutError: 0,
      totalWithError: 0,
      byError: {},
      attempts: {},
    },
  };
  const engine = new CrawlerEngine(
    {
      origin,
      concurrency,
      saveHtml: false,
      screenshots: false,
      perf: false,
      verbose: false,
      cruxApiKey: null,
      networkConditions: NETWORK_CONDITIONS,
      cpuConditions: CPU_CONDITIONS,
      config: {},
      agentic: false,
      visual: false,
    },
    {
      saveError: (message: string) => void findings.push(message),
      saveData: () => {},
      saveAttempt: (url: string) => {
        results.pageData.attempts[url] = (results.pageData.attempts[url] ?? 0) + 1;
      },
      checkAttempts: (url: string) => {
        if (results.pageData.attempts[url] >= THRESHOLDS.RETRY_ATTEMPTS) results.pageData.processedPages.add(url);
      },
    },
  );
  const crawl = (urls: string[]) =>
    engine.crawlPages({
      pagesToCrawl: [...urls],
      collectedURLs: new Set(),
      uniquePages: new Set(urls),
      crawlFrontierKeys: new Set(urls.map((u) => normalizeUrlForComparison(u))),
      addMissing: false,
      results,
      incomingLinksTracking: new Map(),
      sitemapUrls: Object.fromEntries(urls.map((u) => [u, { loc: u }])) as never,
    });
  return { engine, results, findings, crawl };
}

void describe('crawl loop', { timeout: 120_000 }, () => {
  void it('an open circuit breaker delays the crawl but passes over no URL', async (t) => {
    quiet(t);
    settings(t, {
      CIRCUIT_BREAKER_COOLDOWN_MS: 300,
      BACKOFF_BASE_DELAY_MS: 1,
      BACKOFF_MAX_DELAY_MS: 1,
      RETRY_DELAY_BASE_MS: 1,
    });
    const origin = await serve(t, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html('<p>ok</p>'));
    });
    const dead = await closedPort();
    // Ten failures in a row open the circuit; the pages after them must all still be loaded.
    const failing = Array.from(
      { length: CRAWL_SETTINGS.CIRCUIT_BREAKER_THRESHOLD },
      (_, i) => `http://127.0.0.1:${dead}/f${i}`,
    );
    const good = Array.from({ length: 12 }, (_, i) => `${origin}/p${i}`);
    const { results, crawl } = crawler(origin, 5);
    await crawl([...failing, ...good]);

    const notLoaded = good.filter((u) => results.pageData.pages[u]?.status !== 200);
    assert.deepEqual(notLoaded, [], 'every page after the open circuit was loaded');
    assert.equal(results.pageData.totalWithoutError, good.length);
  });

  void it('the browser crashing mid-crawl: a new one loads the lost pages, nothing is recorded as failed', async (t) => {
    quiet(t);
    const browsers = trackBrowsers(t);
    let crashed = false;
    const origin = await serve(t, (req, res) => {
      if (req.url === '/crash' && !crashed) {
        crashed = true;
        browsers.crash();
        return; // never answered: the page is in flight when the browser dies
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html(`<p>${req.url}</p>`));
    });
    const urls = ['/a', '/crash', '/b', '/c', '/d', '/e', '/f'].map((p) => `${origin}${p}`);
    const { results, crawl } = crawler(origin, 3);
    const { failedPages } = await crawl(urls);

    assert.equal(browsers.launched.length, 2, 'one new browser');
    assert.deepEqual(
      urls.filter((u) => results.pageData.pages[u]?.status !== 200),
      [],
      'every page was loaded, the ones in flight at the crash too',
    );
    assert.deepEqual(failedPages, []);
    assert.equal(results.pageData.totalWithError, 0);
    assert.deepEqual(results.pageData.byError, {});
    assert.equal(results.pageData.totalWithoutError, urls.length);
  });

  void it('a browser that keeps crashing fails the crawl after a bounded number of new browsers', async (t) => {
    quiet(t);
    const browsers = trackBrowsers(t);
    const origin = await serve(t, (req, res) => {
      if (req.url === '/crash') return void browsers.crash();
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html('<p>ok</p>'));
    });
    const { results, crawl } = crawler(origin, 2);
    await assert.rejects(crawl([`${origin}/a`, `${origin}/crash`, `${origin}/b`]), /browser closed unexpectedly/);
    assert.equal(browsers.launched.length, CRAWL_SETTINGS.MAX_BROWSER_RELAUNCHES + 1);
    assert.equal(results.pageData.processedPages.has(`${origin}/crash`), false, 'left for the resume');
    assert.equal(results.pageData.totalWithError, 0, 'the crashes are not recorded as page failures');
  });
});
