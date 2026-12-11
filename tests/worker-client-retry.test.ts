/**
 * The worker's restore downloads (a snapshot object, a continued audit's file) are tried again
 * after a blip like every other app call, so one failed request does not fail the audit for good.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppClient, StaleAttempt } from '../lib/platform-worker/client';

const APP = 'https://app.example';

/** Answers from `script` in order; a function answer throws (a network error). */
function fakeFetch(t: TestContext, script: Array<Response | (() => never)>) {
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), signal: init?.signal });
    const next = script.shift();
    if (!next) throw new Error('no more answers');
    if (typeof next === 'function') next();
    return next as Response;
  });
  return calls;
}

const client = () => {
  const c = new AppClient(APP, { retryDelayMs: 1 });
  c.session = 'session';
  return c;
};
const netError = () => {
  throw new TypeError('fetch failed');
};

void describe('worker restore downloads', () => {
  void it('a snapshot object is fetched again after a network error and a 503', async (t) => {
    const calls = fakeFetch(t, [
      netError,
      new Response('busy', { status: 503 }),
      new Response(new Uint8Array([1, 2, 3])),
    ]);
    const body = await client().snapshotObject(2, 'abc');
    assert.deepEqual([...body], [1, 2, 3]);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.url, `${APP}/api/worker/snapshot/2/abc`);
    assert.ok(
      calls.every((c) => c.signal),
      'every try has a timeout',
    );
  });

  void it("a continued audit's file is fetched again after a blip", async (t) => {
    const calls = fakeFetch(t, [new Response('oops', { status: 502 }), new Response('tar')]);
    const body = await client().continueFile('audits/x/raw archive.tar.gz');
    assert.equal(new TextDecoder().decode(body), 'tar');
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.url, `${APP}/api/worker/continue/file?key=audits%2Fx%2Fraw%20archive.tar.gz`);
  });

  void it('gives up after four tries', async (t) => {
    const calls = fakeFetch(t, [netError, netError, netError, netError, new Response('late')]);
    await assert.rejects(client().snapshotObject(1, 'abc'), /fetch failed/);
    assert.equal(calls.length, 4);
  });

  void it('a 409 or another 4xx is not tried again', async (t) => {
    const stale = fakeFetch(t, [new Response('stale', { status: 409 }), new Response('x')]);
    await assert.rejects(client().continueFile('k'), StaleAttempt);
    assert.equal(stale.length, 1);
    t.mock.restoreAll();
    const refused = fakeFetch(t, [new Response('no', { status: 403 }), new Response('x')]);
    await assert.rejects(client().snapshotObject(1, 'abc'), /403/);
    assert.equal(refused.length, 1);
  });
});

