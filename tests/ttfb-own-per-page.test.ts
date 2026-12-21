import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionTimingAnalyzer, ownTtfbOf } from '../lib/analyzers/performance/connection-timing-analyzer';
import type { ChromePage, PageInfo } from '../lib/types';

const URL = 'https://x.test/a';

async function reported(pageData: Partial<PageInfo>) {
  const queue: unknown[] = [{ dns: 0, tcp: 0, tls: 0, ttfb: 900, download: 0, total: 900, protocol: 'h2' }, []];
  const page = { evaluate: async () => queue.shift() } as unknown as ChromePage;
  const { issues } = await ConnectionTimingAnalyzer.analyze(page, [], URL, ownTtfbOf(pageData as PageInfo));
  return issues.some((i) => i.message === 'Slow server response time (TTFB)');
}

void test('ttfb-own-per-page: a redirected page is skipped only when its own TTFB was reported', async () => {
  assert.equal(await reported({ TTFB: 1200, vitals: { ownTTFB: 700 } }), true);
  assert.equal(await reported({ TTFB: 1200, vitals: { ownTTFB: 900 } }), false);
});

void test('ttfb-own-per-page: without own TTFB the raw TTFB decides', async () => {
  assert.equal(await reported({ TTFB: 700 }), true);
  assert.equal(await reported({ TTFB: 1200 }), false);
});
