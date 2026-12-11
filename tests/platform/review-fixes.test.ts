/** Guards added after the code review: races, do_not_contact, report links, private addresses, dead jobs. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, eq, SKIP_DB, type TestDb } from './db-harness';
import { SECRET } from './helpers';
import { artifacts, auditAttempts, audits, jobs, prospects, webhookDeliveries } from '../../web/db/schema';
import { cancelAudit, startAudit } from '../../web/lib/core/audits';
import { CoreError, errorResponse } from '../../web/lib/core/errors';
import { JOB_LIMITS, reapJobs, registerJob } from '../../web/lib/core/jobs';
import { activeSessionPrincipal, login, revokeSession } from '../../web/lib/core/auth';
import { runCronLoops } from '../../web/lib/platform/local/cron-loop';
import { isMaskedUrl } from '../../lib/crawler/crawler-engine';
import { MASK_MARK, maskText } from '../../lib/platform-worker/mask-secrets';
import { randomBytes, scryptSync } from 'node:crypto';
import { upsertProspect } from '../../web/lib/core/prospects';
import type { Principal } from '../../web/lib/core/principal';
import { reap, REAPER } from '../../web/lib/core/reaper';
import { makeReportToken, reportTokenTarget, reportUrl, servedByReportLink } from '../../web/lib/core/reports';
import { findOrCreateSite, isPrivateHost } from '../../web/lib/core/sites';
import { assertWebhookUrl, isPrivateAddress } from '../../web/lib/core/webhooks';
import { reportStatus } from '../../web/lib/core/worker';

let t: TestDb;
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => t?.close());

const code = (c: string) => (e: unknown) => e instanceof CoreError && e.code === c;
const internal: Principal = { kind: 'internal', label: 'internal' };

async function audit(status: string, extra: Partial<typeof audits.$inferInsert> = {}) {
  const site = await findOrCreateSite(t.db, `r${randomUUID().slice(0, 8)}.example`);
  const id = randomUUID();
  await t.db.insert(audits).values({
    id,
    siteId: site.id,
    mode: 'quick',
    targetUrl: `https://${site.host}`,
    profile: 'standard',
    profileHash: id,
    comparableKey: 'k',
    status,
    source: 'api',
    currentAttempt: 1,
    ...extra,
  });
  return id;
}
const statusOf = async (id: string) =>
  (await t.db.select({ s: audits.status }).from(audits).where(eq(audits.id, id)))[0]!.s;

void test('do_not_contact: an upsert never changes the row or clears the flag', { skip: SKIP_DB }, async () => {
  const p: Principal = internal;
  const website = `https://dnc-${randomUUID().slice(0, 6)}.example`;
  await upsertProspect(t.db, p, { company: 'A', website, stage: 'do_not_contact' });
  await assert.rejects(upsertProspect(t.db, p, { company: 'B', website, stage: 'new' }), code('do_not_contact'));
  const [row] = await t.db.select().from(prospects).where(eq(prospects.website, website));
  assert.equal(row!.doNotContact, true);
  assert.equal(row!.company, 'A');
});

void test('a worker status after a cancel is refused and the audit stays cancelled', { skip: SKIP_DB }, async () => {
  const id = await audit('running');
  await t.db.insert(auditAttempts).values({ auditId: id, attempt: 1, status: 'running', dispatchNonce: 'n' });
  let finished = 0;
  const onFinished = async (): Promise<void> => {
    finished++;
  };
  assert.equal((await cancelAudit(t.db, internal, id, { onFinished })).status, 'cancelled');
  await assert.rejects(
    reportStatus(t.db, { auditId: id, attempt: 1 }, { status: 'built' }, { onFinished }),
    code('stale_attempt'),
  );
  assert.equal(await statusOf(id), 'cancelled');
  // A second cancel reports the state and queues no second event.
  assert.equal((await cancelAudit(t.db, internal, id, { onFinished })).status, 'cancelled');
  assert.equal(finished, 1);
});

void test('reaper: a run past the time limit fails; a built run is left alone', { skip: SKIP_DB }, async () => {
  const now = new Date('2026-11-21T10:00:00Z');
  const old = new Date(now.getTime() - REAPER.maxRunMs - 60_000);
  const hung = await audit('running');
  await t.db
    .insert(auditAttempts)
    .values({ auditId: hung, attempt: 1, dispatchNonce: 'n', status: 'running', registeredAt: old, heartbeatAt: now });
  const built = await audit('built');
  await t.db
    .insert(auditAttempts)
    .values({ auditId: built, attempt: 1, dispatchNonce: 'n', status: 'built', registeredAt: old, heartbeatAt: old });
  const cancelled: string[] = [];
  const res = await reap(
    t.db,
    { state: async () => 'running', cancel: async (id) => void cancelled.push(id) },
    { now },
  );
  assert.ok(res.failed.includes(hung));
  assert.deepEqual(cancelled, [hung]);
  assert.equal(await statusOf(hung), 'failed');
  assert.equal(await statusOf(built), 'built');
});

void test('PDF jobs: a silent job is requeued, then failed after the last try', { skip: SKIP_DB }, async () => {
  const id = await audit('succeeded');
  const now = new Date('2026-11-21T10:00:00Z');
  const silent = new Date(now.getTime() - JOB_LIMITS.silentMs - 1000);
  const [job] = await t.db
    .insert(jobs)
    .values({ type: 'render-pdf', auditId: id, kind: 'pdf', status: 'running', tries: 1, heartbeatAt: silent })
    .returning({ id: jobs.id });
  assert.deepEqual((await reapJobs(t.db, undefined, now)).requeued, [job!.id]);
  await t.db
    .update(jobs)
    .set({ status: 'dispatched', tries: JOB_LIMITS.maxTries, heartbeatAt: silent })
    .where(eq(jobs.id, job!.id));
  assert.deepEqual((await reapJobs(t.db, undefined, now)).failed, [job!.id]);
  const [after] = await t.db.select().from(jobs).where(eq(jobs.id, job!.id));
  assert.equal(after!.status, 'failed');
});

void test(
  'report links: only succeeded audits for clients; hidden kinds and expired files not served',
  { skip: SKIP_DB },
  async () => {
    const failed = await audit('failed');
    const client: Principal = {
      kind: 'client',
      clientId: randomUUID(),
      name: 'c',
      scopes: ['audits:read'],
    } as Principal;
    await assert.rejects(
      reportUrl(t.db, client, { audit_id: failed, kind: 'html' }, { appUrl: 'http://x', secret: SECRET }),
      code('audit_not_ready'),
    );
    assert.equal(await reportTokenTarget(t.db, makeReportToken(failed, SECRET), SECRET), null);
    assert.equal(
      await reportTokenTarget(t.db, makeReportToken(failed, SECRET, Date.now(), 3600, true), SECRET),
      failed,
    );
    const ok = await audit('succeeded');
    assert.equal(await reportTokenTarget(t.db, makeReportToken(ok, SECRET), SECRET), ok);
    assert.equal(servedByReportLink({ kind: 'raw_archive', expiresAt: null }), false);
    assert.equal(servedByReportLink({ kind: 'gate_evidence', expiresAt: null }), false);
    assert.equal(servedByReportLink({ kind: 'screenshot', expiresAt: new Date(Date.now() - 1000) }), false);
    assert.equal(servedByReportLink({ kind: 'screenshot', expiresAt: null }), true);
  },
);

void test('private addresses: IPv4 inside IPv6, odd forms, and audit targets', async () => {
  for (const ip of [
    '::ffff:7f00:1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a00:1',
    '198.18.0.1',
    '::1',
    'fd00::1',
  ])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '::ffff:5db8:d822', '2606:2800:220:1::1'])
    assert.equal(isPrivateAddress(ip), false, ip);
  assert.equal(new URL('http://[::ffff:127.0.0.1]/').hostname, '[::ffff:7f00:1]');
  assert.throws(() => assertWebhookUrl('http://[::ffff:127.0.0.1]:5432/', false), /private/);
  assert.throws(() => assertWebhookUrl('http://localhost/x', false), /private/);
  assertWebhookUrl('https://hooks.example.com/x', false);
  for (const h of ['localhost', '127.0.0.1', '169.254.169.254', '[::1]', 'db.internal'])
    assert.equal(isPrivateHost(h), true, h);
  assert.equal(isPrivateHost('example.com'), false);
});

void test('start_audit refuses a private target outside local mode', { skip: SKIP_DB }, async () => {
  const before = process.env.PLATFORM_MODE;
  process.env.PLATFORM_MODE = 'production';
  try {
    await assert.rejects(
      startAudit(t.db, internal, { url: 'http://169.254.169.254', mode: 'quick' }),
      code('invalid_input'),
    );
  } finally {
    if (before === undefined) delete process.env.PLATFORM_MODE;
    else process.env.PLATFORM_MODE = before;
  }
  assert.equal((await t.db.select().from(webhookDeliveries)).length, 0);
});

void test(
  'race: cancel and a worker status at the same moment end cancelled, with one event',
  { skip: SKIP_DB },
  async () => {
    for (let i = 0; i < 15; i++) {
      const id = await audit('running');
      await t.db.insert(auditAttempts).values({ auditId: id, attempt: 1, dispatchNonce: 'n', status: 'running' });
      let finished = 0;
      const onFinished = async (): Promise<void> => {
        finished++;
      };
      const results: PromiseSettledResult<unknown>[] = await Promise.allSettled([
        reportStatus(t.db, { auditId: id, attempt: 1 }, { status: 'succeeded' }, { onFinished }),
        cancelAudit(t.db, internal, id, { onFinished }),
      ]);
      const status = await statusOf(id);
      // Whichever write came first wins; the other is refused or reports the state. Never two events.
      assert.ok(['cancelled', 'succeeded'].includes(status), status);
      assert.equal(finished, 1, `events for ${status}`);
      if (status === 'cancelled') assert.equal(results[0].status, 'rejected');
    }
  },
);

void test('race: two registrations with one job nonce, only one gets a session', { skip: SKIP_DB }, async () => {
  const id = await audit('succeeded');
  const [job] = await t.db
    .insert(jobs)
    .values({
      type: 'render-pdf',
      auditId: id,
      kind: 'pdf',
      status: 'dispatched',
      tries: 1,
      dispatchNonce: 'nonce-12345',
    })
    .returning({ id: jobs.id });
  const identity = { verify: async () => ({ runId: '1', runAttempt: 1 }) };
  const body = { job_id: job!.id, attempt: 1, nonce: 'nonce-12345' };
  const results = await Promise.allSettled([
    registerJob(t.db, identity, 'tok', body),
    registerJob(t.db, identity, 'tok', body),
    registerJob(t.db, identity, 'tok', body),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

void test(
  'race: parallel wrong logins are counted one by one; logout ends the session',
  { skip: SKIP_DB },
  async () => {
    const salt = randomBytes(16);
    const cfg = {
      passwordHash: `scrypt:${salt.toString('hex')}:${scryptSync('right password here', salt, 64).toString('hex')}`,
      sessionSecret: SECRET,
    };
    const now = new Date('2026-11-22T10:00:00Z');
    const tries = await Promise.allSettled(
      Array.from({ length: 12 }, () => login(t.db, { password: 'wrong', ip: '203.0.113.7' }, cfg, now)),
    );
    const codes = tries.map((r) => (r.status === 'rejected' ? (r.reason as CoreError).code : 'ok'));
    assert.equal(codes.filter((c) => c === 'unauthorized').length, 5);
    assert.equal(codes.filter((c) => c === 'rate_limited').length, 7);

    const cookie = await login(t.db, { password: 'right password here', ip: '203.0.113.8' }, cfg, now);
    assert.ok(await activeSessionPrincipal(t.db, cookie, SECRET, now));
    await revokeSession(t.db, cookie, now);
    assert.equal(await activeSessionPrincipal(t.db, cookie, SECRET, new Date(now.getTime() + 60_000)), null);
  },
);

void test('cron loops: a slow step does not hold back the others', async () => {
  let fast = 0;
  let slowStarted = 0;
  let stop = false;
  const done = runCronLoops(
    [
      ['slow', () => new Promise((r) => (slowStarted++, setTimeout(r, 400)))],
      ['fast', async () => void fast++],
    ],
    async ([, fn]) => void (await fn()),
    20,
    () => stop,
    10,
  );
  await new Promise((r) => setTimeout(r, 300));
  stop = true;
  await done;
  assert.equal(slowStarted, 1, 'the slow step never overlaps itself');
  assert.ok(fast >= 4, `the fast step kept its pace (${fast} runs)`);
});

void test('a URL masked in a restored checkpoint is recognised, and only on a resumed run', () => {
  const masked = maskText('https://example.com/p?access_token=abcd1234efgh5678ijkl9012').text;
  assert.ok(masked.includes(MASK_MARK), masked);
  assert.equal(isMaskedUrl(masked, MASK_MARK), true);
  assert.equal(isMaskedUrl(new URL(masked).toString(), MASK_MARK), true);
  assert.equal(isMaskedUrl('https://example.com/p?page=2', MASK_MARK), false);
  assert.equal(isMaskedUrl(masked, undefined), false);
});

void test(
  'the same final status sent twice at once records the artifacts once; the second is stale',
  { skip: SKIP_DB },
  async () => {
    const id = await audit('running');
    await t.db.insert(auditAttempts).values({ auditId: id, attempt: 1, status: 'running', dispatchNonce: 'n' });
    const report = {
      status: 'built',
      artifacts: [1, 2, 3].map((n) => ({
        kind: 'report_html',
        key: `audits/${id}/1/report-${n}.html`,
        bytes: n,
        sha256: 'a'.repeat(64),
      })),
    };
    const results = await Promise.allSettled([
      reportStatus(t.db, { auditId: id, attempt: 1 }, report),
      reportStatus(t.db, { auditId: id, attempt: 1 }, report),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(code('stale_attempt')(rejected.reason));
    const rows = await t.db.select().from(artifacts).where(eq(artifacts.auditId, id));
    assert.equal(rows.length, 3, 'one row per artifact, not two');
    assert.equal(await statusOf(id), 'built');
  },
);

/** The reply body a refused status report sends the worker. */
async function refusalBody(report: Promise<unknown>): Promise<Record<string, unknown>> {
  const err = await report.then(
    () => assert.fail('expected a refusal'),
    (e: unknown) => e,
  );
  assert.ok(code('stale_attempt')(err));
  const res = errorResponse(err);
  assert.equal(res.status, 409);
  return (await res.json()) as Record<string, unknown>;
}

