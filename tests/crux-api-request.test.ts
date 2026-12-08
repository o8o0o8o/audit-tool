import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { CrUXAPI } from '../lib/crawler/crux-api';

const realRequest = https.request;
const realGet = https.get;

type Scenario = { kind: 'response'; status: number; body: string } | { kind: 'error' } | { kind: 'timeout' };

interface Sent {
  url: string;
  options: { method?: string; headers?: Record<string, unknown>; timeout?: number };
  written: string;
  destroyed: boolean;
}

let scenarios: { crux: Scenario; psi: Scenario };
let sent: Sent[];
let errors: string[];
const realConsoleError = console.error;

function fakeRequest(url: string, options: Sent['options'], onResponse: (res: EventEmitter) => void) {
  const record: Sent = { url, options, written: '', destroyed: false };
  sent.push(record);
  const req = new EventEmitter() as EventEmitter & { write(s: string): void; end(): void; destroy(): void };
  req.write = (s) => {
    record.written += s;
  };
  req.destroy = () => {
    record.destroyed = true;
  };
  req.end = () => {
    const scenario = url.includes('chromeuxreport') ? scenarios.crux : scenarios.psi;
    setImmediate(() => {
      if (scenario.kind === 'error') {
        req.emit('error', new Error('boom'));
        return;
      }
      if (scenario.kind === 'timeout') {
        req.emit('timeout');
        return;
      }
      const res = Object.assign(new EventEmitter(), { statusCode: scenario.status });
      onResponse(res);
      res.emit('data', scenario.body);
      res.emit('end');
    });
  };
  return req;
}

function fakeGet(url: string, options: Sent['options'], onResponse: (res: EventEmitter) => void) {
  const req = fakeRequest(url, options, onResponse);
  req.end();
  return req;
}

beforeEach(() => {
  sent = [];
  errors = [];
  console.error = (msg: string) => errors.push(msg);
  (https as unknown as Record<string, unknown>).request = fakeRequest;
  (https as unknown as Record<string, unknown>).get = fakeGet;
  syncBuiltinESMExports();
});

afterEach(() => {
  console.error = realConsoleError;
  (https as unknown as Record<string, unknown>).request = realRequest;
  (https as unknown as Record<string, unknown>).get = realGet;
  syncBuiltinESMExports();
});

const ok = (body: unknown): Scenario => ({ kind: 'response', status: 200, body: JSON.stringify(body) });
const cruxBody = {
  record: { metrics: { largest_contentful_paint: { percentiles: { p75: 1200 }, histogram: [] } } },
};
const psiFieldBody = { originLoadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 1500 } } } };
const labBody = { lighthouseResult: { categories: { performance: { score: 0.9 } } } };
const page = 'https://example.com/a';

// ─── CrUX POST ──────────────────────────────────────────────────────────────

void test('CrUX: 200 resolves parsed data; POST with headers, body and 10 s timeout', async () => {
  scenarios = { crux: ok(cruxBody), psi: { kind: 'error' } };
  const data = await CrUXAPI.fetchCrUXForUrl(page, 'k', 'PHONE');
  assert.equal(data?.metrics.LCP?.percentiles.p75, 1200);
  assert.equal(data?.target, page);
  assert.equal(sent.length, 1);
  const [req] = sent;
  assert.equal(req.url, 'https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=k');
  assert.equal(req.options.method, 'POST');
  assert.equal(req.options.timeout, 10000);
  assert.equal(req.options.headers?.['Content-Type'], 'application/json');
  assert.equal(req.options.headers?.['Content-Length'], Buffer.byteLength(req.written));
  assert.deepEqual(JSON.parse(req.written), {
    url: page,
    formFactor: 'PHONE',
    metrics: [
      'largest_contentful_paint',
      'cumulative_layout_shift',
      'interaction_to_next_paint',
      'first_contentful_paint',
    ],
  });
  assert.deepEqual(errors, []);
});

void test('CrUX: non-200 resolves null and logs the API message', async () => {
  scenarios = {
    crux: { kind: 'response', status: 404, body: JSON.stringify({ error: { message: 'not found' } }) },
    psi: { kind: 'error' },
  };
  assert.equal(await CrUXAPI.fetchCrUXForUrl(page, 'k'), null);
  assert.deepEqual(errors, [`   CrUX API error (url=${page}): HTTP 404: not found`]);
});

