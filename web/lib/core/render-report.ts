/**
 * Renders an audit's HTML report on view, from the database, with the current report and scoring
 * code. Input: the audit row (preset, sections), `audit_run_data` (manifest, metadata, analysis,
 * incoming links), the `pages` rows, the History (earlier audits of the same site and settings) and
 * the screenshots in the file store. The result is cached per audit, per version of the report code
 * and per length of the history, so a change to the generator shows on the next view.
 *
 * The renderer is the audit tool's own `scripts/render-report.ts`, run as a child process on a
 * folder rebuilt from the rows: web/ imports nothing from the root besides lib/model/. Where the
 * app runs without the audit tool (a Vercel function), nothing is rendered here.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { and, asc, desc, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { artifacts, auditDocuments, auditRunData, audits, pages, scores } from '../../db/schema';
import type { FileStore } from '../platform/types';
import { repoRootFrom } from '../platform/local/dispatcher';
import { auditToolAvailable, ensureScored, hashSources, scoringVersion } from './rescore';

/** The audit tool's files the report depends on; their contents version the cache. */
const RENDERER_SOURCES = [
  'generateHTML.ts',
  'lib/reports',
  'lib/scoring',
  'lib/constants.ts',
  'lib/presets.ts',
  'lib/phase2/categorize.ts',
  // classifyIssue and the "page was read" rule in lib/scoring read these.
  'lib/analyzers/agentic/agentic-checks.ts',
  'lib/model/scan-quality.ts',
  'lib/utils/page-status.ts',
  'scripts/render-report.ts',
];

let versionCache: { at: number; root: string; value: string } | null = null;

/** Hash of the renderer's source files (checked at most every 2 s). */
export function rendererVersion(root = repoRootFrom()): string {
  if (versionCache && versionCache.root === root && Date.now() - versionCache.at < 2000) return versionCache.value;
  versionCache = { at: Date.now(), root, value: hashSources(root, RENDERER_SOURCES) };
  return versionCache.value;
}

type AuditRow = typeof audits.$inferSelect;

export interface HistoryEntry {
  date: string;
  overallScore: number | null;
  categoryScores: Record<string, number | null>;
  totalIssues: number;
  critical: number;
  high: number;
  /**
   * False when the audit's stored scores are not from the current scoring code (a re-score was
   * impossible or failed): its scores are then not compared with this audit's.
   */
  scoredWithCurrentRules: boolean;
  /** The scoring code version the stored scores came from (`audits.scoring_version`). */
  scoringVersion: string | null;
}

/**
 * A public scan's report has no History: its reader must not learn that the site was scanned
 * before, or how it scored then. Public scans are also never part of another audit's History.
 */
export async function auditHistoryIds(db: Db, audit: AuditRow): Promise<string[]> {
  if (!audit.finishedAt || audit.source === 'public') return [];
  const rows = await db
    .select({ id: audits.id })
    .from(audits)
    .where(
      and(
        eq(audits.siteId, audit.siteId),
        eq(audits.comparableKey, audit.comparableKey),
        eq(audits.status, 'succeeded'),
        ne(audits.source, 'public'),
        lt(audits.finishedAt, audit.finishedAt),
      ),
    )
    .orderBy(desc(audits.finishedAt), desc(audits.id))
    .limit(30);
  return rows.map((r) => r.id);
}

/**
 * The report's History: earlier succeeded audits of the same site with the same comparable key
 * (mode, preset, page limit, checks), finished before this one, oldest first. `storedScores` reads
 * the scores as stored without the scoring code (absent where the audit tool is not installed), so
 * no entry counts as scored with the current rules.
 */
