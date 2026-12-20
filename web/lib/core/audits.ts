import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client';
import { actionLog, artifacts, audits, IN_PROGRESS_AUDIT_STATUSES, scanQuality, scores, sites } from '../../db/schema';
import {
  AuditMode,
  FULL_ONLY_OPTIONS,
  comparableKey,
  estimateMinutes,
  normalizeRunOptions,
  profileHash,
  type AuditProfile,
  type RunOptions,
} from '@model/run-options';
import type { HostLookup } from '@model/host-check';
import { CoreError } from './errors';
import { checkGuard, isProspectDomain } from './guard';
import { assertPrincipal, hasScope, principalLabel, requireScope, type Principal } from './principal';
import { assertSiteExists, findOrCreateSite, isPrivateHost, normalizeTarget, resolveSites } from './sites';

export const StartAuditInput = z.object({
  url: z.string().min(1).describe('Site (any page of it) or, for mode=page, the page URL'),
  mode: AuditMode,
  preset: z.string().nullish(),
  options: z.record(z.string(), z.unknown()).nullish().describe('RunOptions: perf, visual, pdf, limit, maxPages, …'),
  external_ref: z.string().max(200).nullish().describe("Caller's own reference, e.g. hubspot:company:123"),
  idempotency_key: z.string().max(200).nullish(),
  reuse_if_newer_than_hours: z
    .number()
    .positive()
    .max(24 * 365)
    .nullish(),
  /** Internal only: run a full audit of a prospect without --passive (owner agreed). Logged. */
  active: z.boolean().nullish(),
});
export type StartAuditInput = z.infer<typeof StartAuditInput>;

export type Reused = 'idempotent' | 'in_progress' | 'recent' | null;

export interface StartAuditResult {
  audit_id: string;
  status: string;
  estimate_minutes: number;
  reused: Reused;
}

type AuditRow = typeof audits.$inferSelect;

/** lib/model has its own zod copy, so ZodErrors are recognised by shape, not instanceof. */
export function zodMessage(err: unknown): string {
  const issues = (err as { issues?: { path: PropertyKey[]; message: string }[] })?.issues;
  return Array.isArray(issues)
    ? issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ')
    : String(err);
}

function sourceOf(p: Principal): 'internal' | 'api' {
  return p.kind === 'internal' ? 'internal' : 'api';
}

export const isUniqueViolation = (err: unknown) => {
  const e = (err as { cause?: { code?: string }; code?: string }) ?? {};
  return e.code === '23505' || e.cause?.code === '23505';
};

