import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { hostHasPublicSuffix, hostNotFound, resolveHost } from '../lib/model/host-check';
import { CoreError } from '../web/lib/core/errors';
import { assertSiteExists } from '../web/lib/core/sites';

const fail = (code: string) => async () => {
  throw Object.assign(new Error(code), { code });
};
const resolves = async () => ({ address: '203.0.113.1', family: 4 });

void test('public suffix: a single label is not a site; case, a trailing dot and IDN are normalised', () => {
  assert.equal(hostHasPublicSuffix('bejamas'), false);
  assert.equal(hostHasPublicSuffix('bejamas.'), false);
  assert.equal(hostHasPublicSuffix('BEJAMAS'), false);
  assert.equal(hostHasPublicSuffix('Example.COM.'), true);
  assert.equal(hostHasPublicSuffix('пример.рф'), true);
  assert.equal(hostHasPublicSuffix('localhost'), true);
  assert.equal(hostHasPublicSuffix('127.0.0.1'), true);
  assert.equal(hostHasPublicSuffix('[::1]'), true);
});

void test('resolveHost: only ENOTFOUND / ENODATA mean not found', async () => {
  assert.equal(await resolveHost('a.example', { lookup: resolves }), 'ok');
  assert.equal(await resolveHost('a.example', { lookup: fail('ENOTFOUND') }), 'not-found');
  assert.equal(await resolveHost('a.example', { lookup: fail('ENODATA') }), 'not-found');
  assert.equal(await resolveHost('a.example', { lookup: fail('ESERVFAIL') }), 'unknown');
});

void test('resolveHost: a lookup that never answers is unknown within the time limit', async () => {
  const started = Date.now();
  assert.equal(await resolveHost('a.example', { lookup: () => new Promise(() => {}), timeoutMs: 50 }), 'unknown');
  assert.ok(Date.now() - started < 1000);
});

void test('hostNotFound: localhost and IPs are never looked up', async () => {
  const lookup = fail('ENOTFOUND');
  assert.equal(await hostNotFound('localhost', { lookup }), false);
  assert.equal(await hostNotFound('10.0.0.1', { lookup }), false);
  assert.equal(await hostNotFound('bejamas', { lookup: resolves }), true);
  assert.equal(await hostNotFound('no-such-host.example', { lookup }), true);
});

void test('assertSiteExists: a host with no public suffix or no DNS record is refused as invalid input', async () => {
  const refused = (err: unknown) =>
    err instanceof CoreError && err.code === 'invalid_input' && /could not be found/.test(err.message);
  await assert.rejects(assertSiteExists('bejamas', resolves), refused);
  await assert.rejects(assertSiteExists('no-such-host.com', fail('ENOTFOUND')), refused);
  await assert.doesNotReject(assertSiteExists('acme.com', resolves));
});

void test('assertSiteExists: reserved test names are accepted without asking DNS', async () => {
  const original = dns.promises.lookup;
  let asked = 0;
  dns.promises.lookup = (async () => {
    asked++;
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }) as typeof original;
  try {
    await assert.doesNotReject(assertSiteExists('shop.example'));
    await assert.doesNotReject(assertSiteExists('fixture.test'));
    assert.equal(asked, 0);
  } finally {
    dns.promises.lookup = original;
  }
});
