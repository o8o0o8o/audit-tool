/** Fixes from the web platform review (2026-12-10): aliases, imports, stalled audits, loader, sessions, jobs, public scans. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createTestDb, eq, SKIP_DB, type TestDb } from './db-harness';
import { FakeDispatcher, SECRET, tempStore, writeFixtureRun } from './helpers';
import {
  actionLog,
  admins,
  auditAttempts,
  audits,
  jobs,
  siteAliases,
  sites,
  webhookDeliveries,
} from '../../web/db/schema';
import {
  activeSessionPrincipal,
  authenticateApiKey,
  createApiKey,
  hashPassword,
  login,
  upsertAdmin,
} from '../../web/lib/core/auth';
import { startAudit } from '../../web/lib/core/audits';
import { hasOpenWork } from '../../web/lib/core/cron-gate';
import { beginImport } from '../../web/lib/core/imports';
import { finishJob } from '../../web/lib/core/jobs';
import { createClientKey } from '../../web/lib/core/keys';
import { loadAudit } from '../../web/lib/core/loader';
import { internalPrincipal, type Principal } from '../../web/lib/core/principal';
import { startPublicScan } from '../../web/lib/core/public';
import { dispatchNext } from '../../web/lib/core/queue';
import { reap } from '../../web/lib/core/reaper';
import { addAlias, findOrCreateSite, findSiteByHost, resolveSites } from '../../web/lib/core/sites';
import { registerWorker, workerGuard, workerSession } from '../../web/lib/core/worker';
import { LocalWorkerIdentity } from '../../web/lib/platform/local/identity';
import { buildAuditModel } from '../../lib/model/build/build-audit-model';

let t: TestDb;
const files = tempStore();
const identity = new LocalWorkerIdentity(SECRET);
const caps = { public: 5, api: 5, internal: 5, pipeline: 5 };
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => {
  await t?.close();
  files.cleanup();
});

async function clientPrincipal(name: string, scopes: Parameters<typeof createApiKey>[1]['scopes']): Promise<Principal> {
  const k = await createApiKey(t.db, { name, scopes, rateLimitPerHour: 1000 });
  return authenticateApiKey(t.db, `Bearer ${k.key}`);
}

/** Starts, dispatches and registers an audit; returns its worker session. */
async function runningAudit(
  principal: Principal,
  url: string,
  opts: Parameters<typeof startAudit>[3] = {},
  at = new Date(),
) {
  const s = await startAudit(t.db, principal, { url, mode: 'quick' }, opts);
  const fake = new FakeDispatcher();
  await dispatchNext(t.db, { dispatcher: fake }, { caps, now: at });
  const req = fake.requests.find((r) => r.id === s.audit_id)!;
  const token = identity.issue({
    runId: String(Math.floor(Math.random() * 1e9)),
    runAttempt: 1,
    id: req.id,
    attempt: req.attempt,
  });
  const reg = await registerWorker(
    t.db,
    identity,
    token,
    { audit_id: s.audit_id, attempt: req.attempt, nonce: req.nonce },
    at,
  );
  return { id: s.audit_id, session: await workerSession(t.db, `Bearer ${reg.session}`) };
}

