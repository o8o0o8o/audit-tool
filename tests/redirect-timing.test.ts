import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRedirectTiming, splitRedirectFromSubParts } from '../lib/crawler/vitals-collector';
import type { NavTiming } from '../lib/crawler/vitals-collector';

const RAW = { TTFB: 1500, FCP: 1900, LCP: 2600 };
const NO_REDIRECT: NavTiming = { startTime: 0, fetchStart: 2, redirectStart: 0, redirectEnd: 0, workerStart: 0 };

void test('redirect-timing: a same-origin redirect is read from redirectStart/End', () => {
  const nav = { ...NO_REDIRECT, redirectStart: 5, redirectEnd: 1205, fetchStart: 1206 };
  assert.deepEqual(computeRedirectTiming(nav, RAW, { sawRedirect: true }), {
    redirectTime: 1200,
    redirectTimeSource: 'nav',
    ownTTFB: 300,
    ownFCP: 700,
    ownLCP: 1400,
  });
});

void test('redirect-timing: a cross-origin redirect seen by the crawl is the fetchStart lag less the epsilon', () => {
  const nav = { ...NO_REDIRECT, fetchStart: 910 };
  const timing = computeRedirectTiming(nav, RAW, { sawRedirect: true });
  assert.equal(timing.redirectTime, 900);
  assert.equal(timing.redirectTimeSource, 'estimate');
  assert.equal(timing.ownTTFB, 600);
});

void test('redirect-timing: hop timings come before the estimate when every hop has one', () => {
  const nav = { ...NO_REDIRECT, fetchStart: 910 };
  assert.equal(computeRedirectTiming(nav, RAW, { sawRedirect: true, hopTimings: [400, 300] }).redirectTime, 700);
  assert.equal(computeRedirectTiming(nav, RAW, { sawRedirect: true, hopTimings: [400, null] }).redirectTime, 900);
});

void test('redirect-timing: a fetchStart lag without a redirect in the crawl is not a redirect', () => {
  const timing = computeRedirectTiming({ ...NO_REDIRECT, fetchStart: 900 }, RAW, { sawRedirect: false });
  assert.deepEqual(timing, { redirectTime: 0, ownTTFB: 1500, ownFCP: 1900, ownLCP: 2600 });
});

void test('redirect-timing: a lag under the epsilon is 0', () => {
  assert.equal(computeRedirectTiming({ ...NO_REDIRECT, fetchStart: 8 }, RAW, { sawRedirect: true }).redirectTime, 0);
});

void test('redirect-timing: service-worker boot after workerStart is not counted', () => {
  const nav = { ...NO_REDIRECT, workerStart: 510, fetchStart: 900 };
  assert.equal(computeRedirectTiming(nav, RAW, { sawRedirect: true }).redirectTime, 500);
});

void test('redirect-timing: own values never go below 0', () => {
  const nav = { ...NO_REDIRECT, redirectStart: 1, redirectEnd: 3001 };
  assert.equal(computeRedirectTiming(nav, RAW, { sawRedirect: true }).ownTTFB, 0);
});

void test('redirect-timing: the LCP ttfb part gives its redirect share to a redirect part', () => {
  const parts = { ttfb: 1500, resourceDelay: 100, resourceLoad: 600, renderDelay: 400 };
  assert.deepEqual(splitRedirectFromSubParts(parts, 1200), { ...parts, redirect: 1200, ttfb: 300 });
  assert.equal(splitRedirectFromSubParts(parts, 0), parts);
});