void test('CrUX: non-200 with a non-JSON body logs the body start', async () => {
  scenarios = { crux: { kind: 'response', status: 500, body: 'oops' }, psi: { kind: 'error' } };
  assert.equal(await CrUXAPI.fetchCrUXForUrl(page, 'k'), null);
  assert.deepEqual(errors, [`   CrUX API error (url=${page}): HTTP 500: oops`]);
});

void test('CrUX: bad JSON resolves null and logs a parse error', async () => {
  scenarios = { crux: { kind: 'response', status: 200, body: '{' }, psi: { kind: 'error' } };
  assert.equal(await CrUXAPI.fetchCrUXForUrl(page, 'k'), null);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^ {3}CrUX API parse error: /);
});

void test('CrUX: request error resolves null and logs it', async () => {
  scenarios = { crux: { kind: 'error' }, psi: { kind: 'error' } };
  assert.equal(await CrUXAPI.fetchCrUXForUrl(page, 'k'), null);
  assert.deepEqual(errors, ['   CrUX API request error: boom']);
});

void test('CrUX: timeout destroys the request, resolves null, logs nothing', async () => {
  scenarios = { crux: { kind: 'timeout' }, psi: { kind: 'error' } };
  assert.equal(await CrUXAPI.fetchCrUXForUrl(page, 'k'), null);
  assert.equal(sent[0].destroyed, true);
  assert.deepEqual(errors, []);
});

// ─── PSI field data (fallback after CrUX fails) ─────────────────────────────

async function psiField(psi: Scenario) {
  scenarios = { crux: { kind: 'timeout' }, psi };
  const data = await CrUXAPI.fetchCrUXData(page, 'k');
  const psiReqs = sent.filter((s) => s.url.includes('pagespeedonline'));
  assert.equal(psiReqs.length, 1);
  return { data, req: psiReqs[0] };
}

void test('PSI field: 200 resolves parsed data; GET with 15 s timeout', async () => {
  const { data, req } = await psiField(ok(psiFieldBody));
  assert.equal(data?.metrics.LCP?.percentiles.p75, 1500);
  assert.equal(data?.target, 'https://example.com');
  assert.equal(req.options.method ?? 'GET', 'GET');
  assert.equal(req.options.timeout, 15000);
  assert.equal(
    req.url,
    'https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=https%3A%2F%2Fexample.com&category=performance&strategy=mobile&key=k',
  );
  assert.deepEqual(errors, []);
});

for (const [name, psi] of [
  ['non-200', { kind: 'response', status: 500, body: '{}' }],
  ['bad JSON', { kind: 'response', status: 200, body: '{' }],
  ['request error', { kind: 'error' }],
  ['timeout', { kind: 'timeout' }],
] as const) {
  void test(`PSI field: ${name} resolves null silently`, async () => {
    const { data, req } = await psiField(psi);
    assert.equal(data, null);
    assert.equal(req.destroyed, psi.kind === 'timeout');
    assert.deepEqual(errors, []);
  });
}

// ─── PSI lab summary ────────────────────────────────────────────────────────

void test('PSI lab: 200 resolves the summary; GET with 30 s default timeout', async () => {
  scenarios = { crux: { kind: 'error' }, psi: ok(labBody) };
  const summary = await CrUXAPI.fetchPSILabSummary(page, { apiKey: 'k' });
  assert.equal(summary?.scores.performance, 90);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].options.method ?? 'GET', 'GET');
  assert.equal(sent[0].options.timeout, 30000);
  assert.deepEqual(errors, []);
});

void test('PSI lab: passes a given timeoutMs', async () => {
  scenarios = { crux: { kind: 'error' }, psi: ok(labBody) };
  await CrUXAPI.fetchPSILabSummary(page, { apiKey: 'k', timeoutMs: 5000 });
  assert.equal(sent[0].options.timeout, 5000);
});

for (const [name, psi] of [
  ['non-200', { kind: 'response', status: 429, body: '{}' }],
  ['bad JSON', { kind: 'response', status: 200, body: 'nope' }],
  ['request error', { kind: 'error' }],
  ['timeout', { kind: 'timeout' }],
] as const) {
  void test(`PSI lab: ${name} resolves null silently`, async () => {
    scenarios = { crux: { kind: 'error' }, psi };
    assert.equal(await CrUXAPI.fetchPSILabSummary(page, { apiKey: 'k' }), null);
    assert.equal(sent[0].destroyed, psi.kind === 'timeout');
    assert.deepEqual(errors, []);
  });
}