void test(
  'aliases: never re-pointed, never over a site of its own; a public scan adds none',
  { skip: SKIP_DB },
  async () => {
    const victim = await findOrCreateSite(t.db, 'victim.example');
    const owner = await findOrCreateSite(t.db, 'owner.example');
    const attacker = await findOrCreateSite(t.db, 'attacker.example');

    assert.equal(await addAlias(t.db, 'victim.example', attacker.id, 'redirect'), false, 'a site of its own');
    assert.equal((await findSiteByHost(t.db, 'victim.example'))!.id, victim.id);

    assert.equal(await addAlias(t.db, 'www.owner.example', owner.id, 'www'), true);
    assert.equal(await addAlias(t.db, 'www.owner.example', attacker.id, 'redirect'), false, 'not re-pointed');
    assert.equal((await resolveSites(t.db, 'www.owner.example'))[0]!.id, owner.id);

    // An alias written before this fix that shadows a real site: the site's own row wins.
    await t.db.insert(siteAliases).values({ host: 'shadowed.example', siteId: attacker.id, reason: 'redirect' });
    const shadowed = await t.db
      .insert(sites)
      .values({ host: 'shadowed.example', registrableDomain: 'shadowed.example' })
      .returning();
    assert.equal((await findSiteByHost(t.db, 'shadowed.example'))!.id, shadowed[0]!.id);

    // The worker's redirect guard: a public scan's redirect makes no alias, an internal one does.
    const pub = await runningAudit(internalPrincipal('public-site'), 'redirector.example', {
      source: 'public',
      profile: 'public',
    });
    assert.equal((await workerGuard(t.db, pub.session, 'landing-public.example')).allowed, true);
    assert.equal(
      (await t.db.select().from(siteAliases).where(eq(siteAliases.host, 'landing-public.example'))).length,
      0,
    );
    const own = await runningAudit(internalPrincipal(), 'moved.example');
    await workerGuard(t.db, own.session, 'moved-new.example');
    const [alias] = await t.db.select().from(siteAliases).where(eq(siteAliases.host, 'moved-new.example'));
    assert.ok(alias, 'an internal audit records the redirect');
    // ...but never takes over a host that is a site already.
    await workerGuard(t.db, own.session, 'victim.example');
    assert.equal((await findSiteByHost(t.db, 'victim.example'))!.id, victim.id);
  },
);

void test(
  'pipeline import: never stalled, requeued or dispatched; fails when never completed',
  { skip: SKIP_DB },
  async () => {
    const pipeline = await clientPrincipal('pipe-import', ['audits:publish']);
    const t0 = new Date('2026-12-01T10:00:00Z');
    const begun = await beginImport(t.db, files.store, pipeline, { url: 'prospect-import.example', mode: 'full' }, t0);
    const fake = new FakeDispatcher();
    // A long upload: well past the heartbeat limit.
    let r = await reap(t.db, fake, { now: new Date(t0.getTime() + 60 * 60_000) });
    assert.deepEqual([r.stalled, r.redispatched, r.failed], [[], [], []]);
    await reap(t.db, fake, { now: new Date(t0.getTime() + 61 * 60_000) });
    assert.equal((await t.db.select().from(audits).where(eq(audits.id, begun.audit_id)))[0]!.status, 'running');
    assert.deepEqual(fake.cancelled, []);

    // Even a queued pipeline row (written by older code) is never handed to a worker.
    await t.db.update(audits).set({ status: 'queued' }).where(eq(audits.id, begun.audit_id));
    assert.deepEqual(await dispatchNext(t.db, { dispatcher: fake }, { caps }), []);
    assert.deepEqual(fake.requests, []);
    await t.db.update(audits).set({ status: 'running' }).where(eq(audits.id, begun.audit_id));

    r = await reap(t.db, fake, { now: new Date(t0.getTime() + 7 * 3600_000) });
    assert.deepEqual(r.failed, [begun.audit_id]);
    const [row] = await t.db.select().from(audits).where(eq(audits.id, begun.audit_id));
    assert.equal(row!.status, 'failed');
    assert.equal(row!.error, 'import not completed');
  },
);

