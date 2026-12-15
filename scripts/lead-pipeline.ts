/**
 * Lead pipeline: the sales-audit stages for the prospect list in docs/gtm/companies.csv.
 * Design: docs/gtm/sales-audit-system.md. Plan: docs/gtm/sales-audit-roadmap.md.
 *
 * Usage:
 *   npx tsx scripts/lead-pipeline.ts <command> [options]
 *
 * Commands:
 *   fingerprint   Stage 1: read each site's homepage + robots.txt and write the stack columns.
 *                 --only=<domain>      one site
 *                 --limit=<n>          at most n sites this run
 *                 --concurrency=<n>    sites in parallel (default 10; one or two requests per site)
 *                 --refresh            also redo rows that already have a fingerprint
 *                 --retry-unreadable   redo rows marked unreadable
 *                 --kinds=<a,b>        redo rows whose stack kind is one of these (after a rule change)
 *                 --no-browser         do not retry refused sites in headless Chromium
 *   summary       Counts per stack kind, confidence and end-of-life hits (the Gate 1 numbers).
 *   score         Stage 2: write fit_score and fit_reasons for every fingerprinted row.
 *                 --weights=<path>     weights file (default docs/gtm/lead-weights.json)
 *   select        Stage 2: score, then mark the top rows `selected` and the rest `parked`.
 *                 --top=<n>            how many to select (required)
 *                 --min-score=<n>      only rows with at least this score
 *                 --dry-run            print the choice, write nothing
 *   scan          Stage 3: lead scan (`start.ts --lead`) of every `selected` row, one site at a time.
 *                 --only=<domain>      one site, whatever its stage (except do_not_contact)
 *                 --limit=<n>          at most n sites this run
 *                 --timeout-min=<n>    hard limit per site (default 15); the whole process tree is stopped
 *                 --retry-failed       also take `failed` rows that have retries left (2 at most)
 *                 --page-limit=<n>     fewer pages than the lead cap of 25 (for a trial run)
 *                 --scan-only          stop after the scan; do not run the gate
 *   gate          Stages 4-5: build candidate highlights from a scan and confirm each by a second
 *                 method. Writes <run>/lead/lead.json; the row becomes teaser_ready or no_teaser.
 *                 --only=<domain>      one site
 *                 --run=<dir>          use this run folder (a lead scan or a full audit), with --only
 *                 --min-causes=<n>     distinct root causes needed for a teaser (default 3)
 *                 --no-browser         skip the checks that need a browser click
 *                 A teaser needs that many causes and at least one heavy fact (lib/leads/fact-weight.ts).
 *   rerank        Weigh and order the facts already on disk again, with no request to any site; rows
 *                 move between teaser_ready and no_teaser to match and changed teasers are rebuilt.
 *                 --only=<domain>      one site
 *   disclosed <domain>   Record that a security disclosure was sent; outreach is blocked until then.
 *   teaser        Stage 6: write teaser.md and email.md for every teaser_ready row.
 *                 --only=<domain>      one site
 *                 --pdf                also print teaser.pdf
 *   review        Write lead-results/leads-review.html: one card per teaser waiting for a verdict.
 *   approve <domain>                   All highlights confirmed by the reviewer → approved.
 *   reject <domain> --highlight=<n> --reason="…" [--factual]
 *                 One highlight refused → rejected. --factual: the fact itself is wrong; the finding
 *                 type is suspended until `resume-type <type>`.
 *   recheck <domain>                   Re-run the gate on the day of sending; a fact that no longer
 *                 holds sends the row back for review. When nothing could be checked the row stays
 *                 approved and the command exits non-zero.
 *                 --abandon=teaser_ready|rejected --reason="…"   give up on an approved teaser that
 *                 cannot be rechecked: back to review, or set aside (nothing is asked of the site)
 *   mark <domain> <stage>              Record an outcome: sent, replied, no_reply, call_booked,
 *                 full_audit, do_not_contact. `sent` needs a recheck made the same day.
 *   precision     Approval rate per finding type, from docs/gtm/review-log.csv.
 *   resume-type <type>                 Put a suspended finding type back on the allowlist.
 *   publish       Publish scanned runs to the audit platform (POST /api/v1/audits/import), so
 *                 get_lead_summary covers them. Automatic after scan, gate and rerank when the API
 *                 store is configured.  --only=<domain>
 *
 * Common options:
 *   --csv=<path>   prospect list (default docs/gtm/companies.csv); forces the CSV store
 *   --store=csv|api  where prospects live. Default: the platform API when AUDIT_API_URL and
 *                  AUDIT_API_KEY are set (then the CSV is never written), else the CSV. With the
 *                  CSV store and those variables set, the platform's scan guard is still asked, and
 *                  a platform that does not answer refuses every scan
 *   --pdf          also print teaser.pdf wherever a teaser is written (gate, rerank, recheck, teaser);
 *                  without it only teaser.md and email.md are written (PDFs only on request)
 *   --out=<dir>    where fingerprint files and logs go (default lead-results). Lead scans themselves
 *                  are always written to lead-results/<domain>/<timestamp>/.
 *
 * Rows whose `stage` is `do_not_contact` are never touched by any command.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { chromium } from 'playwright';
import { runPool } from '../lib/analyzers/site-checks/http-probe';
import { loadDotEnv } from '../lib/utils/load-env';
import {
  DEFAULT_COMPANIES_CSV,
  KEY_COLUMN,
  actionable,
  domainOf,
  findProspect,
  isDoNotContact,
  companyDomainOf,
  originOf,
  rowsOfDomain,
  type CompanyRecord,
  type RowUpdate,
} from '../lib/leads/csv-store';
import { mayContact, openProspectStore, type ApiProspectStore } from '../lib/leads/prospect-store';
import { publishGateRun, publishRun } from '../lib/leads/publish';
import {
  BrowserSession,
  fingerprintSite,
  httpPageFetcher,
  stackColumns,
  type BrowserReader,
} from '../lib/leads/fingerprint';
import { PlaywrightGateBrowser } from '../lib/leads/gate-browser';
import { defaultDohResolvers } from '../lib/leads/doh';
import {
  buildLeadFile,
  gateRunStamp,
  keepGateRun,
  leadDir,
  readGateRun,
  readLeadFile,
  recheckVerdict,
  type RecheckVerdict,
  rewriteLeadFile,
  writeLeadFile,
  type LeadFile,
} from '../lib/leads/lead-file';
import {
  appendReviewRows,
  precisionByType,
  readReviewRows,
  readSuspended,
  resumeType,
  suspendType,
} from '../lib/leads/review-log';
import { buildReviewPage, type ReviewCard } from '../lib/leads/review-page';
import { TEASER_CSS, TeaserError, buildTeaser, loadTeaserConfig, teaserHighlights } from '../lib/leads/teaser';
import { renderMarkdownToPdf } from '../lib/reports/pdf-renderer';
import { pdfRequested } from '../lib/reports/pdf-policy';
import { LEAD_RESULTS_DIR, stackJsonPath } from '../lib/leads/paths';
import { chooseScanOrigin } from '../lib/leads/scan-origin';
import { loadRun } from '../lib/leads/run-data';
import { GATE_DEFAULTS, rankHighlights, runGate, vitalsHighlightsFrom } from '../lib/leads/truth-gate';
import { isTeaserReady } from '../lib/leads/fact-weight';
import type { FingerprintResult, StackProfile } from '../lib/leads/types';
import type { RunMetadata } from '../lib/leads/run-data';
import type { Highlight } from '../lib/leads/truth-gate';
import { CrUXAPI } from '../lib/crawler/crux-api';
import { loadConfig } from '../lib/config-loader';
import { readLatestRun, runAuditProcess } from '../lib/leads/run-audit';
import { DEFAULT_WEIGHTS_PATH, formatReasons, loadWeights, rank, type Ranked } from '../lib/leads/score';
import {
  ABANDON_TARGETS,
  GATE_MOVES_STAGES,
  MAX_SCAN_RETRIES,
  abandonValues,
  inconclusiveGateValues,
  SELECTABLE_STAGES,
  canMove,
  isStage,
  stageOf,
  stageValues,
  teaserLocked,
} from '../lib/leads/stages';

// The same .env that start.ts loads for each scan, so checks here see what the scans will see.
loadDotEnv(path.join(__dirname, '..'));

const argv = process.argv.slice(2);
const command = argv.find((a) => !a.startsWith('--'));
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const numberOption = (name: string, fallback: number) => {
  const raw = option(name);
  const value = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

const csvPath = option('csv') ?? DEFAULT_COMPANIES_CSV;
const outDir = option('out') ?? LEAD_RESULTS_DIR;
const store = openProspectStore({ csvPath, store: option('store') ?? (option('csv') ? 'csv' : null) });
const readCompanies = (_path: string) => store.records();
const updateCompanies = (_path: string, updates: RowUpdate[]) => store.update(updates);

/**
 * A write the command depends on (approve, reject, recheck, mark, disclosed): when a row refused it
 * (do_not_contact, or marked since it was read) or is gone, say so and exit non-zero instead of
 * reporting success.
 */
