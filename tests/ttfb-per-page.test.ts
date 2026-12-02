import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionTimingAnalyzer } from '../lib/analyzers/performance/connection-timing-analyzer';
import { SEVERITY } from '../lib/constants';
import type { ChromePage } from '../lib/types';

const URL = 'https://x.test/a';

async function ttfbIssues(navTtfb: number, vitalsTtfb?: number) {
  const queue: unknown[] = [
    { dns: 0, tcp: 0, tls: 0, ttfb: navTtfb, download: 0, total: navTtfb, protocol: 'h2' },
    [],
  ];
  const page = { evaluate: async () => queue.shift() } as unknown as ChromePage;
  const { issues } = await ConnectionTimingAnalyzer.analyze(page, [], URL, vitalsTtfb);
  return issues.filter((i) => i.message === 'Slow server response time (TTFB)').map((i) => i.severity);
}

void test('ttfb-per-page: nav-timing TTFB is reported unless the vitals check already reported the page', async () => {
  assert.deepEqual(await ttfbIssues(1500), [SEVERITY.HIGH]);
  assert.deepEqual(await ttfbIssues(700), [SEVERITY.MEDIUM]);
  assert.deepEqual(await ttfbIssues(1500, 1500), []);
  assert.deepEqual(await ttfbIssues(900, 700), [SEVERITY.MEDIUM]);
  assert.deepEqual(await ttfbIssues(500), []);
});