void test(
  'stalled audit: open work for the idle gate; a second start returns it; a taken slot ends it',
  { skip: SKIP_DB },
  async () => {
    await t.db.delete(audits);
    const svc = await clientPrincipal('svc-stall', ['audits:read', 'audits:start:quick']);
    const t0 = new Date('2026-12-02T10:00:00Z');
    const a = await runningAudit(svc, 'stall.example', {}, t0);
    const fake = new FakeDispatcher();
    const r = await reap(t.db, fake, { now: new Date(t0.getTime() + 11 * 60_000) });
    assert.deepEqual(r.stalled, [a.id]);
    assert.equal(await hasOpenWork(t.db), true, 'a stalled audit keeps the crons awake until it is requeued');

    const again = await startAudit(t.db, svc, { url: 'stall.example', mode: 'quick' });
    assert.deepEqual([again.audit_id, again.reused], [a.id, 'in_progress']);

    // A newer audit already holds the slot (data from before this fix): the stalled one ends, the reaper goes on.
    const [row] = await t.db.select().from(audits).where(eq(audits.id, a.id));
    const newer = randomUUID();
    await t.db.insert(audits).values({ ...row!, id: newer, status: 'queued', currentAttempt: 0, idempotencyKey: null });
    const finished: string[] = [];
    const r2 = await reap(t.db, fake, {
      now: new Date(t0.getTime() + 12 * 60_000),
      onFinished: async (id) => void finished.push(id),
    });
    assert.deepEqual(r2.failed, [a.id]);
    assert.deepEqual(finished, [a.id]);
    const [ended] = await t.db.select().from(audits).where(eq(audits.id, a.id));
    assert.equal(ended!.status, 'failed');
    assert.match(ended!.error ?? '', /superseded/);
    const [attempt] = await t.db.select().from(auditAttempts).where(eq(auditAttempts.auditId, a.id));
    assert.equal(attempt!.status, 'superseded');
  },
);

async function builtAudit(domain: string) {
  const run = writeFixtureRun({ domain, lead: true });
  const id = randomUUID();
  const site = await findOrCreateSite(t.db, domain);
  await t.db.insert(audits).values({
    id,
    siteId: site.id,
    mode: 'quick',
    targetUrl: `https://${domain}`,
    profile: 'standard',
    profileHash: randomUUID(),
    comparableKey: 'k',
    status: 'built',
    source: 'internal',
    currentAttempt: 1,
    finishedAt: new Date(),
  });
  const model = buildAuditModel({ runDir: run.runDir, auditId: id });
  await files.store.put(`audits/${id}/1/model/site.json.gz`, gzipSync(JSON.stringify(model)));
  run.cleanup();
  return id;
}

void test(
  'loader: two loaders at once report the audit once; a cancel during loading is not followed by a success',
  { skip: SKIP_DB },
  async () => {
    const id = await builtAudit('double-load.example');
    const finished: string[] = [];
    const onFinished = async (x: string) => void finished.push(x);
    const results = await Promise.all([
      loadAudit(t.db, files.store, id, { onFinished }),
      loadAudit(t.db, files.store, id, { onFinished }),
    ]);
    assert.deepEqual(finished, [id], 'one audit.succeeded');
    assert.deepEqual(results.map((x) => x.outcome).sort(), ['skipped', 'succeeded']);

    const cancelled = await builtAudit('cancel-load.example');
    await assert.rejects(loadAudit(t.db, files.store, cancelled, { failAfterChunks: 1 }), /simulated/);
    await t.db.update(audits).set({ status: 'cancelled' }).where(eq(audits.id, cancelled));
    const after: string[] = [];
    const res = await loadAudit(t.db, files.store, cancelled, { onFinished: async (x) => void after.push(x) });
    assert.equal(res.outcome, 'skipped');
    assert.deepEqual(after, []);
    assert.equal((await t.db.select().from(audits).where(eq(audits.id, cancelled)))[0]!.status, 'cancelled');
  },
);