function mustUpdate(updates: RowUpdate[]): boolean {
  const { missing, refused } = updateCompanies(csvPath, updates);
  if (!missing.length && !refused.length) return true;
  if (refused.length) console.error(`Not written (do_not_contact): ${refused.map(domainOf).join(', ')}`);
  if (missing.length) console.error(`Not written (no such row any more): ${missing.join(', ')}`);
  process.exitCode = 1;
  return false;
}
const api = () => (store.kind === 'api' ? (store as ApiProspectStore) : null);

/**
 * Asked right before any request to a site (fingerprint, scan, gate, re-check): the row read again
 * and still actionable, and the platform's scan guard (or the CSV's do_not_contact rows).
 */
async function guarded(website: string): Promise<boolean> {
  const g = await mayContact(store, website);
  if (!g.allowed)
    console.log(`  ✗ ${domainOf(website)}: refused by the scan guard (${g.reason ?? 'blocked'}); skipped`);
  return !g.allowed;
}

/** Publishes a run (or, when it is already published, its latest gate run) and records the audit id. */
async function publishAfterGate(website: string, runDir: string, lead: LeadFile | null): Promise<void> {
  const client = api();
  if (!client) return;
  try {
    const res = await publishRun(client, runDir);
    if (res.alreadyImported && lead) await publishGateRun(client, res.auditId, lead);
    updateCompanies(csvPath, [{ website, values: { audit_id: res.auditId } }]);
    console.log(
      `    published: audit ${res.auditId}${res.alreadyImported ? ' (gate run appended)' : ` (${res.artifacts} file(s))`}`,
    );
  } catch (error) {
    console.log(`    ⚠️  publish failed: ${(error as Error).message}`);
  }
}

async function publish() {
  const only = option('only');
  const rows = actionable(readCompanies(csvPath)).filter((r) =>
    only ? domainOf(r[KEY_COLUMN]) === domainOf(only) : r.run_dir?.trim(),
  );
  if (!api()) {
    console.error(
      'publish needs the API store: set AUDIT_API_URL and AUDIT_API_KEY (key scopes audits:publish, prospects:read, prospects:write).',
    );
    process.exitCode = 1;
    return;
  }
  for (const r of rows) {
    const runDir = r.run_dir?.trim();
    if (!runDir || !fs.existsSync(runDir)) continue;
    console.log(domainOf(r[KEY_COLUMN]));
    await publishAfterGate(r[KEY_COLUMN], runDir, readLeadFile(runDir));
  }
}

