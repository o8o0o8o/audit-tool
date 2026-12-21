import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVitalsThresholds } from '../lib/crawler/page-data-builder';
import { VitalsCollector, splitRedirectFromSubParts } from '../lib/crawler/vitals-collector';
import { getPerformanceStats } from '../lib/reports/sections/performance-stats';
import type { PageInfo, ReportSectionData } from '../lib/types';

const URL = 'https://a.test/old';
const RAW = { TTFB: 1500, FCP: 1900, LCP: 4000 };
const REDIRECT = 1200;

function redirectedPage(): PageInfo {
  const subParts = splitRedirectFromSubParts(
    { ttfb: 1500, resourceDelay: 300, resourceLoad: 1700, renderDelay: 500 },
    REDIRECT,
  );
  return {
    url: URL,
    status: 200,
    statusCode: 200,
    ...RAW,
    CLS: 0,
    vitals: {
      redirectTime: REDIRECT,
      ownTTFB: 300,
      ownFCP: 700,
      ownLCP: 2800,
      lcpAnalysis: VitalsCollector.analyzeLCPSubParts(subParts, RAW.LCP),
    },
  } as PageInfo;
}

void test('redirect-report-section: the LCP breakdown names the redirect part and its time', () => {
  const details: string[] = [];
  checkVitalsThresholds(redirectedPage(), URL, RAW.TTFB, RAW.FCP, RAW.LCP, 0, (message, detail) => {
    if (message.startsWith('LCP bottleneck')) details.push(detail);
  });
  assert.equal(details.length, 1);
  assert.match(details[0], /LCP breakdown: Redirect 30% \(1200ms\), TTFB 8%/);
});

void test('redirect-report-section: the page row of the performance section shows the redirect time', () => {
  const page = redirectedPage();
  const html = getPerformanceStats({
    jsonData: { pageData: { pages: { [URL]: page } } },
    pages: [page],
    pageData: { pages: {} },
  } as unknown as ReportSectionData);
  assert.match(html, /1500ms<div[^>]*>Redirect 1200ms<\/div>/);
});