void test(
  'sessions: end when the admin is disabled, the password changes, or (shared) once admins exist',
  { skip: SKIP_DB },
  async () => {
    await t.db.delete(admins);
    const NOW = new Date('2026-12-03T10:00:00Z');
    const cfg = { passwordHash: hashPassword('shared password 123'), sessionSecret: SECRET };
    const shared = await login(t.db, { password: 'shared password 123', ip: '10.9.0.1' }, cfg, NOW);
    assert.ok(await activeSessionPrincipal(t.db, shared, SECRET, NOW));

    const ann = await upsertAdmin(t.db, { email: 'ann@review.example', password: 'ann password 123' });
    assert.equal(
      await activeSessionPrincipal(t.db, shared, SECRET, NOW),
      null,
      'the shared password no longer logs in',
    );

    const cookie = await login(
      t.db,
      { email: 'ann@review.example', password: 'ann password 123', ip: '10.9.0.2' },
      cfg,
      NOW,
    );
    const p = await activeSessionPrincipal(t.db, cookie, SECRET, NOW);
    assert.equal(p?.kind === 'internal' && p.adminId, ann.id);

    // Key management names the person in the log.
    await createClientKey(t.db, p!, { name: 'review-key', scopes: 'audits:read' });
    const [logged] = await t.db.select().from(actionLog).where(eq(actionLog.action, 'key_created'));
    assert.equal(logged!.principal, 'admin:ann@review.example');

    await t.db.update(admins).set({ disabledAt: NOW }).where(eq(admins.id, ann.id));
    assert.equal(await activeSessionPrincipal(t.db, cookie, SECRET, NOW), null, 'disabled: the session ends at once');

    // Enabled again with a new password: the session opened with the old one stays dead; a new login works.
    await upsertAdmin(t.db, { email: 'ann@review.example', password: 'ann newer password 1' });
    assert.equal(await activeSessionPrincipal(t.db, cookie, SECRET, NOW), null);
    const fresh = await login(
      t.db,
      { email: 'ann@review.example', password: 'ann newer password 1', ip: '10.9.0.3' },
      cfg,
      NOW,
    );
    assert.ok(await activeSessionPrincipal(t.db, fresh, SECRET, NOW));
  },
);

void test('PDF job: pdf.ready only for a stored PDF, and only once', { skip: SKIP_DB }, async () => {
  const site = await findOrCreateSite(t.db, 'pdf-job.example');
  const auditId = randomUUID();
  await t.db.insert(audits).values({
    id: auditId,
    siteId: site.id,
    mode: 'quick',
    targetUrl: 'https://pdf-job.example',
    profile: 'standard',
    profileHash: randomUUID(),
    comparableKey: 'k',
    status: 'succeeded',
    source: 'internal',
    currentAttempt: 1,
  });
  const job = async () =>
    (
      await t.db
        .insert(jobs)
        .values({ type: 'render-pdf', auditId, kind: 'pdf', status: 'running', tries: 1 })
        .returning()
    )[0]!;
  const ready: string[] = [];
  const hooks = { onPdfReady: async (id: string) => void ready.push(id) };

  const noFile = await job();
  const s1 = { jobId: noFile.id, auditId, attempt: 1, kind: 'pdf' as const };
  assert.deepEqual(await finishJob(t.db, s1, { status: 'done' }, hooks), { status: 'failed' });
  assert.deepEqual(ready, [], 'done without a file is a failed job: no pdf.ready');

  const good = await job();
  const s2 = { jobId: good.id, auditId, attempt: 1, kind: 'pdf' as const };
  const artifact = { key: `audits/${auditId}/1/audit-report.pdf`, bytes: 10, sha256: 'b'.repeat(64) };
  assert.deepEqual(await finishJob(t.db, s2, { status: 'done', artifact }, hooks), { status: 'done' });
  assert.deepEqual(ready, [good.id]);
  await assert.rejects(finishJob(t.db, s2, { status: 'done', artifact }, hooks), /ended/);
  assert.deepEqual(ready, [good.id], 'a second report of an ended job sends nothing');
  assert.equal((await t.db.select().from(webhookDeliveries)).length, 0);
});

void test(
  'public scan: same site reused (www or not), another host is a new scan, two at once start one',
  { skip: SKIP_DB },
  async () => {
    let n = 0;
    const scan = (url: string, limits = {}) =>
      startPublicScan(
        t.db,
        { url, mode: 'quick', token: 'tok' },
        { ip: `198.51.100.${++n}`, botCheck: async () => true, ipSecret: SECRET, limits },
      );
    const [a, b] = await Promise.all([scan('together.example'), scan('https://www.together.example/x')]);
    assert.equal(a.audit_id, b.audit_id, 'one audit for two requests at the same moment');
    const blog = await scan('blog.together.example');
    assert.notEqual(blog.audit_id, a.audit_id, 'another host is not the apex report');
    await assert.rejects(scan('shop.together.example', { quickPerDomainPerDay: 2 }), /enough scans/);
  },
);
