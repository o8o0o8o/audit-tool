import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'node-html-parser';
import { runAnalyzers } from '../lib/crawler/analyzer-runner';
import type { ChromePage, PageInfo } from '../lib/types';
import type { CrawlerInternalOptions } from '../lib/crawler/crawler-types';

function rejected(): Promise<never> {
  const promise = Promise.reject(new Error('no browser in unit tests'));
  promise.catch(() => undefined);
  return promise;
}

// Every page method rejects, and pageData is a fresh { url } as the crawler passes it.
const chromePage = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : rejected) }) as ChromePage;

void describe('www/non-www check in a real crawl', () => {
  void it('www canonical on the other host is reported in a real crawl', async (t) => {
    // The stub page makes every browser analyzer fail, and runAnalyzers logs each failure.
    t.mock.method(console, 'log', () => {});
    const url = 'https://www.s.com/a/';
    const html = '<html><head><link rel="canonical" href="https://s.com/a/"></head><body></body></html>';
    const reported: string[] = [];
    const options = { verbose: false, origin: 'https://s.com' } as CrawlerInternalOptions;
    await runAnalyzers(chromePage, parse(html) as never, url, { url } as PageInfo, html, {}, null, options, (m) =>
      reported.push(m),
    );
    assert.ok(reported.includes('www/non-www inconsistency detected'), reported.join('\n'));
  });
});
