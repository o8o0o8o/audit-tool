/**
 * The worker side of the app (§3 "Worker auth"): register binds a run to an attempt and returns a
 * session token; every later call names the attempt by that session. A call from an attempt that is
 * no longer current, or for an audit that has ended, gets `stale_attempt` (409) and the worker stops.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client';
import { artifacts, auditAttempts, audits, sites } from '../../db/schema';
import type { FileStore, WorkerIdentity } from '../platform/types';
import { CoreError } from './errors';
import { checkGuard } from './guard';
import { addAlias, registrableDomainOf } from './sites';
import { randomToken, sha256Hex } from './tokens';

export const RegisterInput = z.object({
  audit_id: z.uuid(),
  attempt: z.number().int().positive(),
  nonce: z.string().min(8),
});

export interface WorkerSession {
  auditId: string;
  attempt: number;
}

export async function registerWorker(
  db: Db,
  identity: WorkerIdentity,
  token: string | null,
  raw: unknown,
  now = new Date(),
) {
  const input = RegisterInput.parse(raw);
  const claims = token ? await identity.verify(token) : null;
  if (!claims) throw new CoreError('unauthorized', 'worker identity not valid');
  if ((claims.id && claims.id !== input.audit_id) || (claims.attempt && claims.attempt !== input.attempt)) {
    throw new CoreError('unauthorized', 'identity was issued for another run');
  }
  const session = randomToken(32);
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ audit: audits, attempt: auditAttempts })
      .from(auditAttempts)
      .innerJoin(audits, eq(audits.id, auditAttempts.auditId))
      .where(and(eq(auditAttempts.auditId, input.audit_id), eq(auditAttempts.attempt, input.attempt)))
      .for('update');
    if (!row || row.attempt.dispatchNonce !== input.nonce) throw new CoreError('unauthorized', 'nonce does not match');
    if (row.audit.currentAttempt !== input.attempt || row.audit.status !== 'dispatched')
      throw new CoreError('stale_attempt', 'attempt is not current');
    if (row.attempt.registeredAt) throw new CoreError('conflict', 'attempt already registered');
    await tx
      .update(auditAttempts)
      .set({
        registeredAt: now,
        heartbeatAt: now,
        sessionHash: sha256Hex(session),
        ghRunId: Number(claims.runId),
        ghRunAttempt: claims.runAttempt,
        status: 'running',
      })
      .where(and(eq(auditAttempts.auditId, input.audit_id), eq(auditAttempts.attempt, input.attempt)));
    await tx
      .update(audits)
      .set({ status: 'running', startedAt: row.audit.startedAt ?? now, phase: 'starting', progressAt: now })
      .where(eq(audits.id, input.audit_id));
    return row.audit;
  });
  const [site] = await db.select({ host: sites.host }).from(sites).where(eq(sites.id, result.siteId));
  return {
    session,
    audit: {
      audit_id: result.id,
      attempt: input.attempt,
      mode: result.mode,
      target_url: result.targetUrl,
      host: site?.host ?? '',
      profile: result.profile,
      options: result.options,
      source: result.source,
      resume_from_attempt: input.attempt > 1 ? input.attempt - 1 : null,
    },
  };
}

/**
 * The refusal of an ended attempt, carrying what is stored for it: a worker whose earlier try of a
 * final status went through tells its own saved status apart from a cancel or the reaper.
 */
async function staleAttempt(db: Pick<Db, 'select'>, s: WorkerSession): Promise<CoreError> {
  const [row] = await db
    .select({ auditStatus: audits.status, error: audits.error, currentAttempt: audits.currentAttempt })
    .from(audits)
    .where(eq(audits.id, s.auditId));
  const current = row?.currentAttempt === s.attempt;
  const [attemptRow] = current
    ? await db
        .select({ status: auditAttempts.status })
        .from(auditAttempts)
        .where(and(eq(auditAttempts.auditId, s.auditId), eq(auditAttempts.attempt, s.attempt)))
    : [];
  return new CoreError('stale_attempt', 'this attempt is no longer current', {
    auditStatus: row?.auditStatus ?? null,
    auditError: row?.error ?? null,
    current,
    attemptStatus: attemptRow?.status ?? null,
  });
}

