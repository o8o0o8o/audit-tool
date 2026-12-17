/** Platform fixes that need no database (the database side is in tests/platform/web-review-fixes.test.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../web/db/client';
import { passwordMark } from '../web/lib/core/auth';
import { CoreError } from '../web/lib/core/errors';
import { createClientKey, listClientKeys, revokeClientKey } from '../web/lib/core/keys';
import type { Principal } from '../web/lib/core/principal';
import { sameSiteOrigins } from '../web/lib/core/public';
import { kindServedByReportLink } from '../web/lib/core/reports';
import { lastDayOf, usageRangeFromDays } from '../web/lib/core/usage';

/** A database that fails the test if it is touched. */
const untouchable = new Proxy({} as Db, {
  get() {
    throw new Error('the database must not be touched');
  },
});

const client: Principal = { kind: 'client', clientId: 'c1', name: 'svc', scopes: ['audits:read', 'audits:publish'] };
const report: Principal = { kind: 'report', auditId: '00000000-0000-4000-8000-000000000000' };
const forbidden = (err: unknown) => err instanceof CoreError && err.code === 'forbidden';

void test('usage: the "to" day is counted to its end, and shown as the last day', () => {
  const r = usageRangeFromDays({ from: '2026-12-01', to: '2026-12-10' });
  assert.equal(r.from?.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(r.to?.toISOString(), '2026-12-11T00:00:00.000Z', 'audits of Dec 10 are inside the range');
  assert.equal(lastDayOf(r.to!.toISOString()), '2026-12-10');
  assert.equal(lastDayOf('2026-12-10T15:30:00.000Z'), '2026-12-10', 'the default end (now) shows today');
  assert.deepEqual(usageRangeFromDays({ from: 'x', to: '2026-13-45' }), { from: undefined, to: undefined });
});

void test('public scan: a quick scan is the same target with or without www. and on either scheme', () => {
  const same = sameSiteOrigins('https://www.acme.example');
  for (const o of [
    'https://acme.example',
    'http://acme.example',
    'https://www.acme.example',
    'http://www.acme.example',
  ])
    assert.ok(same.includes(o), o);
  assert.ok(!same.includes('https://blog.acme.example'), 'another host of the domain is another target');
  assert.ok(!sameSiteOrigins('https://blog.acme.example').includes('https://acme.example'));
  assert.ok(sameSiteOrigins('https://acme.example:8443').includes('https://www.acme.example:8443'));
});

void test('session: a new password (even the same text, new salt) gives another mark', () => {
  const a = passwordMark('scrypt:aa:11', 's'.repeat(32));
  assert.equal(a, passwordMark('scrypt:aa:11', 's'.repeat(32)));
  assert.notEqual(a, passwordMark('scrypt:bb:11', 's'.repeat(32)));
  assert.notEqual(a, passwordMark('scrypt:aa:11', 't'.repeat(32)), 'depends on the session secret');
});

void test('API keys: only an internal session manages them, checked before the database', async () => {
  for (const p of [client, report]) {
    await assert.rejects(createClientKey(untouchable, p, { name: 'x', scopes: 'audits:read' }), forbidden);
    await assert.rejects(revokeClientKey(untouchable, p, '00000000-0000-4000-8000-000000000001'), forbidden);
    await assert.rejects(listClientKeys(untouchable, p), forbidden);
  }
});

void test('run page: files a report link never serves are not offered', () => {
  assert.equal(kindServedByReportLink('raw_archive'), false);
  assert.equal(kindServedByReportLink('gate_evidence'), false);
  assert.equal(kindServedByReportLink('report_md'), true);
  assert.equal(kindServedByReportLink('screenshot'), true);
});
