/** The worker fails a run in which no page loaded, unless the site refused the crawler. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { findRunDir, noPageLoaded, runWorker } from '../lib/platform-worker/run';
import { writeFixtureRun } from './platform/helpers';

/** A run folder whose pages failed (`errorKey`, or the URLs under each key of a map) and were never read. */
function unreadRun(
  base: 'audit-results' | 'lead-results',
  errorKey: string | Record<string, string[]>,
  metadata: Record<string, unknown> = {},
): { workDir: string; cleanup: () => void } {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'no-page-'));
  const runDir = path.join(workDir, base, 'bejamas', '2026-12-18_10-00-00');
  mkdirSync(runDir, { recursive: true });
  const home = 'https://bejamas/';
  const byError = typeof errorKey === 'string' ? { [errorKey]: [home] } : errorKey;
  const processedPages = [...new Set(Object.values(byError).flat())];
  const gz = (f: string, v: unknown) => writeFileSync(path.join(runDir, f), gzipSync(JSON.stringify(v)));
  gz('manifest.json.gz', {
    version: 2,
    format: 'multi-file',
    domain: 'bejamas',
    progress: {
      processedPages,
      totalWithoutError: 0,
      totalWithError: processedPages.length,
      byError,
      attempts: {},
    },
    files: { metadata: 'metadata.json.gz', analysis: 'analysis.json.gz', pageBatches: [] },
    evidence: {},
  });
  gz('metadata.json.gz', base === 'lead-results' ? { leadScan: { home }, ...metadata } : metadata);
  gz('analysis.json.gz', {});
  return { workDir, cleanup: () => rmSync(workDir, { recursive: true, force: true }) };
}

const failedOn = (
  errorKey: string | Record<string, string[]>,
  metadata?: Record<string, unknown>,
  base: 'audit-results' | 'lead-results' = 'audit-results',
): boolean => {
  const run = unreadRun(base, errorKey, metadata);
  try {
    const runDir = findRunDir(run.workDir, base);
    assert.ok(runDir, base);
    return noPageLoaded(runDir);
  } finally {
    run.cleanup();
  }
};

void test('no page loaded and nothing refused: the run is failed (audit and lead scan)', () => {
  for (const base of ['audit-results', 'lead-results'] as const) {
    assert.equal(failedOn('net::ERR_NAME_NOT_RESOLVED', {}, base), true, base);
    assert.equal(failedOn({ unknown: ['https://bejamas/'] }, {}, base), true, `${base} unknown`);
  }
});

void test('homepage answered 500 or 404/410: the run is not failed', () => {
  for (const key of ['500', '503', '404', '410']) assert.equal(failedOn(key), false, key);
  assert.equal(failedOn({ '404': ['https://bejamas/gone'] }, { singlePage: { url: 'https://bejamas/gone' } }), false);
});

void test('mixed run: network error and 5xx: the run is not failed', () => {
  assert.equal(
    failedOn({ 'net::ERR_CONNECTION_RESET': ['https://bejamas/'], '502': ['https://bejamas/about'] }),
    false,
  );
});

void test('redirect only: the run is not failed', () => {
  assert.equal(failedOn('301'), false);
});

void test('homepage refused (403 or a bot challenge): the run is not failed', () => {
  for (const key of ['403', 'challenge-503']) {
    const run = unreadRun('audit-results', key);
    try {
      assert.equal(noPageLoaded(findRunDir(run.workDir, 'audit-results')!), false, key);
    } finally {
      run.cleanup();
    }
  }
  const blocked = writeFixtureRun({ blockedPaths: ['/', '/about', '/pricing', '/contact', '/blog'] });
  try {
    assert.equal(noPageLoaded(blocked.runDir), false);
  } finally {
    blocked.cleanup();
  }
});

void test('pages loaded: the run is not failed', () => {
  const ok = writeFixtureRun();
  try {
    assert.equal(noPageLoaded(ok.runDir), false);
  } finally {
    ok.cleanup();
  }
});