/** Resolves a session token to its attempt; refuses an old attempt or an ended audit. */
export async function workerSession(db: Db, authorization: string | null | undefined): Promise<WorkerSession> {
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) throw new CoreError('unauthorized', 'missing session');
  const [row] = await db
    .select({
      auditId: auditAttempts.auditId,
      attempt: auditAttempts.attempt,
      current: audits.currentAttempt,
      status: audits.status,
    })
    .from(auditAttempts)
    .innerJoin(audits, eq(audits.id, auditAttempts.auditId))
    .where(eq(auditAttempts.sessionHash, sha256Hex(token)));
  if (!row) throw new CoreError('unauthorized', 'unknown session');
  if (row.attempt !== row.current || !['running', 'dispatched'].includes(row.status)) {
    throw await staleAttempt(db, { auditId: row.auditId, attempt: row.attempt });
  }
  return { auditId: row.auditId, attempt: row.attempt };
}

export async function heartbeat(db: Db, s: WorkerSession, now = new Date()): Promise<void> {
  await db
    .update(auditAttempts)
    .set({ heartbeatAt: now })
    .where(and(eq(auditAttempts.auditId, s.auditId), eq(auditAttempts.attempt, s.attempt)));
}

export const PHASES = [
  'starting',
  'restore',
  'crawl',
  'site-checks',
  'fingerprint',
  'gate',
  'report',
  'phase2',
  'verify',
  'content-research',
  'pdf',
  'build',
  'upload',
] as const;

export const ProgressInput = z.object({
  processed: z.number().int().min(0).nullish(),
  total: z.number().int().min(0).nullish(),
  phase: z.enum(PHASES).nullish(),
});

export async function reportProgress(db: Db, s: WorkerSession, raw: unknown, now = new Date()): Promise<void> {
  const p = ProgressInput.parse(raw);
  await db
    .update(audits)
    .set({
      ...(p.processed != null ? { pagesProcessed: p.processed } : {}),
      ...(p.total != null ? { pagesTotal: p.total } : {}),
      ...(p.phase ? { phase: p.phase } : {}),
      progressAt: now,
    })
    .where(eq(audits.id, s.auditId));
  await heartbeat(db, s, now);
}

export const ARTIFACT_KINDS = [
  'report_html',
  'report_md',
  'report_pdf',
  'report_print_html',
  'report_print_pdf',
  'report_verified_md',
  'report_verified_pdf',
  'content_research_md',
  'content_research_pdf',
  'teaser_md',
  'teaser_pdf',
  'screenshot',
  'evidence',
  'gate_evidence',
  'raw_archive',
] as const;

const ArtifactInput = z.object({
  kind: z.enum(ARTIFACT_KINDS),
  key: z.string().min(1),
  bytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  page_url: z.string().nullish(),
});

export const StatusInput = z.object({
  status: z.enum(['running', 'built', 'succeeded', 'failed', 'cancelled']),
  phase: z.enum(PHASES).nullish(),
  error: z.string().max(2000).nullish(),
  tool_version: z.string().max(40).nullish(),
  model_version: z.string().max(40).nullish(),
  artifacts: z.array(ArtifactInput).max(20000).nullish(),
});

/** Retention (§9): screenshots, other evidence and PDFs expire by source; text never. */
export function artifactExpiry(kind: string, source: string, now: Date): Date | null {
  const expiring = kind === 'screenshot' || kind === 'evidence' || kind.endsWith('_pdf');
  if (!expiring) return null;
  const days = source === 'public' ? 30 : source === 'internal' ? null : 180;
  return days === null ? null : new Date(now.getTime() + days * 86400_000);
}