export async function auditHistory(
  db: Db,
  audit: AuditRow,
  { storedScores = false }: { storedScores?: boolean } = {},
): Promise<HistoryEntry[]> {
  if (!audit.finishedAt || audit.source === 'public') return [];
  const earlier = await db
    .select({
      id: audits.id,
      finishedAt: audits.finishedAt,
      scoringVersion: audits.scoringVersion,
      document: auditDocuments.document,
    })
    .from(audits)
    .innerJoin(auditDocuments, eq(auditDocuments.auditId, audits.id))
    .where(
      and(
        eq(audits.siteId, audit.siteId),
        eq(audits.comparableKey, audit.comparableKey),
        eq(audits.status, 'succeeded'),
        ne(audits.source, 'public'),
        lt(audits.finishedAt, audit.finishedAt),
      ),
    )
    .orderBy(desc(audits.finishedAt), desc(audits.id))
    .limit(30);
  earlier.reverse();
  if (!earlier.length) return [];
  const current = storedScores ? null : scoringVersion();
  const rows = await db
    .select()
    .from(scores)
    .where(
      inArray(
        scores.auditId,
        earlier.map((e) => e.id),
      ),
    );
  return earlier.map((e) => {
    const own = rows.filter((r) => r.auditId === e.id);
    const counts = (e.document as { counts?: { total?: number; bySeverity?: Record<string, number> } }).counts ?? {};
    return {
      date: e.finishedAt!.toISOString(),
      overallScore: own.find((r) => r.category === 'overall')?.score ?? null,
      categoryScores: Object.fromEntries(own.filter((r) => r.category !== 'overall').map((r) => [r.category, r.score])),
      totalIssues: counts.total ?? 0,
      critical: counts.bySeverity?.critical ?? 0,
      high: counts.bySeverity?.high ?? 0,
      scoredWithCurrentRules: current !== null && e.scoringVersion === current,
      scoringVersion: e.scoringVersion,
    };
  });
}

/** Whether the audit stores its print report, which the rendered report's Report PDF opens. */
export async function hasPrintReport(db: Db, auditId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.auditId, auditId), eq(artifacts.kind, 'report_print_html'), isNull(artifacts.deletedAt)))
    .limit(1);
  return Boolean(row);
}

export function renderCacheKey(
  auditId: string,
  version: string,
  history: number,
  stale: number,
  printReport: boolean,
  internal = false,
): string {
  return `renders/${auditId}/${version}-h${history}-s${stale}-i${internal ? 1 : 0}-p${printReport ? 1 : 0}.html`;
}

