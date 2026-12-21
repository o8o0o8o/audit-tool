import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVitalsThresholds } from '../lib/crawler/page-data-builder';
import { ScoreCalculator } from '../lib/scoring/score-calculator';
import type { PageInfo } from '../lib/types';

const URL = 'https://a.test/page';

function findings(vitals: Record<string, unknown>, raw: { TTFB: number; FCP: number; LCP: number }): string[] {
  const messages: string[] = [];
  const pageData = { url: URL, vitals } as PageInfo;
  checkVitalsThresholds(pageData, URL, raw.TTFB, raw.FCP, raw.LCP, 0, (message) => messages.push(message));
  return messages;
}

const RAW = { TTFB: 1500, FCP: 2300, LCP: 3000 };

void test('redirect-vitals-threshold: a page slow only because of its redirect gets no TTFB/FCP/LCP finding', () => {
  const own = { redirectTime: 1200, ownTTFB: 300, ownFCP: 1100, ownLCP: 1800 };
  assert.deepEqual(findings(own, RAW), []);
});

void test('redirect-vitals-threshold: a page without own values is judged on raw values as before', () => {
  assert.deepEqual(findings({}, RAW), [
    'Some pages have TTFB more than 800ms',
    'Some pages have FCP more than 1800ms',
    'Some pages have LCP more than 2500ms',
  ]);
});

void test('redirect-vitals-threshold: a page slow on its own still gets the finding', () => {
  const own = { redirectTime: 200, ownTTFB: 1300, ownFCP: 2100, ownLCP: 2800 };
  assert.equal(findings(own, RAW).length, 3);
});

void test('redirect-vitals-threshold: the Performance score uses the page own time', () => {
  const page = (vitals: Record<string, unknown>) =>
    ({ url: URL, status: 200, TTFB: 1500, FCP: 2300, LCP: 3000, CLS: 0, TBT: 0, vitals }) as PageInfo;
  const performance = (vitals: Record<string, unknown>) =>
    ScoreCalculator.calculateCategoryScores({ bySeverity: {}, details: {} }, { [URL]: page(vitals) }).performance ?? 0;
  const plain = performance({});
  const redirected = performance({ redirectTime: 1200, ownTTFB: 300, ownFCP: 1100, ownLCP: 1800 });
  assert.ok(redirected > plain, `${redirected} > ${plain}`);
});