export async function reportStatus(
  db: Db,
  s: WorkerSession,
  raw: unknown,
  hooks: { onFinished?: (auditId: string) => Promise<void> } = {},
  now = new Date(),
): Promise<{ status: string }> {
  const input = StatusInput.parse(raw);
  const terminal = input.status === 'succeeded' || input.status === 'failed' || input.status === 'cancelled';
  // One transaction with the audit row locked: a worker that retried its status while the first
  // request was still running sends the same report twice; the second waits for the first, then
  // finds the attempt ended and rolls back, so the artifacts are replaced once, never doubled.
  await db.transaction(async (tx) => {
    const [audit] = await tx.select().from(audits).where(eq(audits.id, s.auditId)).for('no key update');
    if (!audit) throw new CoreError('not_found');
    const prefix = `audits/${s.auditId}/${s.attempt}/`;
    if (input.artifacts?.length) {
      const bad = input.artifacts.find((a) => !a.key.startsWith(prefix));
      if (bad) throw new CoreError('invalid_input', `artifact key outside ${prefix}: ${bad.key}`);
      await tx.delete(artifacts).where(
        and(
          eq(artifacts.auditId, s.auditId),
          inArray(
            artifacts.blobKey,
            input.artifacts.map((a) => a.key),
          ),
        ),
      );
      for (let i = 0; i < input.artifacts.length; i += 1000) {
        await tx.insert(artifacts).values(
          input.artifacts.slice(i, i + 1000).map((a) => ({
            auditId: s.auditId,
            kind: a.kind,
            blobKey: a.key,
            bytes: a.bytes,
            sha256: a.sha256,
            pageUrl: a.page_url ?? null,
            createdAt: now,
            expiresAt: artifactExpiry(a.kind, audit.source, now),
          })),
        );
      }
    }
    // Guarded write: a cancel or the reaper may have ended this attempt since the session check.
    const written = await tx
      .update(audits)
      .set({
        status: input.status,
        ...(input.phase ? { phase: input.phase } : {}),
        ...(input.error !== undefined ? { error: input.error ?? null } : {}),
        ...(input.tool_version ? { toolVersion: input.tool_version } : {}),
        ...(input.model_version ? { modelVersion: input.model_version } : {}),
        ...(terminal ? { finishedAt: now } : {}),
        progressAt: now,
      })
      .where(
        and(
          eq(audits.id, s.auditId),
          eq(audits.currentAttempt, s.attempt),
          inArray(audits.status, ['running', 'dispatched']),
        ),
      )
      .returning({ id: audits.id });
    if (!written.length) throw await staleAttempt(tx, s);
    await tx
      .update(auditAttempts)
      .set({ status: input.status, heartbeatAt: now })
      .where(and(eq(auditAttempts.auditId, s.auditId), eq(auditAttempts.attempt, s.attempt)));
  });
  if (terminal) await hooks.onFinished?.(s.auditId);
  return { status: input.status };
}

export type UploadArea = 'audit' | 'checkpoint';

/** Where an attempt may write: its own folder of the audit's files, or of its checkpoint snapshots. */
export const uploadPrefix = (s: WorkerSession, area: UploadArea) =>
  area === 'audit' ? `audits/${s.auditId}/${s.attempt}/` : `checkpoints/${s.auditId}/${s.attempt}/`;

/** `presign`: the store takes uploads directly; the worker asks `url` for an address per file. */
export async function issueWorkerUpload(files: FileStore, s: WorkerSession, area: UploadArea, ttlSeconds = 3600) {
  const prefix = uploadPrefix(s, area);
  return {
    prefix,
    ...(await files.issueUpload(prefix, ttlSeconds)),
    ...(files.presignUpload ? { presign: true } : {}),
  };
}