export function renderScriptArgs(
  root: string,
  files: { runDir: string; out: string; historyFile: string },
  options: { preset?: string | null; sections?: string[] },
  printReport: boolean,
  internal = false,
): string[] {
  return [
    '--import',
    pathToFileURL(path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href,
    path.join(root, 'scripts', 'render-report.ts'),
    `--run=${files.runDir}`,
    `--out=${files.out}`,
    `--history=${files.historyFile}`,
    ...(options.preset ? [`--preset=${options.preset}`] : []),
    ...(options.sections?.length ? [`--sections=${options.sections.join(',')}`] : []),
    ...(printReport ? [] : ['--no-print-report']),
    ...(internal ? ['--with-history'] : []),
  ];
}

/** The print report built in the same render as the dashboard cached at `key`. */
export function printCacheKey(key: string): string {
  return key.replace(/\.html$/, '.print.html');
}

const inflight = new Map<string, Promise<string | null>>();

interface RenderPlan {
  audit: AuditRow;
  key: string;
  root: string;
  history: HistoryEntry[];
  printReport: boolean;
  internal: boolean;
}

/**
 * Who opens the report: History (earlier audits of the site) is shown on internal views only, so a
 * public link never tells its reader that the site was audited before.
 */
export interface ReportView {
  internal: boolean;
}

/** Scores the audit and its History with the current code and names the cache entry its render goes to. */
async function planRender(
  db: Db,
  files: FileStore,
  auditId: string,
  { internal }: ReportView,
): Promise<RenderPlan | null> {
  if (!auditToolAvailable()) return null;
  const [audit] = await db.select().from(audits).where(eq(audits.id, auditId));
  if (!audit || audit.status !== 'succeeded') return null;
  const [hasData] = await db
    .select({ name: auditRunData.name })
    .from(auditRunData)
    .where(and(eq(auditRunData.auditId, auditId), eq(auditRunData.name, 'manifest')));
  if (!hasData) return null;
  const root = repoRootFrom();
  // This audit and the ones in its History are scored with the current scoring code first.
  const earlier = internal ? await auditHistoryIds(db, audit) : [];
  await ensureScored(db, files, [audit.id, ...earlier]);
  const history = internal ? await auditHistory(db, audit) : [];
  const stale = history.filter((h) => !h.scoredWithCurrentRules).length;
  const printReport = await hasPrintReport(db, auditId);
  const key = renderCacheKey(auditId, rendererVersion(root), history.length, stale, printReport, internal);
  return { audit, key, root, history, printReport, internal };
}

function startRender(db: Db, files: FileStore, plan: RenderPlan): Promise<string | null> {
  const running = inflight.get(plan.key);
  if (running) return running;
  const job = render(db, files, plan).finally(() => inflight.delete(plan.key));
  inflight.set(plan.key, job);
  return job;
}

/**
 * The report HTML for an audit, rendered from the database with the current code (cached), or null.
 * Null also where the audit tool is not installed next to the app: the caller then serves the HTML
 * the run stored.
 */
export async function renderReportHtml(
  db: Db,
  files: FileStore,
  auditId: string,
  view: ReportView,
): Promise<string | null> {
  const plan = await planRender(db, files, auditId, view);
  if (!plan) return null;
  const cached = await files.get(plan.key);
  if (cached) return new Response(cached.body).text();
  return startRender(db, files, plan);
}

/**
 * The print report built in the same render as the dashboard `renderReportHtml` serves, and its
 * file store key, or null where nothing can be rendered (the caller then uses the stored one).
 */
export async function renderPrintReportHtml(
  db: Db,
  files: FileStore,
  auditId: string,
  view: ReportView,
): Promise<{ html: string; key: string } | null> {
  const plan = await planRender(db, files, auditId, view);
  if (!plan) return null;
  const key = printCacheKey(plan.key);
  let cached = await files.get(key);
  if (!cached) {
    // Rendered even when the dashboard is cached: the stored print report has the run's old scores.
    if ((await startRender(db, files, plan)) === null) return null;
    cached = await files.get(key);
    if (!cached) return null;
  }
  const html = await new Response(cached.body).text();
  return html ? { html, key } : null;
}

/** Rebuilds the run folder the renderer reads, from the rows (and the screenshots from the file store). */
/** Page rows read per query when a run folder is rebuilt. */
const MATERIALIZE_PAGE_ROWS = 200;

export async function materialize(
  db: Db,
  files: FileStore | null,
  audit: AuditRow,
  runDir: string,
  opts: { evidence?: boolean } = {},
): Promise<void> {
  const data = Object.fromEntries(
    (await db.select().from(auditRunData).where(eq(auditRunData.auditId, audit.id))).map((r) => [r.name, r.data]),
  ) as Record<string, Record<string, unknown>>;
  const gz = (name: string, value: unknown) => writeFileSync(path.join(runDir, name), gzipSync(JSON.stringify(value)));
  // Pages are read a few hundred at a time and written as soon as a batch file is complete, so a
  // large audit is never held in memory whole. Same batch files as the run wrote, so the manifest's
  // page index stays true.
  const manifest = data.manifest ?? {};
  const batches = (
    (manifest.files as { pageBatches?: Array<{ file: string; urls?: string[] }> } | undefined)?.pageBatches ?? []
  ).filter((b) => b.file && !b.file.includes('..'));
  mkdirSync(path.join(runDir, 'pages'), { recursive: true });
  type Sections = Record<string, unknown>;
  const fileOf = new Map<string, string>();
  const open = new Map<string, { pages: Record<string, Sections>; left: number }>();
  for (const b of batches) {
    for (const u of b.urls ?? []) fileOf.set(u, b.file);
    open.set(b.file, { pages: {}, left: new Set(b.urls ?? []).size });
  }
  const writeBatch = (file: string, own: Record<string, Sections>) => {
    mkdirSync(path.dirname(path.join(runDir, file)), { recursive: true });
    gz(file, { urls: Object.keys(own), pages: own });
  };
  const index = (manifest.files ??= {}) as { pageBatches?: unknown[] };
  let rest: Record<string, Sections> = {};
  let restFiles = 0;
  const flushRest = () => {
    const urls = Object.keys(rest);
    if (!urls.length) return;
    const file = `pages/batch_rest_${restFiles++}.json.gz`;
    writeBatch(file, rest);
    (index.pageBatches ??= []).push({ file, count: urls.length, urls });
    rest = {};
  };
  let after: { chunk: number; id: number } | null = null;
  for (;;) {
    const rows: Array<{ id: number; chunk: number; url: string; sections: unknown }> = await db
      .select({ id: pages.id, chunk: pages.chunk, url: pages.url, sections: pages.sections })
      .from(pages)
      .where(
        and(
          eq(pages.auditId, audit.id),
          after ? sql`(${pages.chunk}, ${pages.id}) > (${after.chunk}, ${after.id})` : undefined,
        ),
      )
      .orderBy(asc(pages.chunk), asc(pages.id))
      .limit(MATERIALIZE_PAGE_ROWS);
    for (const r of rows) {
      const file = fileOf.get(r.url);
      const batch = file ? open.get(file) : undefined;
      if (!file || !batch) {
        rest[r.url] = r.sections as Sections;
        if (Object.keys(rest).length >= 100) flushRest();
        continue;
      }
      if (!(r.url in batch.pages)) batch.left--;
      batch.pages[r.url] = r.sections as Sections;
      if (batch.left <= 0) {
        writeBatch(file, batch.pages);
        open.delete(file);
      }
    }
    if (rows.length < MATERIALIZE_PAGE_ROWS) break;
    const last = rows[rows.length - 1]!;
    after = { chunk: last.chunk, id: last.id };
  }
  // Batch files whose pages are not all in the database (dropped duplicates) are written as they are.
  for (const [file, batch] of open) writeBatch(file, batch.pages);
  flushRest();
  gz('manifest.json.gz', manifest);
  gz('metadata.json.gz', data.metadata ?? {});
  gz('analysis.json.gz', data.analysis ?? {});
  gz('incoming-links.json.gz', data['incoming-links'] ?? {});
  // Screenshots the report shows (UI issues): binary files stay in the file store.
  if (opts.evidence === false || !files) return;
  const prefix = `audits/${audit.id}/${audit.currentAttempt}/`;
  for await (const f of files.list(`${prefix}evidence/`)) {
    const body = await files.get(f.key);
    if (!body) continue;
    const dest = path.join(runDir, f.key.slice(prefix.length));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(await new Response(body.body).arrayBuffer()));
  }
}