interface AppCall {
  path: string;
  body: Record<string, unknown>;
}

/**
 * Runs the real worker against a stand-in app (records every call) and a stand-in repo whose
 * `start.ts` only copies the given run folder into the work folder and exits 0.
 */
async function runWorkerOn(
  runWorkDir: string,
  base: 'audit-results' | 'lead-results',
): Promise<{ code: number; calls: AppCall[]; built: boolean }> {
  const calls: AppCall[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    const raw = Buffer.concat(chunks).toString('utf8');
    calls.push({ path: p, body: p === '/api/worker/upload' || !raw ? {} : JSON.parse(raw) });
    const send = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/worker/register')
      return send({
        session: 's',
        audit: {
          audit_id: 'a1',
          attempt: 1,
          mode: base === 'lead-results' ? 'quick' : 'full',
          target_url: `${appUrl}/`,
          host: '127.0.0.1',
          profile: 'standard',
          options: {},
          source: 'internal',
          resume_from_attempt: null,
        },
      });
    if (p === '/api/worker/upload-token')
      return send({ prefix: 'audits/a1/1/', url: `${appUrl}/api/worker/upload`, headers: {} });
    if (p.startsWith('/api/worker/')) return send({ ok: true });
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const appUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'worker-repo-'));
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'worker-work-'));
  symlinkSync(path.resolve('node_modules'), path.join(repoRoot, 'node_modules'));
  writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ version: '0.0.0-test' }));
  writeFileSync(
    path.join(repoRoot, 'start.ts'),
    `require('node:fs').cpSync(${JSON.stringify(path.join(runWorkDir, base))}, ${JSON.stringify(base)}, { recursive: true });\n`,
  );
  let built = false;
  try {
    const code = await runWorker(
      {
        appUrl,
        identityToken: 'id',
        auditId: 'a1',
        attempt: 1,
        nonce: 'n',
        workDir,
        repoRoot,
        heartbeatMs: 3_600_000,
        progressMs: 3_600_000,
        snapshotIntervalMs: 3_600_000,
        maxRunMs: { full: 3_600_000, quick: 3_600_000, page: 3_600_000 },
        stallMs: 3_600_000,
      },
      { build: async () => void (built = true) },
    );
    return { code, calls, built };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
}

const statuses = (calls: AppCall[]) => calls.filter((c) => c.path === '/api/worker/status').map((c) => c.body);

void test('runWorker: a run with no page loaded is reported failed, with no model build and no success', async () => {
  for (const base of ['audit-results', 'lead-results'] as const) {
    const run = unreadRun(base, 'net::ERR_NAME_NOT_RESOLVED');
    try {
      const { code, calls, built } = await runWorkerOn(run.workDir, base);
      assert.equal(code, 1, base);
      assert.deepEqual(
        statuses(calls),
        [{ status: 'failed', error: 'the site could not be read: no page could be loaded' }],
        base,
      );
      assert.equal(built, false, base);
      assert.ok(!calls.some((c) => c.path.startsWith('/api/worker/upload')), base);
    } finally {
      run.cleanup();
    }
  }
});

void test('runWorker: a run whose homepage was refused is not failed', async () => {
  for (const key of ['403', 'challenge-503']) {
    const run = unreadRun('audit-results', key);
    try {
      const { code, calls, built } = await runWorkerOn(run.workDir, 'audit-results');
      assert.equal(code, 0, key);
      assert.equal(built, true, key);
      assert.deepEqual(
        statuses(calls).map((s) => s.status),
        ['built'],
        key,
      );
    } finally {
      run.cleanup();
    }
  }
});

void test('runWorker: a 500 homepage is built, not failed', async () => {
  const run = unreadRun('audit-results', '500');
  try {
    const { code, calls, built } = await runWorkerOn(run.workDir, 'audit-results');
    assert.equal(code, 0);
    assert.equal(built, true);
    assert.deepEqual(
      statuses(calls).map((s) => s.status),
      ['built'],
    );
  } finally {
    run.cleanup();
  }
});