/** §5 `start_audit`, in the documented order: guard, idempotency, in progress, recent, new. */
export async function startAudit(
  db: Db,
  principal: Principal,
  rawInput: StartAuditInput,
  opts: {
    now?: Date;
    source?: 'internal' | 'api' | 'pipeline' | 'public';
    profile?: AuditProfile;
    allowPrivateTarget?: boolean;
    /** Set by `continueAudit` only: the capped audit to restore and crawl on from. */
    continueFrom?: string;
    /** DNS lookup for the submit check; tests pass their own. */
    lookupHost?: HostLookup;
  } = {},
): Promise<StartAuditResult> {
  const input = StartAuditInput.parse(rawInput);
  const now = opts.now ?? new Date();
  const mode = input.mode;
  if (principal.kind === 'report') throw new CoreError('forbidden');
  requireScope(principal, mode === 'full' ? 'audits:start:full' : 'audits:start:quick');
  if (mode !== 'full' && !hasScope(principal, 'audits:start:quick')) throw new CoreError('forbidden_mode');

  let options: RunOptions;
  try {
    options = normalizeRunOptions(mode, {
      ...(input.options ?? {}),
      ...(input.preset !== undefined ? { preset: input.preset ?? null } : {}),
      // Never from the caller: it names the audit whose stored run the worker is given.
      continueFrom: opts.continueFrom ?? null,
    });
  } catch (err) {
    throw new CoreError('invalid_input', zodMessage(err));
  }
  if (FULL_ONLY_OPTIONS.some((k) => options[k]) && !hasScope(principal, 'audits:start:full')) {
    throw new CoreError('forbidden_mode', 'LLM, verify and content research need audits:start:full');
  }
  if (options.pdf) requireScope(principal, 'audits:pdf');
  if (input.active && principal.kind !== 'internal')
    throw new CoreError('forbidden', 'active audits are internal only');

  const target = normalizeTarget(input.url, mode === 'page');
  // Every caller (form, API, MCP) is refused a local or private target; local mode audits fixtures.
  if (process.env.PLATFORM_MODE !== 'local' && !opts.allowPrivateTarget && isPrivateHost(target.host))
    throw new CoreError('invalid_input', 'url must not point at localhost or a private network');
  await assertSiteExists(target.host, opts.lookupHost);
  // 1. Scan guard.
  const guard = await checkGuard(db, target.host);
  if (!guard.allowed) throw new CoreError('do_not_contact', `${guard.registrableDomain} must not be scanned`);

  const site = await findOrCreateSite(db, target.host);
  if (mode === 'full' && (await isProspectDomain(db, target.host))) {
    if (input.active) {
      await db.insert(actionLog).values({
        principal: principalLabel(principal),
        action: 'active_audit_of_prospect',
        target: target.host,
        at: now,
      });
    } else options = { ...options, passive: true };
  }
  const profile: AuditProfile = opts.profile ?? 'standard';
  const hash = profileHash(mode, profile, options);
  const clientId = principal.kind === 'client' ? principal.clientId : null;
  const estimate = estimateMinutes(mode, options);
  const result = (row: Pick<AuditRow, 'id' | 'status'>, reused: Reused): StartAuditResult => ({
    audit_id: row.id,
    status: row.status,
    estimate_minutes: estimate,
    reused,
  });

  // 2. Same idempotency key from this client.
  const byKey = async () =>
    input.idempotency_key && clientId
      ? (
          await db
            .select()
            .from(audits)
            .where(and(eq(audits.createdByClientId, clientId), eq(audits.idempotencyKey, input.idempotency_key)))
        )[0]
      : undefined;
  // 3. This client's audit of the same site and profile still in progress (a stalled one resumes).
  const inProgress = async () =>
    (
      await db
        .select()
        .from(audits)
        .where(
          and(
            clientId ? eq(audits.createdByClientId, clientId) : sql`${audits.createdByClientId} is null`,
            eq(audits.siteId, site.id),
            eq(audits.profileHash, hash),
            inArray(audits.status, [...IN_PROGRESS_AUDIT_STATUSES]),
          ),
        )
        .limit(1)
    )[0];

  const k = await byKey();
  if (k) return result(k, 'idempotent');
  const p = clientId ? await inProgress() : undefined;
  if (p) return result(p, 'in_progress');

  // 4. A recent succeeded audit of the same site and profile, from any source, not blocked.
  if (input.reuse_if_newer_than_hours) {
    const since = new Date(now.getTime() - input.reuse_if_newer_than_hours * 3600_000);
    const [recent] = await db
      .select({ id: audits.id, status: audits.status })
      .from(audits)
      .leftJoin(scanQuality, eq(scanQuality.auditId, audits.id))
      .where(
        and(
          eq(audits.siteId, site.id),
          eq(audits.profileHash, hash),
          eq(audits.status, 'succeeded'),
          gt(audits.finishedAt, since),
          or(sql`${scanQuality.state} is null`, ne(scanQuality.state, 'blocked')),
        ),
      )
      .orderBy(desc(audits.finishedAt))
      .limit(1);
    if (recent) return result(recent, 'recent');
  }

  // 5. A new audit. Two calls at the same moment: the unique indexes refuse the second insert.
  const id = randomUUID();
  try {
    await db.insert(audits).values({
      id,
      siteId: site.id,
      mode,
      targetUrl: target.url,
      preset: options.preset,
      options,
      profile,
      profileHash: hash,
      comparableKey: comparableKey(mode, profile, options),
      status: 'queued',
      source: opts.source ?? sourceOf(principal),
      createdByClientId: clientId,
      // The person at the form, or the owner of a personal key.
      createdByAdminId:
        (principal.kind === 'internal' || principal.kind === 'client' ? principal.adminId : null) ?? null,
      externalRef: input.external_ref ?? null,
      idempotencyKey: input.idempotency_key ?? null,
      createdAt: now,
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const again = (await byKey()) ?? (await inProgress());
    if (again)
      return result(
        again,
        again.idempotencyKey === input.idempotency_key && input.idempotency_key ? 'idempotent' : 'in_progress',
      );
    throw err;
  }
  return result({ id, status: 'queued' }, null);
}

// ── Reads ────────────────────────────────────────────────────────────────────

function canReadAudit(p: Principal, auditId: string): boolean {
  assertPrincipal(p);
  if (p.kind === 'report') return p.auditId === auditId;
  return hasScope(p, 'audits:read');
}

export async function getAuditRow(db: Db, auditId: string): Promise<AuditRow | null> {
  if (!z.uuid().safeParse(auditId).success) return null;
  const [row] = await db.select().from(audits).where(eq(audits.id, auditId));
  return row ?? null;
}

export interface AuditView {
  audit_id: string;
  domain: string;
  target_url: string;
  mode: string;
  preset: string | null;
  profile: string;
  source: string;
  status: string;
  phase: string | null;
  progress: { processed: number | null; total: number | null; updated_at: string | null };
  options: unknown;
  external_ref: string | null;
  attempt: number;
  error: string | null;
  load_blocked: string | null;
  tool_version: string | null;
  model_version: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  scan_quality: string | null;
  scores: Record<string, number | null>;
  /** The page cap stopped the crawl; such an audit can be continued. */
  page_cap: { cap: number; pages_loaded: number | null; sitemap_held: number | null } | null;
  continued_from: string | null;
  /** When retention deleted this audit's page data; findings, scores and reports remain. */
  pages_dropped_at: string | null;
  artifacts: { id: string; kind: string; key: string; bytes: number }[];
  links: { internal: string };
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function pageCapView(raw: unknown): AuditView['page_cap'] {
  const c = raw as { cap?: unknown; pagesLoaded?: unknown; sitemapHeld?: unknown } | null;
  if (!c || typeof c.cap !== 'number') return null;
  return {
    cap: c.cap,
    pages_loaded: typeof c.pagesLoaded === 'number' ? c.pagesLoaded : null,
    sitemap_held: typeof c.sitemapHeld === 'number' ? c.sitemapHeld : null,
  };
}

export async function getAudit(db: Db, principal: Principal, auditId: string): Promise<AuditView> {
  if (!canReadAudit(principal, auditId)) throw new CoreError('forbidden', 'missing scope audits:read');
  const row = await getAuditRow(db, auditId);
  if (!row) throw new CoreError('not_found', 'audit not found');
  const [site] = await db.select({ host: sites.host }).from(sites).where(eq(sites.id, row.siteId));
  const scoreRows = await db.select().from(scores).where(eq(scores.auditId, row.id));
  const [quality] = await db
    .select({ state: scanQuality.state })
    .from(scanQuality)
    .where(eq(scanQuality.auditId, row.id));
  const files = await db
    .select({ id: artifacts.id, kind: artifacts.kind, key: artifacts.blobKey, bytes: artifacts.bytes })
    .from(artifacts)
    .where(and(eq(artifacts.auditId, row.id), sql`${artifacts.deletedAt} is null`, ne(artifacts.kind, 'evidence')));
  return {
    audit_id: row.id,
    domain: site?.host ?? '',
    target_url: row.targetUrl,
    mode: row.mode,
    preset: row.preset,
    profile: row.profile,
    source: row.source,
    status: row.status,
    phase: row.phase,
    progress: { processed: row.pagesProcessed, total: row.pagesTotal, updated_at: iso(row.progressAt) },
    options: row.options,
    external_ref: row.externalRef,
    attempt: row.currentAttempt,
    error: row.error,
    load_blocked: row.loadBlocked,
    tool_version: row.toolVersion,
    model_version: row.modelVersion,
    created_at: row.createdAt.toISOString(),
    started_at: iso(row.startedAt),
    finished_at: iso(row.finishedAt),
    scan_quality: quality?.state ?? null,
    scores: Object.fromEntries(scoreRows.map((s) => [s.category, s.score])),
    page_cap: pageCapView(row.pageCap),
    continued_from: (row.options as { continueFrom?: string | null } | null)?.continueFrom ?? null,
    pages_dropped_at: iso(row.pagesDroppedAt),
    artifacts: files.filter((f) => f.kind !== 'screenshot'),
    links: { internal: `/internal/audits/${row.id}` },
  };
}

export const ListAuditsInput = z.object({
  domain: z.string().nullish(),
  mode: AuditMode.nullish(),
  status: z.string().nullish(),
  source: z.enum(['public', 'internal', 'api', 'pipeline']).nullish(),
  external_ref: z.string().nullish(),
  since: z.string().datetime({ offset: true }).nullish(),
  limit: z.number().int().min(1).max(500).nullish(),
});

export async function listAudits(db: Db, principal: Principal, raw: z.infer<typeof ListAuditsInput> = {}) {
  requireScope(principal, 'audits:read');
  const input = ListAuditsInput.parse(raw);
  const where: SQL[] = [];
  if (input.domain) {
    const found = await resolveSites(db, input.domain);
    if (!found.length) return [];
    where.push(
      inArray(
        audits.siteId,
        found.map((s) => s.id),
      ),
    );
  }
  if (input.mode) where.push(eq(audits.mode, input.mode));
  if (input.status) where.push(eq(audits.status, input.status));
  if (input.source) where.push(eq(audits.source, input.source));
  if (input.external_ref) where.push(eq(audits.externalRef, input.external_ref));
  if (input.since) where.push(gt(audits.createdAt, new Date(input.since)));
  const rows = await db
    .select({
      audit_id: audits.id,
      domain: sites.host,
      target_url: audits.targetUrl,
      mode: audits.mode,
      preset: audits.preset,
      source: audits.source,
      status: audits.status,
      phase: audits.phase,
      pages_processed: audits.pagesProcessed,
      pages_total: audits.pagesTotal,
      external_ref: audits.externalRef,
      created_at: audits.createdAt,
      finished_at: audits.finishedAt,
      legacy_run_id: audits.legacyRunId,
      page_cap: audits.pageCap,
    })
    .from(audits)
    .innerJoin(sites, eq(sites.id, audits.siteId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(audits.createdAt))
    .limit(input.limit ?? 50);
  return rows.map((r) => ({
    ...r,
    created_at: r.created_at.toISOString(),
    finished_at: iso(r.finished_at),
    page_cap: pageCapView(r.page_cap),
  }));
}

export const ContinueAuditInput = z.object({
  audit_id: z.uuid(),
  /** The new page cap: more than the cap that stopped the audit, or 0 for none. Default: twice that cap. */
  max_pages: z.number().int().min(0).max(100000).nullish(),
});

/**
 * Continues a full audit the page cap stopped: a new audit of the same site with the same options
 * and a higher cap. Its worker restores the stored run of the first audit and loads only the pages
 * not loaded yet. The first audit stays as it is.
 */
export async function continueAudit(
  db: Db,
  principal: Principal,
  raw: z.infer<typeof ContinueAuditInput>,
  opts: { now?: Date } = {},
): Promise<StartAuditResult> {
  if (principal.kind === 'report') throw new CoreError('forbidden');
  requireScope(principal, 'audits:start:full');
  requireScope(principal, 'audits:read');
  const input = ContinueAuditInput.parse(raw);
  const row = await getAuditRow(db, input.audit_id);
  if (!row) throw new CoreError('not_found', 'audit not found');
  if (row.mode !== 'full') throw new CoreError('invalid_input', 'only a full audit can be continued');
  if (row.status !== 'succeeded') throw new CoreError('audit_not_ready', 'the audit has not succeeded');
  const cap = pageCapView(row.pageCap);
  if (!cap) throw new CoreError('invalid_input', 'the page cap did not stop this audit; there is nothing to continue');
  const maxPages = input.max_pages ?? Math.min(cap.cap * 2, 100000);
  if (maxPages !== 0 && maxPages <= cap.cap)
    throw new CoreError('invalid_input', `max_pages must be more than ${cap.cap}, or 0 for no cap`);
  const [archive] = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.auditId, row.id), eq(artifacts.kind, 'raw_archive'), sql`${artifacts.deletedAt} is null`))
    .limit(1);
  if (!archive) throw new CoreError('not_generated', 'the stored run of this audit is no longer kept');
  // One continuation at a time: a second request gets the one already queued or running.
  const [running] = await db
    .select({ id: audits.id, status: audits.status })
    .from(audits)
    .where(
      and(
        eq(audits.siteId, row.siteId),
        sql`${audits.options}->>'continueFrom' = ${row.id}`,
        inArray(audits.status, [...IN_PROGRESS_AUDIT_STATUSES]),
      ),
    )
    .limit(1);
  if (running) return { audit_id: running.id, status: running.status, estimate_minutes: 0, reused: 'in_progress' };
  const { continueFrom: _earlier, ...parentOptions } = (row.options ?? {}) as Record<string, unknown>;
  return startAudit(
    db,
    principal,
    { url: row.targetUrl, mode: 'full', options: { ...parentOptions, maxPages } },
    { now: opts.now, profile: row.profile as AuditProfile, continueFrom: row.id },
  );
}

export const TERMINAL_STATUSES = ['succeeded', 'failed', 'cancelled'] as const;

/** Only the client that started the audit (with audits:cancel), or internal. */
export async function cancelAudit(
  db: Db,
  principal: Principal,
  auditId: string,
  deps: {
    cancelRun?: (auditId: string, attempt: number) => Promise<void>;
    onFinished?: (auditId: string) => Promise<void>;
  } = {},
  now = new Date(),
): Promise<{ audit_id: string; status: string }> {
  requireScope(principal, 'audits:cancel');
  const row = await getAuditRow(db, auditId);
  if (!row) throw new CoreError('not_found', 'audit not found');
  if (principal.kind === 'client' && row.createdByClientId !== principal.clientId)
    throw new CoreError('forbidden', 'not your audit');
  if ((TERMINAL_STATUSES as readonly string[]).includes(row.status)) return { audit_id: row.id, status: row.status };
  const done = await db
    .update(audits)
    .set({ status: 'cancelled', error: 'cancelled', finishedAt: now })
    .where(and(eq(audits.id, row.id), notInArray(audits.status, [...TERMINAL_STATUSES])))
    .returning({ id: audits.id });
  if (!done.length) {
    // It ended while this request was in flight: report what it became, queue no second webhook.
    const after = await getAuditRow(db, auditId);
    return { audit_id: row.id, status: after?.status ?? row.status };
  }
  if (row.currentAttempt > 0 && deps.cancelRun) await deps.cancelRun(row.id, row.currentAttempt).catch(() => {});
  await deps.onFinished?.(row.id);
  return { audit_id: row.id, status: 'cancelled' };
}

// ── Waiting for an audit ────────────────────────────────────────────────────

/** Time a run needs after the last page: site checks, reports, model build, upload, load. */
const TAIL_SECONDS = { full: 150, quick: 60, page: 40 } as const;

/**
 * Seconds until the audit is expected to end, from what the row says now: the crawl's own pace once
 * pages are counted, the start estimate before that. Null when it cannot be told (not started yet
 * and no estimate); 0 when it has ended. An estimate, not a promise.
 */
export function auditEtaSeconds(view: AuditView, now = new Date()): number | null {
  if ((TERMINAL_STATUSES as readonly string[]).includes(view.status)) return 0;
  const mode = view.mode as keyof typeof TAIL_SECONDS;
  const tail = TAIL_SECONDS[mode] ?? 60;
  if (['built', 'loading'].includes(view.status)) return 20;
  const started = view.started_at ? new Date(view.started_at).getTime() : null;
  const { processed, total } = view.progress;
  if (started && total && processed && processed > 0 && processed < total) {
    const elapsed = Math.max(1, (now.getTime() - started) / 1000);
    return Math.round((elapsed * (total - processed)) / processed + tail);
  }
  if (started && total && processed && processed >= total) return tail;
  let minutes: number;
  try {
    minutes = estimateMinutes(
      view.mode as 'full' | 'quick' | 'page',
      normalizeRunOptions(view.mode as 'full', view.options ?? {}),
    );
  } catch {
    return null;
  }
  const since = started ?? new Date(view.created_at).getTime();
  return Math.max(30, Math.round(minutes * 60 - (now.getTime() - since) / 1000));
}

export const WAIT_MAX_SECONDS = 280;
export const WAIT_DEFAULT_SECONDS = 50;

/**
 * The answer of a wait: only what the caller needs to decide what to do next. It is deliberately
 * small (no options, no file list): an assistant pays for every field of every call.
 */
export interface WaitResult {
  audit_id: string;
  domain: string;
  mode: string;
  status: string;
  finished: boolean;
  phase: string | null;
  pages: { processed: number | null; total: number | null };
  /** Estimated seconds left; null when unknown. */
  eta_seconds: number | null;
  /** What the caller should do now, so an assistant does not call in a loop. */
  next_step: string;
  /** Present once finished. */
  scores?: Record<string, number | null>;
  scan_quality?: string | null;
  error?: string | null;
}

/**
 * Holds the call until the audit ends or `timeoutSeconds` pass (at most 280: the route may run for
 * 300), reading the row every few seconds. The answer carries an estimate of the time left and what
 * to do next: wait once more when the end is near, or tell the user and come back when it is far.
 */
export async function waitForAudit(
  db: Db,
  principal: Principal,
  auditId: string,
  opts: { timeoutSeconds?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<WaitResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeout = Math.min(WAIT_MAX_SECONDS, Math.max(1, opts.timeoutSeconds ?? WAIT_DEFAULT_SECONDS));
  const until = now() + timeout * 1000;
  const pollMs = opts.pollMs ?? 3000;
  if (!canReadAudit(principal, auditId)) throw new CoreError('forbidden', 'missing scope audits:read');
  const isEnd = (status: string) => (TERMINAL_STATUSES as readonly string[]).includes(status);
  for (;;) {
    // Each poll reads the audit's row only; the whole view is built once, for the answer.
    const row = await getAuditRow(db, auditId);
    if (!row) throw new CoreError('not_found', 'audit not found');
    if (isEnd(row.status) || now() >= until) {
      const view = await getAudit(db, principal, auditId);
      const finished = isEnd(view.status);
      const eta = auditEtaSeconds(view, new Date(now()));
      return {
        audit_id: view.audit_id,
        domain: view.domain,
        mode: view.mode,
        status: view.status,
        finished,
        phase: finished ? null : view.phase,
        pages: { processed: view.progress.processed, total: view.progress.total },
        eta_seconds: eta,
        next_step: nextStep(view, finished, eta),
        ...(finished ? { scores: view.scores, scan_quality: view.scan_quality, error: view.error } : {}),
      };
    }
    await sleep(Math.min(pollMs, Math.max(0, until - now())));
  }
}

function nextStep(view: AuditView, finished: boolean, eta: number | null): string {
  if (finished) {
    return view.status === 'succeeded'
      ? 'Finished. Read the results: get_lead_summary, list_findings or get_report_url.'
      : `Ended as ${view.status}${view.error ? ` (${view.error})` : ''}. Nothing more to wait for.`;
  }
  if (eta !== null && eta <= WAIT_MAX_SECONDS - 20) {
    const t = Math.min(WAIT_MAX_SECONDS, eta + 30);
    return `About ${eta} s left. Call wait_for_audit once more with timeout_seconds=${t}; it should end within that call.`;
  }
  const minutes = eta === null ? null : Math.max(1, Math.round(eta / 60));
  return (
    `${minutes === null ? 'It has not started yet, so the time left is unknown' : `About ${minutes} min left`}. ` +
    'Do not call in a loop. Tell the user how long it will take; if they want to wait, call wait_for_audit with ' +
    `timeout_seconds=${WAIT_MAX_SECONDS} (each call holds up to that long), otherwise check later with get_audit.`
  );
}
