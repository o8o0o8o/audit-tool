import { test } from 'node:test';
import assert from 'node:assert/strict';
import { optimizePageDataMemory, processRedirects, redirectVitals } from '../lib/crawler/page-data-builder';
import type { PageInfo } from '../lib/types';

const URL = 'https://a.test/old';
const CHAIN = [
  { url: URL, status: 301, timing: 700 },
  { url: 'https://b.test/new', status: 302, timing: 500 },
  { url: 'https://b.test/final', status: 200 },
];

function redirectedPage(): PageInfo {
  const pageData = { url: URL } as PageInfo;
  processRedirects(pageData, CHAIN, URL, () => {});
  pageData.TTFB = 1500;
  pageData.LCP = 2600;
  pageData.vitals = {
    lcpElement: 'img',
    ...redirectVitals({ redirectTime: 1200, redirectTimeSource: 'hops', ownTTFB: 300, ownFCP: 500, ownLCP: 1400 }),
  };
  return pageData;
}

void test('redirect-strip: a redirected page keeps its redirect time and own values next to the raw ones', () => {
  const pageData = redirectedPage();
  assert.equal(pageData.TTFB, 1500);
  assert.equal(pageData.LCP, 2600);
  assert.equal(pageData.vitals?.redirectTime, 1200);
  assert.equal(pageData.vitals?.redirectTimeSource, 'hops');
  assert.equal(pageData.vitals?.ownTTFB, 300);
  assert.equal(pageData.vitals?.ownLCP, 1400);
});

void test('redirect-strip: the checkpoint strip keeps hop timing and the redirect split', () => {
  const pageData = redirectedPage();
  optimizePageDataMemory(pageData);
  assert.deepEqual(pageData.redirectChain, CHAIN);
  assert.equal(pageData.vitals?.redirectTime, 1200);
  assert.equal(pageData.vitals?.ownTTFB, 300);
});

void test('redirect-strip: a page without redirect time gets no own values', () => {
  assert.deepEqual(redirectVitals({ redirectTime: 0, ownTTFB: 300, ownFCP: 500, ownLCP: 1400 }), {});
});