/**
 * Asked by the worker when the homepage lands on another registrable domain, before it loads
 * anything else. Allowed: the host becomes an alias of the site (reason `redirect`), unless the
 * audit came from the public site (anyone can point a domain of theirs at someone else's), or the
 * host already is a site or an alias (`addAlias` never takes one over).
 */
export async function workerGuard(db: Db, s: WorkerSession, rawHost: unknown) {
  const host = z.string().min(1).max(253).parse(rawHost).toLowerCase();
  const result = await checkGuard(db, host);
  if (result.allowed) {
    const [audit] = await db
      .select({ siteId: audits.siteId, host: sites.host, source: audits.source })
      .from(audits)
      .innerJoin(sites, eq(sites.id, audits.siteId))
      .where(eq(audits.id, s.auditId));
    if (
      audit &&
      audit.source !== 'public' &&
      audit.host !== host &&
      registrableDomainOf(host) !== registrableDomainOf(audit.host)
    ) {
      await addAlias(db, host, audit.siteId, 'redirect');
    }
  }
  return result;
}

/** The newest snapshot manifest among this audit's earlier attempts, for a resumed run. */
export async function latestSnapshot(
  files: FileStore,
  s: WorkerSession,
): Promise<{ attempt: number; manifest: unknown } | null> {
  for (let a = s.attempt - 1; a >= 1; a--) {
    const got = await files.get(`checkpoints/${s.auditId}/${a}/manifest.json`);
    if (got) return { attempt: a, manifest: JSON.parse(await new Response(got.body).text()) };
  }
  return null;
}

/** A snapshot object of an earlier attempt of the same audit, by content hash. */
export async function snapshotObject(files: FileStore, s: WorkerSession, attempt: number, sha: string) {
  if (!/^[0-9a-f]{64}$/.test(sha) || attempt < 1 || attempt >= s.attempt) throw new CoreError('invalid_input');
  const got = await files.get(`checkpoints/${s.auditId}/${attempt}/objects/${sha}`);
  if (!got) throw new CoreError('not_found');
  return got;
}

/** Kinds of the first audit's files a continued audit starts from: the run itself and its page evidence. */
const CONTINUE_KINDS = ['raw_archive', 'screenshot', 'evidence'];

/** The stored files of the audit this one continues, as paths inside the run folder; null when it continues none. */
export async function continueSource(
  db: Db,
  s: WorkerSession,
  now = new Date(),
): Promise<{ audit_id: string; files: { path: string; key: string; bytes: number }[] } | null> {
  const [audit] = await db.select({ options: audits.options }).from(audits).where(eq(audits.id, s.auditId));
  const from = (audit?.options as { continueFrom?: string | null } | null)?.continueFrom;
  if (!from) return null;
  const [parent] = await db.select({ status: audits.status }).from(audits).where(eq(audits.id, from));
  if (parent?.status !== 'succeeded') return null;
  const rows = await db
    .select({ key: artifacts.blobKey, bytes: artifacts.bytes, expiresAt: artifacts.expiresAt })
    .from(artifacts)
    .where(
      and(eq(artifacts.auditId, from), inArray(artifacts.kind, CONTINUE_KINDS), sql`${artifacts.deletedAt} is null`),
    );
  const files = rows
    .filter((r) => !r.expiresAt || r.expiresAt > now)
    .map((r) => ({ path: r.key.replace(/^audits\/[^/]+\/\d+\//, ''), key: r.key, bytes: r.bytes }))
    .filter((f) => f.path !== f.key && !f.path.split('/').includes('..'));
  return { audit_id: from, files };
}

/** One of those files; any other key is refused. */
export async function continueFile(db: Db, files: FileStore, s: WorkerSession, key: string) {
  const source = await continueSource(db, s);
  if (!source?.files.some((f) => f.key === key)) throw new CoreError('forbidden');
  const got = await files.get(key);
  if (!got) throw new CoreError('not_found');
  return got;
}