void test('a stale status reply carries the stored outcome of the attempt', { skip: SKIP_DB }, async () => {
  const saved = await audit('running');
  await t.db.insert(auditAttempts).values({ auditId: saved, attempt: 1, status: 'running', dispatchNonce: 'n' });
  await reportStatus(t.db, { auditId: saved, attempt: 1 }, { status: 'built' });
  assert.deepEqual(await refusalBody(reportStatus(t.db, { auditId: saved, attempt: 1 }, { status: 'built' })), {
    error: 'stale_attempt',
    message: 'this attempt is no longer current',
    auditStatus: 'built',
    auditError: null,
    current: true,
    attemptStatus: 'built',
  });

  const cancelled = await audit('running');
  await t.db.insert(auditAttempts).values({ auditId: cancelled, attempt: 1, status: 'running', dispatchNonce: 'n' });
  await cancelAudit(t.db, internal, cancelled);
  const afterCancel = await refusalBody(reportStatus(t.db, { auditId: cancelled, attempt: 1 }, { status: 'built' }));
  assert.equal(afterCancel.auditStatus, 'cancelled');
  assert.notEqual(afterCancel.attemptStatus, 'built');

  const now = new Date('2026-11-21T10:00:00Z');
  const old = new Date(now.getTime() - REAPER.maxRunMs - 60_000);
  const reaped = await audit('running');
  await t.db
    .insert(auditAttempts)
    .values({ auditId: reaped, attempt: 1, dispatchNonce: 'n', status: 'running', registeredAt: old, heartbeatAt: now });
  await reap(t.db, { state: async () => 'running', cancel: async () => undefined }, { now });
  const afterReap = await refusalBody(reportStatus(t.db, { auditId: reaped, attempt: 1 }, { status: 'built' }));
  assert.equal(afterReap.auditStatus, 'failed');
  assert.equal(afterReap.current, true);
  assert.equal(afterReap.attemptStatus, 'failed');
  assert.match(String(afterReap.auditError), /^stopped after \d+ minutes$/);
});

void test('only a stale_attempt reply carries stored details', async () => {
  const res = errorResponse(new CoreError('conflict', 'busy', { auditStatus: 'built' }));
  assert.deepEqual(await res.json(), { error: 'conflict', message: 'busy' });
});