async function render(db: Db, files: FileStore, plan: RenderPlan): Promise<string | null> {
  const { audit, key: cacheKey, root, history, printReport, internal } = plan;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'render-'));
  try {
    const runDir = path.join(tmp, 'run');
    mkdirSync(runDir);
    await materialize(db, files, audit, runDir);
    const options = (audit.options ?? {}) as { preset?: string | null; sections?: string[] };
    const out = path.join(tmp, 'report.html');
    const historyFile = path.join(tmp, 'history.json');
    writeFileSync(historyFile, JSON.stringify(history));
    const args = renderScriptArgs(root, { runDir, out, historyFile }, options, printReport, internal);
    // cwd: the scratch folder, so the renderer reads no history file of its own.
    await new Promise<void>((resolve, reject) =>
      execFile(process.execPath, args, { cwd: tmp, timeout: 120_000, maxBuffer: 20 * 1024 * 1024 }, (err, _so, se) =>
        err ? reject(new Error(`${err.message}\n${se}`)) : resolve(),
      ),
    );
    const html = readFileSync(out, 'utf8');
    // Written by generateHTML next to the report as PRINT_REPORT_FILE ('audit-report.print.html').
    const printFile = path.join(tmp, 'audit-report.print.html');
    // Stored empty when this render wrote none, so later calls do not render again to find out.
    const print = existsSync(printFile) ? readFileSync(printFile) : new Uint8Array();
    await files.put(printCacheKey(cacheKey), print, { contentType: 'text/html' });
    await files.put(cacheKey, new TextEncoder().encode(html), { contentType: 'text/html' });
    return html;
  } catch (err) {
    console.error(`[render] ${audit.id}: ${err instanceof Error ? err.message : err}`);
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