function usage(): never {
  const header = fs.readFileSync(__filename, 'utf8').match(/\/\*\*([\s\S]*?)\*\//)?.[1] ?? '';
  console.log(header.replace(/^ \* ?/gm, '').trim());
  process.exit(command ? 1 : 0);
}

/** At most `limit` calls of `fn` in flight; used to keep browser retries from piling up. */
function limited<A extends unknown[], R>(limit: number, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (...args: A) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await fn(...args);
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

const count = <T>(items: T[], key: (item: T) => string) => {
  const out = new Map<string, number>();
  for (const item of items) out.set(key(item), (out.get(key(item)) ?? 0) + 1);
  return [...out].sort((a, b) => b[1] - a[1]);
};

function printTable(title: string, rows: Array<[string, number]>, total: number) {
  console.log(`\n${title}`);
  for (const [name, n] of rows) {
    console.log(`  ${name.padEnd(28)} ${String(n).padStart(5)}  ${((n / Math.max(total, 1)) * 100).toFixed(1)}%`);
  }
}

async function fingerprint() {
  const only = option('only');
  const refresh = flag('refresh');
  const retryUnreadable = flag('retry-unreadable');
  const redoKinds = (option('kinds') ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  const records = actionable(readCompanies(csvPath));

  let todo = records.filter((r) => {
    if (only) return domainOf(r[KEY_COLUMN]) === domainOf(only);
    if (refresh) return true;
    if (!r.fingerprinted_at?.trim()) return true;
    if (redoKinds.includes(r.stack_kind)) return true;
    return retryUnreadable && r.stack_kind === 'unreadable';
  });
  const limit = numberOption('limit', todo.length);
  todo = todo.slice(0, limit);
  if (!todo.length) {
    console.log('Nothing to fingerprint. Use --refresh to redo existing rows.');
    return;
  }

  const session = flag('no-browser') ? null : new BrowserSession();
  const readInBrowser: BrowserReader | undefined = session ? limited(2, session.read) : undefined;
  const concurrency = numberOption('concurrency', 10);
  console.log(`Fingerprinting ${todo.length} site(s), ${concurrency} at a time${session ? '' : ', no browser retry'}…`);

  let pending: RowUpdate[] = [];
  let done = 0;
  let requests = 0;
  const kinds: string[] = [];
  const flush = () => {
    if (!pending.length) return;
    const { missing, refused } = updateCompanies(csvPath, pending);
    if (missing.length) console.warn(`  ⚠️  Not found in the CSV any more: ${missing.join(', ')}`);
    if (refused.length) console.warn(`  ⚠️  Marked do_not_contact meanwhile, not written: ${refused.join(', ')}`);
    pending = [];
  };
  const onSigint = () => {
    flush();
    process.exit(130);
  };
  process.on('SIGINT', onSigint);

  try {
    await runPool(todo, concurrency, async (record: CompanyRecord) => {
      const website = record[KEY_COLUMN];
      if (await guarded(website)) return;
      const result = await fingerprintSite(website, { readInBrowser });
      const file = stackJsonPath(result.domain, outDir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(result, null, 2));
      pending.push({ website, values: stackColumns(result) });
      requests += result.requestsSent;
      kinds.push(result.profile.kind);
      done++;
      const p = result.profile;
      const what = result.unreadableReason
        ? `unreadable (${result.unreadableReason})`
        : `${p.kind}${p.cms ? ` · ${p.cms}${p.cmsVersion ? ` ${p.cmsVersion}` : ''}` : ''}${p.framework ? ` · ${p.framework}` : ''} · ${p.confidence}`;
      console.log(`  [${done}/${todo.length}] ${result.domain}: ${what}`);
      if (pending.length >= 20) flush();
    });
  } finally {
    flush();
    process.off('SIGINT', onSigint);
    await session?.close();
  }

  printTable(
    'This run, by stack kind',
    count(kinds, (k) => k),
    kinds.length,
  );
  console.log(`\nRequests sent to prospect sites: ${requests} (${(requests / kinds.length).toFixed(1)} per site)`);
  console.log(`Stack columns written to ${csvPath}; details in ${outDir}/<domain>/stack.json`);
}

function summary() {
  const all = readCompanies(csvPath).filter((r) => r[KEY_COLUMN]?.trim());
  const done = all.filter((r) => r.fingerprinted_at?.trim());
  console.log(`${csvPath}: ${all.length} rows, ${done.length} fingerprinted, ${all.length - done.length} not yet.`);
  if (!done.length) return;

  const readable = done.filter((r) => r.stack_kind !== 'unreadable');
  printTable(
    'Stack kind',
    count(done, (r) => r.stack_kind || '(empty)'),
    done.length,
  );
  printTable(
    'Confidence (readable sites)',
    count(readable, (r) => r.stack_confidence || '(empty)'),
    readable.length,
  );
  printTable('CMS detected (top 25)', count(readable, (r) => r.cms_detected || '(none)').slice(0, 25), readable.length);
  printTable('Front end (top 12)', count(readable, (r) => r.framework || '(none)').slice(0, 12), readable.length);

  const unreadable = done.filter((r) => r.stack_kind === 'unreadable');
  if (unreadable.length) {
    printTable(
      'Unreadable, by reason',
      count(unreadable, (r) => r.stack_signals.replace(/^unreadable:/, '')),
      unreadable.length,
    );
  }

  const withEol = readable.filter((r) => r.eol?.trim());
  console.log(`\nEnd-of-life hits: ${withEol.length} site(s)`);
  printTable(
    'End-of-life, by product',
    count(
      withEol.flatMap((r) => r.eol.split(';').map((e) => e.trim().replace(/\s+\(ended.*$/, ''))),
      (e) => e,
    ).slice(0, 20),
    withEol.length,
  );

  const tagChanged = readable.filter(
    (r) =>
      r.cms?.trim() &&
      r.cms_detected &&
      !r.cms_detected.toLowerCase().includes(r.cms.trim().toLowerCase().split(/[;,]/)[0]),
  );
  console.log(
    `\nRows where the detected CMS differs from the list's "cms" tag: ${tagChanged.length} of ${readable.filter((r) => r.cms?.trim()).length} tagged`,
  );
}

const scoreValues = (r: Ranked): Record<string, string> => ({
  fit_score:
    r.fit.blocker === 'not fingerprinted yet' || r.record.stack_kind === 'unreadable' ? '' : String(r.fit.score),
  // The track column of design revision 2 is cleared: the pitch no longer depends on the platform.
  track: '',
  fit_reasons: formatReasons(r.fit),
});

function rankAll(): Ranked[] {
  const weights = loadWeights(option('weights') ?? DEFAULT_WEIGHTS_PATH);
  return rank(actionable(readCompanies(csvPath)), weights).filter((r) => r.record.fingerprinted_at?.trim());
}

function printRanked(rows: Ranked[]) {
  for (const [i, r] of rows.entries()) {
    const rec = r.record;
    console.log(
      `  ${String(i + 1).padStart(3)}. ${String(r.fit.score).padStart(3)}  ${domainOf(rec[KEY_COLUMN]).padEnd(30)} ${formatReasons(r.fit)}`,
    );
  }
}

function printMissing(rows: Ranked[]) {
  const missing = count(
    rows.flatMap((r) => r.fit.missing),
    (m) => m,
  );
  if (missing.length) {
    console.log('\nSignals with no data (they score zero):');
    for (const [name, n] of missing) console.log(`  ${name.padEnd(16)} ${n} of ${rows.length} rows`);
  }
}

function score() {
  const ranked = rankAll();
  if (!ranked.length) {
    console.log('No fingerprinted rows yet. Run `fingerprint` first.');
    return;
  }
  updateCompanies(
    csvPath,
    ranked.map((r) => ({ website: r.record[KEY_COLUMN], values: scoreValues(r) })),
  );
  console.log(`Scored ${ranked.length} row(s). Top 20:`);
  printRanked(ranked.filter((r) => !r.fit.blocker).slice(0, 20));
  printMissing(ranked);
}

function select() {
  const top = numberOption('top', 0);
  if (!top) {
    console.error('select needs --top=<n>');
    process.exit(1);
  }
  if (option('track')) {
    console.error('--track no longer exists: prospects are not split by platform (design revision 3).');
    process.exit(1);
  }
  const minScore = numberOption('min-score', 0);
  const dryRun = flag('dry-run');

  const ranked = rankAll();
  const selectable = ranked.filter((r) => SELECTABLE_STAGES.includes(stageOf(r.record)));
  const eligible = selectable.filter((r) => !r.fit.blocker && r.fit.score >= minScore);
  const chosen = eligible.slice(0, top);
  const chosenSites = new Set(chosen.map((r) => r.record[KEY_COLUMN]));

  console.log(`${dryRun ? 'Would select' : 'Selected'} ${chosen.length} of ${eligible.length} eligible row(s):`);
  printRanked(chosen);
  const blocked = count(
    selectable.filter((r) => r.fit.blocker),
    (r) => r.fit.blocker ?? '',
  );
  if (blocked.length) {
    console.log('\nNot eligible:');
    for (const [reason, n] of blocked) console.log(`  ${reason.padEnd(40)} ${n}`);
  }
  printMissing(ranked);
  if (dryRun) return;

  const now = new Date();
  const updates: RowUpdate[] = ranked.map((r) => {
    const values = scoreValues(r);
    const current = stageOf(r.record);
    if (SELECTABLE_STAGES.includes(current)) {
      const next = chosenSites.has(r.record[KEY_COLUMN]) ? 'selected' : 'parked';
      if (r.record.stage !== next) Object.assign(values, stageValues(next, now));
    } else if (!r.record.stage?.trim()) {
      Object.assign(values, stageValues(current, now)); // make a derived stage (unreadable) visible in the sheet
    }
    return { website: r.record[KEY_COLUMN], values };
  });
  updateCompanies(csvPath, updates);
  console.log(`\nWrote fit_score, fit_reasons and stage to ${csvPath}.`);
}

/** The origin to scan: see `chooseScanOrigin` (the fingerprint's landing page, or the www host). */
async function scanOrigin(record: CompanyRecord): Promise<{ origin: string; note: string | null }> {
  const domain = domainOf(record[KEY_COLUMN]);
  let landing: { finalUrl?: string | null; redirectedTo?: string | null } | null = null;
  try {
    landing = JSON.parse(fs.readFileSync(stackJsonPath(domain, outDir), 'utf8'));
  } catch {
    // no fingerprint file: fall back to the listed website
  }
  return chooseScanOrigin(domain, originOf(record[KEY_COLUMN]), landing);
}

const SCAN_LOG_HEADER = [
  'domain',
  'started_at',
  'result',
  'seconds',
  'pages_ok',
  'pages_failed',
  'pages_loaded',
  'requests',
  'field_data',
  'note',
];

function appendScanLog(row: string[]) {
  const file = path.join(outDir, 'scan-log.csv');
  fs.mkdirSync(outDir, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, `${SCAN_LOG_HEADER.join(',')}\n`);
  fs.appendFileSync(file, `${row.map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')}\n`);
}

async function scan() {
  const only = option('only');
  const retryFailed = flag('retry-failed');
  const timeoutMin = numberOption('timeout-min', 15);
  const pageLimit = option('page-limit');
  const attemptsOf = (r: CompanyRecord) => Number(r.scan_attempts) || 0;

  let todo = actionable(readCompanies(csvPath)).filter((r) => {
    if (only) return domainOf(r[KEY_COLUMN]) === domainOf(only);
    const stage = stageOf(r);
    return stage === 'selected' || (retryFailed && stage === 'failed' && attemptsOf(r) <= MAX_SCAN_RETRIES);
  });
  // A new scan would move an approved (or already emailed) company back to `scanned` and rebuild its teaser.
  const locked = todo.filter((r) => teaserLocked(stageOf(r)));
  for (const r of locked) {
    console.error(
      `${domainOf(r[KEY_COLUMN])} is ${stageOf(r)}: its teaser was approved, so it is not scanned again. Use \`recheck\` before sending.`,
    );
    process.exitCode = 1;
  }
  todo = todo.filter((r) => !locked.includes(r));
  todo = todo.slice(0, numberOption('limit', todo.length));
  if (!todo.length) {
    console.log('Nothing to scan. Run `select --top=<n>` first, or use --only=<domain>.');
    return;
  }
  // Every lead scan starts Chromium the way the crawler does. If it cannot start here, every
  // scan would crash the same way and each row would lose a retry, so stop before touching any row.
  const browserError = await browserLaunchError();
  if (browserError) {
    console.error(`Chromium cannot start, so no site was scanned and no row was changed.\n${browserError}`);
    console.error('\nInstall the browser this Playwright version needs: npx playwright install chromium');
    process.exitCode = 1;
    return;
  }
  if (!process.env.CRUX_API_KEY) {
    console.log(
      'Note: CRUX_API_KEY is set neither in the shell nor in .env. Unless the audit config supplies a key, scans will have no real-user performance data.',
    );
  }
  console.log(
    `Lead scan of ${todo.length} site(s), ${timeoutMin} min limit each. Output per site: ${LEAD_RESULTS_DIR}/<domain>/<timestamp>/`,
  );

  let done = 0;
  const outcomes: string[] = [];
  for (const record of todo) {
    // The row may have been marked do_not_contact (or scanned by another run) since the list was read.
    const fresh = actionable(readCompanies(csvPath)).find((r) => r[KEY_COLUMN] === record[KEY_COLUMN]);
    if (!fresh) continue;

    const website = record[KEY_COLUMN];
    const domain = domainOf(website);
    if (await guarded(website)) continue;
    const { origin, note: originNote } = await scanOrigin(record);
    const startedAt = new Date();
    const logFile = path.join(outDir, domain, 'scan.log');
    console.log(`\n[${++done}/${todo.length}] ${domain} → ${origin}`);
    if (originNote) console.log(`    (${originNote})`);

    const args = [`--origin=${origin}`, '--lead', ...(pageLimit ? [`--limit=${pageLimit}`] : [])];
    const run = await runAuditProcess(args, { timeoutMs: timeoutMin * 60_000, logFile });
    const summary = readLatestRun(origin, LEAD_RESULTS_DIR, startedAt);
    const seconds = Math.round(run.durationMs / 1000);

    let note: string;
    let ok = false;
    if (run.timedOut) note = `timed out after ${timeoutMin} min`;
    else if (!run.ok) note = `audit exited with code ${run.exitCode}`;
    else if (!summary) note = 'no run folder written';
    else if (summary.pagesOk === 0) {
      const errors = Object.keys(summary.errors)
        .filter((k) => !/^total/i.test(k))
        .join(', ');
      note = `no page could be read${errors ? ` (${errors})` : ''}`;
    } else {
      ok = true;
      note = `${summary.pagesOk} page(s) read, ${summary.leadScan?.requests?.total ?? '?'} requests, ${seconds}s`;
    }

    const attempts = attemptsOf(fresh) + 1;
    updateCompanies(csvPath, [
      {
        website,
        values: {
          ...stageValues(ok ? 'scanned' : 'failed', new Date()),
          run_dir: ok && summary ? summary.runDir : (fresh.run_dir ?? ''),
          scan_attempts: String(attempts),
          scan_note: note,
        },
      },
    ]);
    appendScanLog([
      domain,
      startedAt.toISOString(),
      ok ? 'scanned' : 'failed',
      String(seconds),
      String(summary?.pagesOk ?? 0),
      String(summary?.pagesFailed ?? 0),
      String(summary?.leadScan?.pageLoads?.total ?? summary?.leadScan?.pagesLoaded ?? ''),
      String(summary?.leadScan?.requests?.total ?? ''),
      summary ? (summary.hasFieldData ? 'yes' : 'no') : '',
      note,
    ]);
    outcomes.push(ok ? 'scanned' : 'failed');
    console.log(`    ${ok ? '✓' : '✗'} ${note}${ok ? '' : ` — log: ${logFile}`}`);
    if (ok && summary && !flag('scan-only')) {
      const row = readCompanies(csvPath).find((r) => r[KEY_COLUMN] === website);
      if (row) await gateOne(row, summary.runDir, gateBrowserEnabled());
    }
  }

  printTable(
    'This run',
    count(outcomes, (o) => o),
    outcomes.length,
  );
  console.log(`\nPer-scan measurements: ${path.join(outDir, 'scan-log.csv')}`);
}

/** Why Chromium cannot be launched with the crawler's defaults, or undefined when it starts. */
async function browserLaunchError(): Promise<string | undefined> {
  try {
    const browser = await chromium.launch();
    await browser.close();
    return undefined;
  } catch (error) {
    // Playwright's message ends in a large boxed install hint; the first line names the cause.
    return ((error as Error).message ?? String(error)).split('\n')[0];
  }
}

const gateBrowserEnabled = () => !flag('no-browser');

function readStack(domain: string): FingerprintResult | null {
  try {
    return JSON.parse(fs.readFileSync(stackJsonPath(domain, outDir), 'utf8')) as FingerprintResult;
  } catch {
    return null;
  }
}

function warnDisclosure(lead: LeadFile): void {
  if (!lead.disclosure.length) return;
  console.log(
    `      ⚠️  Security exposure found (${lead.disclosure.map((d) => d.check).join(', ')}): disclose it before any outreach. Row marked disclosed=pending.`,
  );
}

/** Data a re-check fetched again, used in place of what the scan and the fingerprint stored. */
interface GateRefresh {
  cruxData?: RunMetadata['cruxData'];
  stack?: StackProfile | null;
  /**
   * Says why the finished run concludes nothing (a re-check that could not look), or null. By
   * default a run whose control could not read the site is inconclusive.
   */
  inconclusive?: (lead: LeadFile) => string | null;
}

/** A gate run that could not read the site at all is not a result. */
const unreadableSite = (lead: LeadFile): string | null =>
  lead.control.blocked ? `the site could not be read (${lead.control.note ?? 'the control failed'})` : null;

/** Runs the gate for one row on one run folder, writes lead.json and moves the row's stage. */
async function gateOne(
  given: CompanyRecord,
  runDir: string,
  useBrowser: boolean,
  refresh: GateRefresh = {},
): Promise<LeadFile | null> {
  const website = given[KEY_COLUMN];
  const domain = domainOf(website);
  // The gate sends requests to the site: the row is read again and the guard asked first, every time
  // (a long batch reads the list once; a mark or a suppression may have come since).
  if (await guarded(website)) return null;
  const record = actionable(readCompanies(csvPath)).find((r) => r[KEY_COLUMN] === website) ?? given;
  let run;
  try {
    run = loadRun(runDir);
  } catch (error) {
    console.log(`    ✗ gate: ${(error as Error).message}`);
    return null;
  }
  if (refresh.cruxData !== undefined) run.metadata.cruxData = refresh.cruxData;
  const stack = refresh.stack !== undefined ? refresh.stack : (readStack(domain)?.profile ?? null);
  // Each gate run keeps its evidence in its own folder, so a later run never overwrites it.
  const runStamp = gateRunStamp(new Date().toISOString());
  const browser = useBrowser
    ? new PlaywrightGateBrowser(path.join(leadDir(runDir), 'evidence', runStamp), leadDir(runDir))
    : null;
  let lead: LeadFile;
  try {
    const gate = await runGate(
      run,
      stack,
      { get: httpPageFetcher, browser, dns: defaultDohResolvers() },
      { minCauses: numberOption('min-causes', GATE_DEFAULTS.minCauses), suspendedTypes: Object.keys(readSuspended()) },
    );
    lead = buildLeadFile({
      domain,
      company: record.company ?? domain,
      run,
      stack,
      gate,
      fitScore: record.fit_score ? Number(record.fit_score) : null,
      runStamp,
    });
  } finally {
    await browser?.close();
  }
  const inconclusive = (refresh.inconclusive ?? unreadableSite)(lead);
  if (inconclusive) lead.inconclusive = inconclusive;
  const file = writeLeadFile(lead);

  const stage = stageOf(record);
  if (inconclusive) {
    // Kept on disk (with its evidence) and marked, but it moves no fact into the row and is not
    // published as the prospect's latest lead summary. A batch gate counts the attempt (a site that
    // keeps refusing us becomes unreadable); a re-check reports its own outcome and counts nothing.
    // A disclosure comes from the scan data, not from this run, so it is recorded either way.
    const values = refresh.inconclusive
      ? lead.disclosure.length && !record.disclosed?.trim()
        ? { disclosed: 'pending' }
        : {}
      : inconclusiveGateValues(record, inconclusive, { disclosure: lead.disclosure.length > 0 });
    if (Object.keys(values).length) updateCompanies(csvPath, [{ website, values }]);
    const moved = 'stage' in values ? ` → ${String((values as Record<string, string>).stage)}` : '';
    console.log(`    gate: inconclusive — ${inconclusive}${moved}`);
    warnDisclosure(lead);
    console.log(`      ${file}`);
    return lead;
  }
  const next = lead.teaserReady ? 'teaser_ready' : 'no_teaser';
  const values: Record<string, string> = {
    run_dir: runDir,
    gate_at: lead.checkedAt,
    gate_causes: lead.causes.join('; '),
    gate_attempts: '',
    gate_note: '',
  };
  // Only rows in the scan part of the lifecycle move; a row already approved or sent keeps its stage.
  if (GATE_MOVES_STAGES.includes(stage)) {
    Object.assign(values, stageValues(next, new Date()));
  }
  if (lead.disclosure.length && !record.disclosed?.trim()) values.disclosed = 'pending';
  updateCompanies(csvPath, [{ website, values }]);

  const control = lead.control.note ? ` (control: ${lead.control.note})` : '';
  console.log(
    `    gate: ${lead.causes.length} distinct cause(s)${lead.causes.length ? ` — ${lead.causes.join(', ')}` : ''} → ${next}${control}`,
  );
  for (const h of lead.highlights) console.log(`      • ${h.fact}`);
  const moved = (lead.previous?.changes ?? []).filter((c) => c.change !== 'confirmed');
  if (lead.previous) {
    console.log(
      `      since the run of ${lead.previous.checkedAt.slice(0, 16).replace('T', ' ')}: ${moved.length ? `${moved.length} change(s)` : 'every fact confirmed again'}`,
    );
    for (const c of moved) {
      const what =
        c.change === 'new'
          ? `new: ${c.after}`
          : c.change === 'gone'
            ? `gone: ${c.before} (${c.reason})`
            : `changed: ${c.before} → ${c.after}`;
      console.log(`        ${c.rootCause} ${what}`.slice(0, 400));
    }
  }
  warnDisclosure(lead);
  console.log(`      ${file}`);
  if (teaserLocked(stage)) {
    // The teaser a reviewer approved is the one that is sent: a later run never rewrites it.
    if (lead.teaserReady) console.log(`      teaser left as approved (row is ${stage})`);
  } else if (lead.teaserReady && !lead.disclosure.length) await writeTeaser(lead);
  await publishAfterGate(website, runDir, lead);
  return lead;
}

/**
 * Writes teaser.md and email.md next to lead.json, and teaser.pdf only on request (`--pdf`).
 * Returns false when no teaser may be built.
 */
async function writeTeaser(lead: LeadFile): Promise<boolean> {
  const dir = leadDir(lead.runDir);
  let teaser;
  try {
    teaser = buildTeaser(lead, loadTeaserConfig());
  } catch (error) {
    if (!(error instanceof TeaserError)) throw error;
    console.log(`      no teaser: ${error.message}`);
    return false;
  }
  fs.writeFileSync(path.join(dir, 'teaser.md'), teaser.markdown);
  fs.writeFileSync(path.join(dir, 'email.md'), teaser.email);
  if (!(flag('pdf') || pdfRequested())) {
    // A PDF left from an earlier run would no longer match the text.
    fs.rmSync(path.join(dir, 'teaser.pdf'), { force: true });
    console.log(`      teaser: ${path.join(dir, 'teaser.md')}`);
    console.log(`      for the PDF: npx tsx scripts/lead-pipeline.ts teaser --only=${lead.domain} --pdf`);
    return true;
  }
  try {
    await renderMarkdownToPdf(teaser.markdown, path.join(dir, 'teaser.pdf'), {
      title: teaser.subject,
      imageBaseDir: dir,
      customCss: TEASER_CSS,
    });
    console.log(`      teaser: ${path.join(dir, 'teaser.pdf')}`);
  } catch (error) {
    console.log(`      teaser.md written; the PDF failed: ${(error as Error).message}`);
  }
  return true;
}

const positional = (n: number) => argv.filter((a) => !a.startsWith('--'))[n];

/** The first row of a domain; exits when there is none or when any row of the domain is do_not_contact. */
function findRow(domain: string | undefined): CompanyRecord {
  return findRowWithSiblings(domain).record;
}

function findRowWithSiblings(
  domain: string | undefined,
  opts: { allowDoNotContact?: boolean } = {},
): { record: CompanyRecord; rows: CompanyRecord[] } {
  const found = findProspect(readCompanies(csvPath), domain, opts);
  if ('error' in found) {
    console.error(found.error.startsWith('No row') ? `${found.error} in ${csvPath}` : found.error);
    process.exit(1);
  }
  return found;
}

/** The columns that name an approved gate run: its stamp and its run folder. */
function approvedRunValues(lead: LeadFile): Record<string, string> {
  return { approved_run: keepGateRun(lead), approved_run_dir: lead.runDir };
}

/**
 * The lead whose teaser the reviewer approved: the gate run recorded at approval (`approved_run`),
 * in the folder recorded with it (`approved_run_dir`),
 * kept under lead/gate-runs/. Rows approved before that column existed fall back to lead.json.
 */
function approvedLeadOf(record: CompanyRecord): LeadFile {
  const stamp = record.approved_run?.trim();
  // The folder is stored with the stamp: a later gate --run or scan may point run_dir elsewhere.
  const runDir = record.approved_run_dir?.trim() || record.run_dir?.trim();
  if (stamp && runDir) {
    const kept = readGateRun(runDir, stamp);
    if (kept) return kept;
    console.error(
      `${domainOf(record[KEY_COLUMN])}: the approved gate run ${stamp} is missing from ${runDir}/lead/gate-runs.`,
    );
    process.exit(1);
  }
  return leadOf(record);
}

function leadOf(record: CompanyRecord): LeadFile {
  const lead = record.run_dir?.trim() ? readLeadFile(record.run_dir.trim()) : null;
  if (!lead) {
    console.error(
      `${domainOf(record[KEY_COLUMN])}: no lead.json yet. Run \`gate --only=${domainOf(record[KEY_COLUMN])}\` first.`,
    );
    process.exit(1);
  }
  return lead;
}

async function teaser() {
  const only = option('only');
  const todo = actionable(readCompanies(csvPath)).filter((r) =>
    only ? domainOf(r[KEY_COLUMN]) === domainOf(only) : stageOf(r) === 'teaser_ready',
  );
  if (!todo.length) {
    console.log('No row is teaser_ready.');
    return;
  }
  for (const record of todo) {
    const domain = domainOf(record[KEY_COLUMN]);
    const stage = stageOf(record);
    console.log(`\n${domain}`);
    if (record.disclosed === 'pending') {
      console.log('      blocked: a security disclosure is pending for this company.');
      continue;
    }
    if (teaserLocked(stage)) {
      // The approved text again (for the PDF), never a later run's facts; dated with the last re-check.
      const approved = approvedLeadOf(record);
      await writeTeaser({ ...approved, checkedAt: record.rechecked_at?.trim() || approved.checkedAt });
      continue;
    }
    if (stage !== 'teaser_ready') {
      console.log(`      skipped: the row is ${stage}; only a teaser_ready or approved row has a teaser.`);
      continue;
    }
    await writeTeaser(leadOf(record));
  }
}

function review() {
  const cards: ReviewCard[] = [];
  for (const record of actionable(readCompanies(csvPath))) {
    if (stageOf(record) !== 'teaser_ready' || !record.run_dir?.trim()) continue;
    const lead = readLeadFile(record.run_dir.trim());
    if (lead) cards.push({ lead, stage: stageOf(record), disclosed: record.disclosed ?? '' });
  }
  cards.sort((a, b) => (b.lead.fitScore ?? 0) - (a.lead.fitScore ?? 0));
  const file = path.join(LEAD_RESULTS_DIR, 'leads-review.html');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buildReviewPage(cards, path.dirname(file)));
  console.log(`${cards.length} teaser(s) to review: ${file}`);
}

function approve() {
  const record = findRow(positional(1));
  const domain = domainOf(record[KEY_COLUMN]);
  if (stageOf(record) !== 'teaser_ready') {
    console.error(`${domain} is ${stageOf(record)}, not teaser_ready.`);
    process.exit(1);
  }
  if (record.disclosed === 'pending') {
    console.error(`${domain}: a security disclosure is pending. Send it and run \`disclosed ${domain}\` first.`);
    process.exit(1);
  }
  const lead = leadOf(record);
  const now = new Date();
  // The approved run is kept by its stamp and folder: a re-check compares against it, and its teaser is the one sent.
  if (
    !mustUpdate([
      { website: record[KEY_COLUMN], values: { ...stageValues('approved', now), ...approvedRunValues(lead) } },
    ])
  )
    return;
  appendReviewRows(
    teaserHighlights(lead).map((h, i) => ({
      reviewedAt: now.toISOString(),
      domain,
      highlight: i + 1,
      type: h.type,
      rootCause: h.rootCause,
      verdict: 'approve' as const,
      factual: false,
      reason: '',
      fact: h.fact,
    })),
  );
  console.log(
    `${domain}: approved. On the day of sending run \`recheck ${domain}\`, then send email.md with teaser.pdf (\`teaser --only=${domain} --pdf\` prints it).`,
  );
}

function reject() {
  const record = findRow(positional(1));
  const domain = domainOf(record[KEY_COLUMN]);
  const n = numberOption('highlight', 0);
  const reason = option('reason')?.trim();
  const lead = leadOf(record);
  const highlight = lead.highlights[n - 1];
  if (!highlight || !reason) {
    console.error('Usage: reject <domain> --highlight=<1-3> --reason="…" [--factual]');
    process.exit(1);
  }
  if (stageOf(record) !== 'teaser_ready') {
    console.error(`${domain} is ${stageOf(record)}, not teaser_ready.`);
    process.exit(1);
  }
  const factual = flag('factual');
  const now = new Date();
  if (!mustUpdate([{ website: record[KEY_COLUMN], values: stageValues('rejected', now) }])) return;
  appendReviewRows([
    {
      reviewedAt: now.toISOString(),
      domain,
      highlight: n,
      type: highlight.type,
      rootCause: highlight.rootCause,
      verdict: 'reject',
      factual,
      reason,
      fact: highlight.fact,
    },
  ]);
  console.log(`${domain}: highlight ${n} rejected (${reason}).`);
  if (factual) {
    suspendType(highlight.type, domain, reason);
    console.log(
      `The "${highlight.type}" type is suspended: the gate will not pass it for any prospect until \`resume-type ${highlight.type}\`.`,
    );
  }
}

async function recheck() {
  let record = findRow(positional(1));
  const website = record[KEY_COLUMN];
  const domain = domainOf(website);
  if (stageOf(record) !== 'approved') {
    console.error(`${domain} is ${stageOf(record)}; only an approved teaser is rechecked.`);
    process.exit(1);
  }
  if (argv.some((a) => a === '--abandon' || a.startsWith('--abandon='))) return abandonRecheck(record);
  if (await guarded(website)) {
    process.exitCode = 1;
    return;
  }
  if (!record.approved_run?.trim()) {
    // Approved before the approved run was recorded: record it now, before a new gate run replaces lead.json.
    if (!mustUpdate([{ website, values: approvedRunValues(leadOf(record)) }])) return;
    record = findRow(domain);
  }
  const approved = approvedLeadOf(record);
  const shown = teaserHighlights(approved);
  console.log(`${domain}: checking the ${shown.length} approved point(s) again…`);
  const { refresh, refreshed, failures } = await refreshStoredFacts(website, shown);
  // A source that did not answer is not evidence that a fact went away: nothing is concluded.
  if (failures.length) return cannotRecheck(domain, failures);
  // Judged inside the gate run, so a run that could not look is marked inconclusive before it is
  // saved, and moves nothing. Speed facts are read for the approved metric from today's CrUX directly:
  // the gate keeps one per root cause, and another metric that also turned poor would hide it.
  const judged: { verdict?: RecheckVerdict } = {};
  const after = await gateOne(record, approved.runDir, gateBrowserEnabled(), {
    ...refresh,
    inconclusive: (lead) => {
      const base = {
        control: { homepage: lead.control.homepage, randomMissing: lead.control.randomMissing },
        checkedAt: lead.checkedAt,
      };
      const direct = refresh.cruxData ? vitalsHighlightsFrom(refresh.cruxData, base) : [];
      judged.verdict = recheckVerdict(shown, lead, refreshed, direct);
      return judged.verdict.outcome === 'not-checked' ? judged.verdict.reasons.join('; ') : null;
    },
  });
  const verdict = judged.verdict ?? recheckVerdict(shown, null, refreshed);
  if (verdict.outcome === 'not-checked' || !after) return cannotRecheck(domain, verdict.reasons);
  const now = new Date();
  if (verdict.pass) {
    // The approved wording, dated with today's check; a speed fact carries today's figure.
    const sent = new Map(shown.map((h, i) => [h, verdict.send[i] ?? h]));
    const updated = approved.highlights.some((h) => sent.has(h) && sent.get(h) !== h);
    const lead: LeadFile = {
      ...approved,
      checkedAt: after.checkedAt,
      highlights: approved.highlights.map((h) => sent.get(h) ?? h),
    };
    if (!(await writeTeaser(lead))) return cannotRecheck(domain, ['the teaser could not be rebuilt']);
    const values: Record<string, string> = { rechecked_at: now.toISOString() };
    // The text now sent (today's speed figure) becomes the approved run that later re-checks and
    // `teaser --only` read.
    if (updated)
      Object.assign(
        values,
        approvedRunValues({ ...lead, runStamp: `${after.runStamp ?? gateRunStamp(after.checkedAt)}-sent` }),
      );
    if (!mustUpdate([{ website, values }])) return;
    console.log(
      `\n${domain}: all ${shown.length} point(s) still hold. The teaser carries today's date; send it today, then run \`mark ${domain} sent\`.`,
    );
    return;
  }
  // A fact was observed changed or gone: the fresh gate result decides where the row goes next,
  // and its teaser (if any) goes to review.
  updateCompanies(csvPath, [
    {
      website,
      values: {
        ...stageValues(after.teaserReady ? 'teaser_ready' : 'no_teaser', now),
        rechecked_at: '',
        approved_run: '',
        approved_run_dir: '',
      },
    },
  ]);
  if (after.teaserReady && !after.disclosure.length) await writeTeaser(after);
  console.log(`\n${domain}: ${verdict.reasons.join('; ')}. Do not send. The row needs a new review.`);
  process.exitCode = 1;
}

/**
 * `recheck <domain> --abandon=teaser_ready|rejected --reason="…"`: an approved teaser that cannot be
 * rechecked (the site keeps refusing us, a source stays down) is moved by the operator back to review
 * or set aside. Nothing is asked of the site; the reason is kept on the row and printed.
 */
function abandonRecheck(record: CompanyRecord): void {
  const domain = domainOf(record[KEY_COLUMN]);
  const to = option('abandon') ?? '';
  const reason = option('reason')?.trim();
  if (!(ABANDON_TARGETS as readonly string[]).includes(to) || !reason) {
    console.error(`Usage: recheck <domain> --abandon=<${ABANDON_TARGETS.join('|')}> --reason="…"`);
    process.exit(1);
  }
  const target = to as (typeof ABANDON_TARGETS)[number];
  if (!mustUpdate([{ website: record[KEY_COLUMN], values: abandonValues(target, reason) }])) return;
  console.log(
    `${domain}: approved → ${target} (${reason}). The approved teaser is withdrawn${target === 'teaser_ready' ? '; it is back in review' : ''}.`,
  );
}

/** The re-check could not look: say why, exit non-zero, and leave the row approved and as it was. */
function cannotRecheck(domain: string, reasons: string[]): void {
  console.error(
    `\n${domain}: cannot recheck: ${reasons.join('; ')}. The row stays approved and was not changed; do not send today, try again later.`,
  );
  process.exitCode = 1;
}

/** The CrUX key the lead scan uses: CRUX_API_KEY, else the audit config's `apiKeys.crux`. */
function cruxApiKey(): string | null {
  if (process.env.CRUX_API_KEY) return process.env.CRUX_API_KEY;
  const config = loadConfig() as { apiKeys?: { crux?: string | null } };
  return config.apiKeys?.crux ?? null;
}

/**
 * Facts the gate reads from stored data (real-user figures from the scan, versions from the
 * fingerprint) prove nothing when the same data is read again: a re-check fetches them anew.
 * CrUX goes to Google; the fingerprint is the homepage and robots.txt, like stage 1. When a source
 * cannot be read, `failures` says why and the re-check stops without a verdict.
 */
async function refreshStoredFacts(
  website: string,
  shown: Highlight[],
): Promise<{ refresh: GateRefresh; refreshed: Set<string>; failures: string[] }> {
  const refresh: GateRefresh = {};
  const refreshed = new Set<string>();
  const failures: string[] = [];
  const vitals = shown.find((h) => h.type === 'poor-vitals');
  if (vitals) {
    const key = cruxApiKey();
    const origin = new URL(vitals.url).searchParams.get('url') ?? originOf(website);
    const crux = key ? await CrUXAPI.fetchOriginCrUX(origin, key, 'PHONE').catch(() => null) : null;
    if (crux) {
      refresh.cruxData = crux as RunMetadata['cruxData'];
      refreshed.add('poor-vitals');
    } else {
      failures.push(
        key
          ? 'the Chrome UX Report gave no real-user data for the site'
          : 'no CrUX API key (CRUX_API_KEY or apiKeys.crux in the audit config) to fetch real-user data again',
      );
    }
  }
  if (shown.some((h) => h.type === 'end-of-life')) {
    const fp = await fingerprintSite(website).catch(() => null);
    if (fp && !fp.unreadableReason) {
      refresh.stack = fp.profile;
      refreshed.add('end-of-life');
    } else
      failures.push(
        `the homepage could not be read for the software versions (${fp?.unreadableReason ?? 'no answer'})`,
      );
  }
  return { refresh, refreshed, failures };
}

function mark() {
  const to = positional(2) ?? '';
  const allowed = ['sent', 'replied', 'no_reply', 'call_booked', 'full_audit', 'do_not_contact'];
  if (!isStage(to) || !allowed.includes(to)) {
    console.error(`Usage: mark <domain> <${allowed.join('|')}>`);
    process.exit(1);
  }
  const named = positional(1);
  const companyRows = (): CompanyRecord[] =>
    readCompanies(csvPath).filter(
      (r) => r[KEY_COLUMN]?.trim() && companyDomainOf(r[KEY_COLUMN]) === companyDomainOf(named ?? ''),
    );
  // A CSV marked before the mark covered subdomains has the named host marked and a sibling not: the sibling is the row to move.
  let unmarkedSibling: CompanyRecord | undefined;
  if (to === 'do_not_contact' && named?.trim()) {
    const rows = companyRows();
    if (rows.length && rows.every(isDoNotContact)) {
      console.log(`${domainOf(named)}: already do_not_contact`);
      return;
    }
    const own = rowsOfDomain(rows, named);
    if (own.length && own.every(isDoNotContact)) unmarkedSibling = rows.find((r) => !isDoNotContact(r));
  }
  const record = unmarkedSibling ?? findRowWithSiblings(named, { allowDoNotContact: to === 'do_not_contact' }).record;
  const domain = domainOf(record[KEY_COLUMN]);
  const from = stageOf(record);
  if (!canMove(from, to)) {
    console.error(`${domain} is ${from}; it cannot move to ${to}.`);
    process.exit(1);
  }
  if (to === 'sent') {
    const today = new Date().toISOString().slice(0, 10);
    if ((record.rechecked_at ?? '').slice(0, 10) !== today) {
      console.error(
        `${domain}: run \`recheck ${domain}\` today before sending. A teaser is only sent on the day its facts were last confirmed.`,
      );
      process.exit(1);
    }
  }
  // do_not_contact is about the company: every row of its domain and subdomains gets it, whatever its spelling.
  const targets =
    to === 'do_not_contact'
      ? [
          ...new Map(
            companyRows()
              .filter((r) => !isDoNotContact(r))
              .map((r) => [r[KEY_COLUMN], r]),
          ).values(),
        ]
      : [record];
  const now = new Date();
  if (!mustUpdate(targets.map((r) => ({ website: r[KEY_COLUMN], values: stageValues(to, now) })))) return;
  console.log(`${domain}: ${from} → ${to}${to === 'do_not_contact' ? ' (permanent)' : ''}`);
}

function precision() {
  const rows = readReviewRows();
  if (!rows.length) {
    console.log('No verdicts recorded yet.');
    return;
  }
  console.log(`${rows.length} highlight verdict(s) in docs/gtm/review-log.csv\n`);
  console.log('  type                 approved  rejected  factual  approval');
  for (const t of precisionByType(rows)) {
    console.log(
      `  ${t.type.padEnd(20)} ${String(t.approved).padStart(8)}  ${String(t.rejected).padStart(8)}  ${String(t.factual).padStart(7)}  ${(t.rate * 100).toFixed(0).padStart(7)}%`,
    );
  }
  const suspended = Object.entries(readSuspended());
  if (suspended.length) {
    console.log('\nSuspended types:');
    for (const [type, s] of suspended) console.log(`  ${type} since ${s.since} (${s.domain}: ${s.reason})`);
  }
}

async function gate() {
  const only = option('only');
  const explicitRun = option('run');
  if (explicitRun && !only) {
    console.error('--run needs --only=<domain> to say which row the run belongs to');
    process.exit(1);
  }
  const todo = actionable(readCompanies(csvPath)).filter((r) => {
    if (only) return domainOf(r[KEY_COLUMN]) === domainOf(only);
    return stageOf(r) === 'scanned' && r.run_dir?.trim();
  });
  if (!todo.length) {
    console.log('Nothing to gate. Rows need stage `scanned` and a run_dir; or use --only=<domain> [--run=<dir>].');
    return;
  }
  const results: string[] = [];
  for (const [i, record] of todo.entries()) {
    const runDir = explicitRun ?? record.run_dir?.trim();
    console.log(`\n[${i + 1}/${todo.length}] ${domainOf(record[KEY_COLUMN])}`);
    if (explicitRun && teaserLocked(stageOf(record))) {
      console.error(
        `    ✗ the row is ${stageOf(record)}: its approved teaser belongs to its own run. Use \`recheck\` (approved) or leave it; --run is refused.`,
      );
      process.exitCode = 1;
      continue;
    }
    if (!runDir) {
      console.log('    ✗ no run folder on the row; scan it first or pass --run=<dir>');
      continue;
    }
    const lead = await gateOne(record, runDir, gateBrowserEnabled());
    if (lead) results.push(lead.inconclusive ? 'inconclusive' : lead.teaserReady ? 'teaser_ready' : 'no_teaser');
  }
  if (results.length > 1) {
    printTable(
      'Gate result',
      count(results, (r) => r),
      results.length,
    );
    console.log(
      `\nTeaser yield: ${results.filter((r) => r === 'teaser_ready').length} of ${results.length} scanned prospect(s).`,
    );
  }
}

/**
 * Weighs and orders the facts already on disk again, with no request to any site, and moves rows
 * between teaser_ready and no_teaser to match. A teaser whose facts changed order is rebuilt.
 */
async function rerank() {
  const only = option('only');
  const minCauses = numberOption('min-causes', GATE_DEFAULTS.minCauses);
  const rows = actionable(readCompanies(csvPath)).filter((r) => {
    if (only) return domainOf(r[KEY_COLUMN]) === domainOf(only);
    return ['teaser_ready', 'no_teaser'].includes(stageOf(r)) && r.run_dir?.trim();
  });
  const results: string[] = [];
  const moved: string[] = [];
  for (const record of rows) {
    const domain = domainOf(record[KEY_COLUMN]);
    if (teaserLocked(stageOf(record))) {
      console.log(`${domain}: ${stageOf(record)}; its approved facts and teaser are left as they are.`);
      continue;
    }
    const lead = record.run_dir?.trim() ? readLeadFile(record.run_dir.trim()) : null;
    if (!lead) continue;
    if (lead.inconclusive) {
      console.log(`${domain}: the latest gate run was inconclusive (${lead.inconclusive}); gate it again first.`);
      continue;
    }
    const before = lead.highlights.map((h) => `${h.rootCause}:${h.weight ?? ''}`).join('|');
    lead.highlights = rankHighlights(lead.highlights);
    lead.causes = lead.highlights.map((h) => h.rootCause);
    lead.teaserReady = isTeaserReady(lead.highlights, minCauses);
    const changed = before !== lead.highlights.map((h) => `${h.rootCause}:${h.weight ?? ''}`).join('|');
    if (changed) {
      lead.rerankedAt = new Date().toISOString();
      rewriteLeadFile(lead);
    }
    const stage = stageOf(record);
    const next = lead.teaserReady ? 'teaser_ready' : 'no_teaser';
    results.push(next);
    const values: Record<string, string> = { gate_causes: lead.causes.join('; ') };
    if (['teaser_ready', 'no_teaser'].includes(stage) && stage !== next) {
      Object.assign(values, stageValues(next, new Date()));
      moved.push(`${domain}: ${stage} → ${next}`);
    }
    updateCompanies(csvPath, [{ website: record[KEY_COLUMN], values }]);
    const client = api();
    if (client && record.audit_id?.trim()) {
      // A rerank is a gate run of its own: appended, nothing else changes.
      const res = await publishGateRun(client, record.audit_id.trim(), {
        ...lead,
        rerankedAt: lead.rerankedAt ?? new Date().toISOString(),
      }).catch((e: Error) => {
        console.log(`    ⚠️  publish failed: ${e.message}`);
        return null;
      });
      if (res && !res.duplicate) console.log(`    published gate run ${res.gate_run_id}`);
    }
    const heavy = lead.highlights.filter((h) => h.weight === 'heavy').map((h) => h.rootCause);
    console.log(
      `${domain}: ${lead.causes.length} cause(s), heavy: ${heavy.length ? heavy.join(', ') : 'none'} → ${next}`,
    );
    if (lead.teaserReady && changed && !lead.disclosure.length && ['teaser_ready', 'no_teaser'].includes(stage)) {
      await writeTeaser(lead);
    }
  }
  if (moved.length) console.log(`\nMoved:\n  ${moved.join('\n  ')}`);
  if (results.length > 1) {
    printTable(
      'After reranking',
      count(results, (r) => r),
      results.length,
    );
  }
}

function disclosed() {
  if (!positional(1)) {
    console.error('Usage: lead-pipeline.ts disclosed <domain>');
    process.exit(1);
  }
  const record = findRow(positional(1));
  if (!mustUpdate([{ website: record[KEY_COLUMN], values: { disclosed: new Date().toISOString().slice(0, 10) } }]))
    return;
  console.log(`${domainOf(record[KEY_COLUMN])}: disclosure recorded as sent today. Outreach is no longer blocked.`);
}

async function main() {
  if (!command || flag('help')) usage();
  if (store.kind === 'csv' && !fs.existsSync(csvPath)) {
    console.error(`Prospect list not found: ${csvPath}`);
    process.exit(1);
  }
  // These read only the review log: they need no prospect list, so they also work with the platform down.
  if (command === 'precision' || command === 'resume-type') return run();
  if (['scan', 'gate', 'recheck'].includes(command)) {
    // Fails closed before any site is touched: an unreadable suspension file is not "nothing suspended".
    try {
      readSuspended();
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
  }
  try {
    await store.load();
  } catch (error) {
    // Fail closed: without the list (and its do_not_contact rows) nothing is read or scanned.
    console.error(`The prospect list could not be loaded. ${(error as Error).message}`);
    process.exit(1);
  }
  if (store.kind === 'api') console.log(`Prospects: ${process.env.AUDIT_API_URL} (API store; the CSV is not written)`);
  let failure: unknown;
  try {
    await run();
  } catch (error) {
    failure = error;
  }
  // Always flush: stages reached before a failure are sent (or saved for the next run).
  try {
    await store.flush();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
  if (failure) throw failure;
}

async function run() {
  switch (command) {
    case 'publish':
      await publish();
      break;
    case 'fingerprint':
      await fingerprint();
      break;
    case 'summary':
      summary();
      break;
    case 'score':
      score();
      break;
    case 'select':
      select();
      break;
    case 'scan':
      await scan();
      break;
    case 'gate':
      await gate();
      break;
    case 'rerank':
      await rerank();
      break;
    case 'disclosed':
      disclosed();
      break;
    case 'teaser':
      await teaser();
      break;
    case 'review':
      review();
      break;
    case 'approve':
      approve();
      break;
    case 'reject':
      reject();
      break;
    case 'recheck':
      await recheck();
      break;
    case 'mark':
      mark();
      break;
    case 'precision':
      precision();
      break;
    case 'resume-type': {
      const type = positional(1) ?? '';
      console.log(resumeType(type) ? `${type}: back on the allowlist.` : `${type || '(no type)'} is not suspended.`);
      break;
    }
    default:
      console.error(`Unknown command: ${command}\n`);
      usage();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
