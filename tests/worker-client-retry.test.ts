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
