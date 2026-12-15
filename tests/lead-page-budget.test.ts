/**
 * A lead scan's page budget counts every page load it starts: a load that fails and its retry count
 * as much as one that works, so a site that fails pages does not get more than `cap` loads.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type BrowserContextOptions, type LaunchOptions } from 'playwright';
import { CPU_CONDITIONS, NETWORK_CONDITIONS } from '../lib/constants';
import { CrawlerEngine } from '../lib/crawler/crawler-engine';
import { NavigationBudget, stopAtPageBudget } from '../lib/crawler/page-cap';
import type { CrawlResults } from '../lib/crawler/crawler-types';
import { tagProbePageLoads } from '../lib/analyzers/site-checks/tag-behavior-probe';

const ORIGIN = 'https://lead.test';

void describe('lead scan page budget', () => {
  void it('NavigationBudget refuses a load past the cap and keeps loads made outside it apart', () => {
    const budget = new NavigationBudget(2);
    assert.equal(budget.take(), true);
    assert.equal(budget.take(), true);
    assert.equal(budget.take(), false);
    assert.equal(budget.used, 2);
    assert.equal(budget.remaining, 0);
    budget.record();
    assert.equal(budget.extra, 1);
    const none = new NavigationBudget(null);
    for (let i = 0; i < 100; i++) assert.equal(none.take(), true);
    assert.equal(none.remaining, Infinity);
  });

  void it('the crawl stops when the loads are used up, even with few pages recorded', () => {
    const pageData = { processedPages: new Set(['a']), urlsLeftUnloaded: 0 };
    assert.equal(
      stopAtPageBudget(pageData, ['b', 'c'], 25, () => false, 3),
      false,
    );
    assert.equal(
      stopAtPageBudget(pageData, ['b', 'c'], 25, () => false, 0),
      true,
    );
    assert.equal(pageData.urlsLeftUnloaded, 2);
  });

  void it('the count is kept in the checkpoint state and continues after a restart', () => {
    const state: { pageLoadsStarted?: number } = {};
    const first = new NavigationBudget(3);
    first.track(state);
    first.take();
    first.take();
    assert.equal(state.pageLoadsStarted, 2);
    const resumed = new NavigationBudget(3);
    resumed.track(state);
    assert.equal(resumed.remaining, 1);
    assert.equal(resumed.take(), true);
    assert.equal(resumed.take(), false);
    assert.equal(state.pageLoadsStarted, 3);
  });

  void it("counts the tag-behaviour probe's homepage load, and the link's page when the click was a full load", () => {
    assert.equal(tagProbePageLoads([]), 0);
    assert.equal(tagProbePageLoads([{ id: 'spa-pageview', note: 'no GA4 hits on the homepage' }]), 1);
    assert.equal(tagProbePageLoads([{ id: 'spa-pageview', note: 'link caused a full page load' }]), 2);
  });

  void it('a failed page load and its retry are counted against the cap, and evidence pages are not loaded again', async (t) => {
    // Nothing leaves the machine: the CrUX lookup and any other fetch are refused.
    t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('no network in this test')));
    const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-budget-'));
    const documents: string[] = [];
    const launch = chromium.launch.bind(chromium);
    t.mock.method(chromium, 'launch', async (options?: LaunchOptions) => {
      const browser = await launch(options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (contextOptions?: BrowserContextOptions) => {
        const context = await newContext(contextOptions);
        await context.route('**/*', (route) => {
          const url = route.request().url();
          if (route.request().resourceType() !== 'document') return route.fulfill({ status: 404, body: '' });
          documents.push(url);
          if (url === `${ORIGIN}/a`) return route.abort('connectionrefused');
          return route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<html><head><title>Page ${url}</title></head><body><h1>Page</h1><p>Text.</p></body></html>`,
          });
        });
        return context;
      };
      return browser;
    });

    const engine = new CrawlerEngine(
      {
        concurrency: 1,
        saveHtml: false,
        screenshots: false,
        perf: false,
        origin: ORIGIN,
        networkConditions: NETWORK_CONDITIONS,
        cpuConditions: CPU_CONDITIONS,
        verbose: false,
        cruxApiKey: null,
        lead: true,
        maxPages: 2,
        evidenceDir,
        evidenceCap: 5,
        config: {},
      },
      {
        saveError: () => undefined,
        saveData: () => undefined,
        checkAttempts: () => undefined,
        saveAttempt: () => undefined,
      },
    );
    const results = {
      pageData: {
        pages: {},
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
    } as CrawlResults;
    const pages = [`${ORIGIN}/a`, `${ORIGIN}/b`, `${ORIGIN}/c`];
    await engine.crawlPages({
      pagesToCrawl: pages,
      collectedURLs: new Set(),
      uniquePages: new Set(pages),
      crawlFrontierKeys: new Set(),
      addMissing: false,
      results,
      incomingLinksTracking: new Map(),
      sitemapUrls: {},
    });

    assert.deepEqual(documents, [`${ORIGIN}/a`, `${ORIGIN}/b`], 'the failed load used one of the two; no retry, no /c');
    assert.equal(engine.navigations.crawl, 2);
    assert.equal(engine.navigations.remaining, 0);
    assert.deepEqual([...results.pageData.processedPages], [`${ORIGIN}/b`]);
    assert.equal(results.pageData.urlsLeftUnloaded, 1);
    // The JS-disabled reload is a second load of an evidence page: not made in a lead scan.
    const files = fs.readdirSync(evidenceDir, { recursive: true }).map(String);
    assert.ok(
      files.some((f) => f.endsWith('screenshot.mobile.png')),
      'evidence was captured',
    );
    assert.equal(
      files.some((f) => f.endsWith('screenshot.nojs.png')),
      false,
    );
  });

  void it('a wait-and-retry after HTTP 429 past the budget leaves the page unloaded, not failed', async (t) => {
    t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('no network in this test')));
    const documents: string[] = [];
    const launch = chromium.launch.bind(chromium);
    t.mock.method(chromium, 'launch', async (options?: LaunchOptions) => {
      const browser = await launch(options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (contextOptions?: BrowserContextOptions) => {
        const context = await newContext(contextOptions);
        await context.route('**/*', (route) => {
          if (route.request().resourceType() !== 'document') return route.fulfill({ status: 404, body: '' });
          documents.push(route.request().url());
          return route.fulfill({ status: 429, headers: { 'retry-after': '0.01' }, body: 'slow down' });
        });
        return context;
      };
      return browser;
    });
    const engine = new CrawlerEngine(
      {
        concurrency: 1,
        saveHtml: false,
        screenshots: false,
        perf: false,
        origin: ORIGIN,
        networkConditions: NETWORK_CONDITIONS,
        cpuConditions: CPU_CONDITIONS,
        verbose: false,
        cruxApiKey: null,
        lead: true,
        maxPages: 1,
        config: {},
      },
      {
        saveError: () => undefined,
        saveData: () => undefined,
        checkAttempts: () => undefined,
        saveAttempt: () => undefined,
      },
    );
    const results = {
      pageData: {
        pages: {},
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
    } as CrawlResults;
    await engine.crawlPages({
      pagesToCrawl: [`${ORIGIN}/`],
      collectedURLs: new Set(),
      uniquePages: new Set([`${ORIGIN}/`]),
      crawlFrontierKeys: new Set(),
      addMissing: false,
      results,
      incomingLinksTracking: new Map(),
      sitemapUrls: {},
    });
    assert.deepEqual(documents, [`${ORIGIN}/`], 'the retry was not made');
    assert.equal(results.pageData.totalWithError, 0);
    assert.deepEqual(results.pageData.byError, {});
    assert.deepEqual(results.pageData.attempts, {});
    assert.equal(results.pageData.urlsLeftUnloaded, 1);
    assert.equal(results.pageData.pageLoadsStarted, 1);
  });

  void it('a page that failed and is then stopped by the budget on retry counts as unloaded, not as failed', async (t) => {
    t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('no network in this test')));
    const documents: string[] = [];
    const launch = chromium.launch.bind(chromium);
    t.mock.method(chromium, 'launch', async (options?: LaunchOptions) => {
      const browser = await launch(options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (contextOptions?: BrowserContextOptions) => {
        const context = await newContext(contextOptions);
        await context.route('**/*', (route) => {
          if (route.request().resourceType() !== 'document') return route.fulfill({ status: 404, body: '' });
          documents.push(route.request().url());
          if (documents.length === 1) return route.abort('connectionrefused');
          return route.fulfill({ status: 429, headers: { 'retry-after': '0.01' }, body: 'slow down' });
        });
        return context;
      };
      return browser;
    });
    const engine = new CrawlerEngine(
      {
        concurrency: 1,
        saveHtml: false,
        screenshots: false,
        perf: false,
        origin: ORIGIN,
        networkConditions: NETWORK_CONDITIONS,
        cpuConditions: CPU_CONDITIONS,
        verbose: false,
        cruxApiKey: null,
        lead: true,
        maxPages: 2,
        config: {},
      },
      {
        saveError: () => undefined,
        saveData: () => undefined,
        checkAttempts: () => undefined,
        saveAttempt: () => undefined,
      },
    );
    const results = {
      pageData: {
        pages: {},
        processedPages: new Set<string>(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
      },
    } as CrawlResults;
    await engine.crawlPages({
      pagesToCrawl: [`${ORIGIN}/`],
      collectedURLs: new Set(),
      uniquePages: new Set([`${ORIGIN}/`]),
      crawlFrontierKeys: new Set(),
      addMissing: false,
      results,
      incomingLinksTracking: new Map(),
      sitemapUrls: {},
    });
    assert.equal(documents.length, 2, 'the failed load and one retry; the 429 back-off past the cap is not made');
    assert.equal(results.pageData.totalWithError, 0);
    const listed = Object.values(results.pageData.byError).filter(Array.isArray).flat();
    assert.deepEqual(listed, [], 'no error category still lists the page');
    assert.equal(results.pageData.urlsLeftUnloaded, 1);
  });

  void it('the site search runs only when the page budget allows one more load, and always without a budget', async () => {
    const { InteractionProbe } = await import('../lib/analyzers/visual/interaction-probe');
    const url = `${ORIGIN}/`;
    const html = `<!doctype html><html><body><header><nav><a href="/catalog">Catalog</a></nav></header>
      <h1>Garden furniture</h1><form action="/find"><input type="search" name="q" aria-label="Search"></form>
      </body></html>`;
    const browser = await chromium.launch();
    try {
      const searched = async (mayLoad?: () => boolean) => {
        const context = await browser.newContext({ viewport: { width: 414, height: 896 } });
        await context.addInitScript({ content: 'window.__name = window.__name || function (f) { return f; };' });
        const page = await context.newPage();
        await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: html }));
        await page.goto(url);
        const data = await InteractionProbe.run(page as never, url, undefined, [], mayLoad);
        await context.close();
        return data.probed.some((p) => p.kind === 'search');
      };
      assert.equal(await searched(() => false), false, 'budget used up: no search');
      assert.equal(await searched(() => true), true, 'budget left: search runs');
      assert.equal(await searched(), true, 'no budget (full audit): search runs');
    } finally {
      await browser.close();
    }
  });
});
