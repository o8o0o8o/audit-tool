import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionTimingAnalyzer } from '../lib/analyzers/performance/connection-timing-analyzer';
import type { PageInfo } from '../lib/types';

const SLOW = 'https://x.test/slow';

function site(slowPage: Partial<PageInfo>): Record<string, PageInfo> {
  const pages: Record<string, PageInfo> = {
    [SLOW]: { ...slowPage, timingData: { document: { ttfb: 900 }, uniqueOrigins: [] } } as unknown as PageInfo,
  };
  pages['https://x.test/fast'] = { timingData: { document: { ttfb: 200 }, uniqueOrigins: [] } } as unknown as PageInfo;
  return pages;
}

const listed = (pages: Record<string, PageInfo>) =>
  ConnectionTimingAnalyzer.analyzeSiteWide(pages)
    .issues.filter((i) => i.message === 'Slow server response (TTFB)')
    .map((i) => i.detail?.match(/href="([^"]+)"/)?.[1]);

void test('ttfb-own-site-wide: a redirected page is listed when its own TTFB was not reported', () => {
  assert.deepEqual(listed(site({ TTFB: 1200, vitals: { ownTTFB: 700 } })), [SLOW]);
  assert.deepEqual(listed(site({ TTFB: 1200, vitals: { ownTTFB: 900 } })), []);
});

void test('ttfb-own-site-wide: without own TTFB the raw TTFB decides', () => {
  assert.deepEqual(listed(site({ TTFB: 700 })), [SLOW]);
  assert.deepEqual(listed(site({ TTFB: 1200 })), []);
});
