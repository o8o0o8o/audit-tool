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
  void it('a 409 after a final-status try that timed out means that try went through', async (t) => {
    const timedOut = () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const calls = fakeFetch(t, [timedOut, new Response('over', { status: 409 })]);
    assert.deepEqual(await client().status({ status: 'built' }), { status: 'built' });
    assert.equal(calls.length, 2);
  });

  void it('a 409 after a try that never reached the app, on the first try, or for a status that is not final, is stale', async (t) => {
    fakeFetch(t, [netError, new Response('over', { status: 409 })]);
    await assert.rejects(client().status({ status: 'built' }), StaleAttempt);
    t.mock.restoreAll();
    fakeFetch(t, [new Response('over', { status: 409 })]);
    await assert.rejects(client().status({ status: 'failed' }), StaleAttempt);
    t.mock.restoreAll();
    fakeFetch(t, [
      () => {
        throw new DOMException('timeout', 'TimeoutError');
      },
      new Response('over', { status: 409 }),
    ]);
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
