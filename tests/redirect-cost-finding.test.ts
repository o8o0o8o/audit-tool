import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RedirectChainAnalyzer } from '../lib/analyzers/performance/redirect-chain-analyzer';
import { SEVERITY } from '../lib/constants';
import type { PageInfo } from '../lib/types';

const COST = 'Redirects delay the page';

function analyze(chain: PageInfo['redirectChain'], vitals?: Record<string, unknown>) {
  const url = chain?.[0]?.url ?? 'https://a.test/';
  return RedirectChainAnalyzer.analyze({ url, redirectChain: chain, vitals } as PageInfo, url);
}

const costOf = (res: ReturnType<typeof analyze>) => res.issues.find((i) => i.message === COST);

void test('redirect-cost-finding: a slow cross-domain redirect is HIGH and names the hosts and time', () => {
  const res = analyze(
    [
      { url: 'https://a.test/', status: 301 },
      { url: 'https://b.test/', status: 200 },
    ],
    { redirectTime: 1200 },
  );
  assert.equal(res.info.totalRedirectTime, 1200);
  const cost = costOf(res);
  assert.equal(cost?.severity, SEVERITY.HIGH);
  assert.match(cost?.detail ?? '', /1 redirect hop \(a\.test → b\.test\) took 1200ms/);
});

void test('redirect-cost-finding: a slow same-domain chain of 2+ hops is HIGH, from hop timings when vitals lack it', () => {
  const res = analyze([
    { url: 'http://a.test/x', status: 301, timing: 500 },
    { url: 'https://www.a.test/x', status: 301, timing: 450 },
    { url: 'https://www.a.test/x/', status: 200 },
  ]);
  assert.equal(res.info.totalRedirectTime, 950);
  assert.equal(costOf(res)?.severity, SEVERITY.HIGH);
});

void test('redirect-cost-finding: a fast cross-domain redirect is MEDIUM; apex and www. are one domain', () => {
  const cross = analyze(
    [
      { url: 'https://a.test/', status: 301 },
      { url: 'https://b.test/', status: 200 },
    ],
    { redirectTime: 120 },
  );
  assert.equal(costOf(cross)?.severity, SEVERITY.MEDIUM);
  const www = analyze(
    [
      { url: 'https://a.test/', status: 301 },
      { url: 'https://www.a.test/', status: 200 },
    ],
    { redirectTime: 120 },
  );
  assert.equal(costOf(www), undefined);
});

void test('redirect-cost-finding: without any timing a cross-domain redirect makes no time claim', () => {
  const cost = costOf(
    analyze([
      { url: 'https://a.test/', status: 301 },
      { url: 'https://b.test/', status: 200 },
    ]),
  );
  assert.equal(cost?.severity, SEVERITY.MEDIUM);
  assert.doesNotMatch(cost?.detail ?? '', /took/);
});

void test('redirect-cost-finding: a redirect loop stays a loop finding', () => {
  const res = analyze([
    { url: 'https://a.test/x', status: 302 },
    { url: 'https://a.test/y', status: 302 },
    { url: 'https://a.test/x', status: 302 },
    { url: 'https://a.test/z', status: 200 },
  ]);
  assert.ok(res.issues.some((i) => i.message === 'Redirect loop detected'));
  assert.equal(costOf(res), undefined);
});
