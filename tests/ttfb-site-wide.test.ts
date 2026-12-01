import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionTimingAnalyzer } from '../lib/analyzers/performance/connection-timing-analyzer';
import type { PageInfo } from '../lib/types';

function site(vitalsOnSlowPages: number[]): Record<string, PageInfo> {
  const pages: Record<string, PageInfo> = {};
  for (let i = 0; i < 10; i++) {
    const slow = i < 4;
    pages[`https://x.test/${i}`] = {
      TTFB: vitalsOnSlowPages.includes(i) ? 900 : undefined,
      timingData: { document: { ttfb: slow ? 900 : 200 }, uniqueOrigins: [] },
    } as unknown as PageInfo;
  }
  return pages;
}

const listed = (pages: Record<string, PageInfo>) =>
  ConnectionTimingAnalyzer.analyzeSiteWide(pages)
    .issues.filter((i) => i.message === 'Slow server response (TTFB)')
    .map((i) => i.detail?.match(/href="([^"]+)"/)?.[1]);

void test('ttfb-site-wide: pages the vitals check reported count toward the share but are not listed', () => {
  assert.deepEqual(listed(site([0, 1])), ['https://x.test/2', 'https://x.test/3']);
  assert.deepEqual(listed(site([0, 1, 2, 3])), []);
});