void describe('worker final status and uploads', () => {
  const timedOut = () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  const stale = (stored: Record<string, unknown>) =>
    new Response(JSON.stringify({ error: 'stale_attempt', message: 'over', ...stored }), { status: 409 });

  void it('a 409 saying an earlier try saved the final status is success, whatever failed before', async (t) => {
    for (const failed of [timedOut, netError, new Response('oops', { status: 502 })]) {
      const calls = fakeFetch(t, [
        failed,
        stale({ current: true, auditStatus: 'built', attemptStatus: 'built', auditError: null }),
      ]);
      assert.deepEqual(await client().status({ status: 'built' }), { status: 'built' });
      assert.equal(calls.length, 2);
      t.mock.restoreAll();
    }
  });

  void it('a saved built stays success once the loader has moved the audit on', async (t) => {
    for (const auditStatus of ['loading', 'succeeded']) {
      fakeFetch(t, [timedOut, stale({ current: true, auditStatus, attemptStatus: 'built', auditError: null })]);
      assert.deepEqual(await client().status({ status: 'built' }), { status: 'built' });
      t.mock.restoreAll();
    }
  });

  void it('a saved failed is success only when the stored error is the one sent', async (t) => {
    fakeFetch(t, [timedOut, stale({ current: true, auditStatus: 'failed', attemptStatus: 'failed', auditError: 'boom' })]);
    assert.deepEqual(await client().status({ status: 'failed', error: 'boom' }), { status: 'failed' });
    t.mock.restoreAll();
    const reaped = { current: true, auditStatus: 'failed', attemptStatus: 'failed', auditError: 'stopped after 90 minutes' };
    fakeFetch(t, [netError, stale(reaped)]);
    await assert.rejects(client().status({ status: 'failed', error: 'boom' }), StaleAttempt);
  });

  void it('a 409 after a retry is stale unless the stored outcome is the status sent', async (t) => {
    for (const stored of [
      { current: false, auditStatus: 'built', attemptStatus: null },
      { current: true, auditStatus: 'cancelled', attemptStatus: 'running' },
      { current: true, auditStatus: 'failed', attemptStatus: 'lost' },
      { current: true, auditStatus: 'failed', attemptStatus: 'stalled' },
    ]) {
      fakeFetch(t, [timedOut, stale(stored)]);
      await assert.rejects(client().status({ status: 'failed' }), StaleAttempt);
      t.mock.restoreAll();
    }
  });

  void it('a 409 with no readable outcome is stale', async (t) => {
    for (const body of ['', 'over', '{"error":"stale_attempt"}', `{"current":true,"auditStatus":"built"${' '.repeat(400)}`]) {
      fakeFetch(t, [netError, new Response(body, { status: 409 })]);
      await assert.rejects(client().status({ status: 'built' }), StaleAttempt);
      t.mock.restoreAll();
    }
  });

  void it('a 409 on the first try, or for a status that is not final, is stale', async (t) => {
    fakeFetch(t, [stale({ current: true, auditStatus: 'failed', attemptStatus: 'failed' })]);
    await assert.rejects(client().status({ status: 'failed' }), StaleAttempt);
    t.mock.restoreAll();
    fakeFetch(t, [timedOut, stale({ current: true, auditStatus: 'running', attemptStatus: 'running' })]);
    await assert.rejects(client().status({ status: 'running' }), StaleAttempt);
  });

  void it('408 and 429 from the app are tried again', async (t) => {
    const calls = fakeFetch(t, [
      new Response('slow down', { status: 429 }),
      new Response('timeout', { status: 408 }),
      new Response('ok'),
    ]);
    const grant = { current: { prefix: 'p/', url: `${APP}/api/worker/upload`, headers: {} }, area: 'audit' as const };
    await client().upload(grant, 'p/file', new Uint8Array([1]));
    assert.equal(calls.length, 3);
  });

  void it('a presigned upload asks for a new address on every try and retries a storage failure', async (t) => {
    let n = 0;
    const seen: Array<{ url: string; signal: boolean }> = [];
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, signal: !!init?.signal });
      if (url === `${APP}/api/worker/upload-url`)
        return Response.json({ method: 'PUT', url: `https://blob.example/${++n}`, headers: {} });
      return url.endsWith('/1') ? new Response('expired', { status: 403 }) : new Response('ok');
    });
    const grant = {
      current: { prefix: 'p/', url: `${APP}/api/worker/upload-url`, headers: {}, presign: true },
      area: 'audit' as const,
    };
    await client().upload(grant, 'p/file', new Uint8Array([1]));
    assert.deepEqual(
      seen.map((s) => s.url),
      [
        `${APP}/api/worker/upload-url`,
        'https://blob.example/1',
        `${APP}/api/worker/upload-url`,
        'https://blob.example/2',
      ],
    );
    assert.ok(
      seen.every((s) => s.signal),
      'every request has a timeout',
    );
  });

  void it('an upload to the app refreshes an expired grant', async (t) => {
    const calls = fakeFetch(t, [
      new Response('expired', { status: 401 }),
      Response.json({ prefix: 'p/', url: `${APP}/api/worker/upload`, headers: { 'x-token': '2' } }),
      new Response('ok'),
    ]);
    const grant = {
      current: { prefix: 'p/', url: `${APP}/api/worker/upload`, headers: { 'x-token': '1' } },
      area: 'audit' as const,
    };
    await client().upload(grant, 'p/file', new Uint8Array([1]));
    assert.equal(calls.length, 3);
    assert.deepEqual(grant.current.headers, { 'x-token': '2' });
  });
});
