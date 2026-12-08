/**
 * Optional LLM anomaly-detection pass for Phase 2.
 *
 * Rule-based analyzers can only find what they were coded to look for. This
 * pass gives Claude the captured evidence for each representative page — the
 * screenshot (vision) plus structured signals (buttons, links + HTTP statuses,
 * forms, pagination state, network requests) — and asks it to surface
 * UNEXPECTED functional/UX problems the deterministic checks miss: dead
 * buttons, CTAs to 404s, never-terminating pagination, forms posting nowhere,
 * visually broken layout, placeholder content, and so on.
 *
 * Design mirrors llm-narrative.ts:
 *   • Transport: the shared client in lib/phase4/llm-client.ts.
 *   • Two transports, auto-selected so a key is never required: with
 *     `ANTHROPIC_API_KEY` it POSTs to the API (vision + signals); otherwise, if
 *     the `claude` CLI is on PATH it spawns it headless (keyless). The CLI path
 *     is SIGNALS-ONLY — the headless `claude -p` transport is text-only, so the
 *     screenshot is dropped and only signal-derived anomalies (dead links,
 *     failed requests, unbounded pagination, form actions) are reachable.
 *     Returns [] only when neither transport is available, or on any failure.
 *   • Disk-cached by SHA of (model, system, page-signals, screenshot bytes) so
 *     re-runs are free.
 *   • Bounded cost: runs only over the small representative-page sample.
 *
 * Cost: vision + signals at Sonnet pricing is roughly $0.02–0.05 per page;
 * a default 10-page sample is ~$0.2–0.5 per audit.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import type { PageInfo } from '../types';
import type { Section } from './categorize';
import type { AuditArtifacts } from './types';
import { callLlmText, resolveLlmTransport } from '../phase4/llm-client';
import { PhaseProgress } from '../utils/phase-progress';

/** Anthropic rejects images over 5MB; skip vision (signals only) past this. */
const MAX_IMAGE_BYTES = 4_500_000;

const VALID_SECTIONS: Section[] = ['performance', 'seo', 'privacy', 'accessibility', 'ux', 'technical'];
const VALID_SEVERITIES = ['critical', 'high', 'medium', 'low'];

/** One LLM-discovered problem, ready to merge into a report section. */
export interface Anomaly {
  section: Section;
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  url: string;
  evidence: string;
  recommendation: string;
  /**
   * Stable kebab-case slug naming the defect CLASS (e.g. `clutch-badge-403`,
   * `contact-form-get-action`). The model is asked to reuse the same slug for
   * the same defect across pages so identical findings consolidate into one
   * multi-occurrence finding (see `consolidateAnomalies`). Optional: absent on
   * caches predating this field, which fall back to title-based grouping.
   */
  kind?: string;
  /**
   * All pages where this defect class was found, populated by
   * `consolidateAnomalies`. When present, the report renders one finding with
   * these as its occurrences instead of one finding per page. Undefined before
   * consolidation (one anomaly == one page via `url`/`evidence`).
   */
  occurrences?: Array<{ url: string; evidence: string }>;
}

export interface AnomalyOptions {
  cacheDir?: string;
  model?: string;
  apiKey?: string;
  verbose?: boolean;
  /** Cap on representative pages analysed (cost guard). Default: all sampled. */
  maxPages?: number;
}

const SYSTEM_PROMPT = `You are a senior web QA engineer reviewing ONE page of a website during a technical audit. You receive a screenshot plus structured signals (buttons, links with their HTTP statuses, forms, pagination state, failed network requests).

Find UNEXPECTED, concrete problems that automated rule-based checks miss — especially broken or non-functional UI and logic:
- Buttons or links that go nowhere, to a 404/5xx, or to "#"
- Calls-to-action whose label doesn't match their destination
- Pagination that appears unbounded / never terminates, or "load more" that re-fetches identical content
- Forms with an empty/missing action, self-posting, submitting via GET so fields leak to the URL, posting to the wrong place, or missing critical fields — for ANY of these form empty/missing-action defects, use the EXACT kind "form-empty-action" (see the kind rule below), regardless of the form's label (Contact / Sign Up / Newsletter / …)
- Visually broken layout: overlapping or cut-off content, invisible text, missing images
- Placeholder or contradictory content (lorem ipsum, "TODO", test data)
- Anything a human would immediately call a bug

Rules:
- Report ONLY concrete problems you can point to in the supplied evidence. No speculation. No generic SEO/performance/accessibility advice — other checks cover those.
- If the page looks fine, return an empty array. That is the correct and common answer.
- Each finding must cite the specific evidence (button text, the URL, the status code, what is visible in the screenshot).
- severity by user impact: critical = broken core flow; high = broken important element; medium = degraded; low = minor.
- section = the single best of: performance | seo | privacy | accessibility | ux | technical. Functional/visual bugs are usually "ux" or "technical".

Output ONLY a JSON array (no prose, no markdown fences). Each item:
{"title": string (<=80 chars), "kind": string, "severity": "critical|high|medium|low", "section": "...", "evidence": string, "recommendation": string}
"kind" is a short stable kebab-case slug naming the DEFECT CLASS, not the page — e.g. "clutch-badge-403", "hero-image-404". Use the SAME slug whenever you see the same kind of defect, so identical issues found on different pages can be grouped. Be consistent and generic in the slug; keep page-specific detail in "evidence".
CANONICAL KINDS (use these EXACT slugs so the same defect always groups into one finding): any form with an empty/missing/self-posting action (including GET-with-empty-action, "posts to itself", "no action attribute") → "form-empty-action". Never invent per-form variants like "contact-form-get-action" or "signup-form-empty-action" — they all collapse to "form-empty-action".
Return [] when nothing is wrong.`;

/**
 * Transient gateway statuses. A resource returning one of these at crawl time is
 * usually momentarily unavailable (bad gateway / service unavailable / gateway
 * timeout), NOT a permanently broken resource. Feeding them to the anomaly LLM
 * as failed requests produces false positives — a real audit reported an RH
 * thumbnail as a "broken thumbnail" over a one-off 502. Persistent failures
 * (4xx, and non-transient 5xx like 500/501/505) are kept: they reproduce.
 */
export const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * Failed requests worth surfacing to the anomaly pass: status ≥ 400, EXCLUDING
 * the transient gateway statuses above. Pure + exported for unit testing.
 */
export function collectFailedRequests(
  requests: RequestsFile | null,
): Array<{ url: string; status: number; type?: string }> {
  const out: Array<{ url: string; status: number; type?: string }> = [];
  if (!requests?.requests) return out;
  for (const [url, r] of Object.entries(requests.requests)) {
    if (typeof r.status === 'number' && r.status >= 400 && !TRANSIENT_HTTP_STATUSES.has(r.status)) {
      out.push({ url, status: r.status, type: r.resourceType });
    }
  }
  return out;
}

/** Compact, token-frugal view of a page's interactive signals. */
function buildSignals(page: PageInfo | undefined, requests: RequestsFile | null): Record<string, unknown> {
  const link = page?.linkAnalysis ?? {};
  const failedRequests = collectFailedRequests(requests);
  const pg = page?.paginationData;
  return {
    title: page?.title,
    buttons: (page?.buttons ?? []).slice(0, 40).map((b) => ({ text: b.text, type: b.type })),
    forms: (page?.forms ?? [])
      .slice(0, 10)
      .map((f) => ({
        action: f.action,
        method: f.method,
        inputs: Array.isArray(f.inputs) ? f.inputs.length : undefined,
      })),
    brokenLinks: Array.isArray(link.brokenLinks) ? link.brokenLinks.slice(0, 20) : undefined,
    emptyAnchorLinks: link.emptyAnchorLinks?.slice(0, 15),
    genericAnchorLinks: link.genericAnchorLinks?.slice(0, 15),
    redirectLinks: link.redirectLinks?.slice(0, 15),
    pagination: pg
      ? {
          hasPagination: pg.hasPagination,
          type: pg.type,
          currentPage: pg.currentPage,
          totalPages: pg.totalPages,
          infiniteScrollDetected: pg.infiniteScrollDetected,
          loadMoreDetected: pg.loadMoreDetected,
          linkCount: pg.paginationLinks?.length,
        }
      : undefined,
    ctas: (page?.ctaData?.ctas ?? page?.ctas ?? []).slice(0, 20),
    failedRequests: failedRequests.slice(0, 25),
  };
}

interface RequestsFile {
  url?: string;
  requests?: Record<string, { status?: number; resourceType?: string }>;
}

/** Read + gunzip a JSON file (handles both .json and .json.gz). */
function readMaybeGz<T>(file: string): T | null {
  try {
    const raw = fs.readFileSync(file);
    const text = file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Build a url→PageInfo map for only the sampled URLs (reads page batches). */
function loadSampledPages(runDir: string, wanted: Set<string>): Record<string, PageInfo> {
  const out: Record<string, PageInfo> = {};
  const pagesDir = path.join(runDir, 'pages');
  if (!fs.existsSync(pagesDir)) return out;
  for (const file of fs.readdirSync(pagesDir)) {
    const batch = readMaybeGz<{ pages?: Record<string, PageInfo> }>(path.join(pagesDir, file));
    if (!batch?.pages) continue;
    for (const [url, page] of Object.entries(batch.pages)) {
      if (wanted.has(url)) out[url] = page;
    }
  }
  return out;
}

/** Pick the best on-disk screenshot for a page's evidence dir, or null. */
function pickScreenshot(evidenceDir: string, files: string[]): { data: string; mediaType: string } | null {
  const candidates = ['screenshot.desktop.png', 'screenshot.mobile.png'].filter((f) => files.includes(f));
  for (const name of candidates) {
    const file = path.join(evidenceDir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.size > MAX_IMAGE_BYTES) continue; // too big for the API
      return { data: fs.readFileSync(file).toString('base64'), mediaType: 'image/png' };
    } catch {
      // try next
    }
  }
  return null;
}

/** Defensively parse the model's JSON-array reply into validated anomalies.
 *  Exported for unit testing. */
export function parseAnomalies(text: string, url: string): Anomaly[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end === -1 || end < start) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: Anomaly[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    const evidence = typeof o.evidence === 'string' ? o.evidence.trim() : '';
    if (!title || !evidence) continue;
    const severity = (VALID_SEVERITIES.includes(o.severity as string) ? o.severity : 'medium') as Anomaly['severity'];
    const section = (VALID_SECTIONS.includes(o.section as Section) ? o.section : 'technical') as Section;
    const recommendation = typeof o.recommendation === 'string' ? o.recommendation.trim() : '';
    const kind = typeof o.kind === 'string' && o.kind.trim() ? o.kind.trim().slice(0, 80) : undefined;
    out.push({ section, title: title.slice(0, 120), severity, url, evidence, recommendation, kind });
  }
  return out;
}

/**
 * Detect emergent functional/UX anomalies across the representative-page
 * sample. Returns [] when evidence or the API key is missing, or on failure.
 */
export async function detectAnomalies(artifacts: AuditArtifacts, options: AnomalyOptions = {}): Promise<Anomaly[]> {
  // No key → fall back to the keyless `claude` CLI (signals-only, no vision).
  const transport = resolveLlmTransport(options.apiKey);
  const evidence = artifacts.manifest.evidence;
  if (!transport || !evidence || Object.keys(evidence).length === 0) return [];
  const { useCli } = transport;
  let entries = Object.entries(evidence).filter(([, info]) => info.url);
  if (typeof options.maxPages === 'number' && options.maxPages > 0) {
    entries = entries.slice(0, options.maxPages);
  }

  const wanted = new Set(entries.map(([, info]) => info.url as string));
  const pages = loadSampledPages(artifacts.runDir, wanted);

  const analyzePage = async ([safeName, info]: [string, { url?: string | null; files: string[] }]): Promise<
    Anomaly[]
  > => {
    const url = info.url as string;
    const evidenceDir = path.join(artifacts.runDir, 'evidence', safeName);
    const requests = readMaybeGz<RequestsFile>(path.join(evidenceDir, 'requests.json'));
    const signals = buildSignals(pages[url], requests);
    // The headless CLI transport is text-only, so vision is dropped on that path.
    const screenshot = useCli ? null : pickScreenshot(evidenceDir, info.files);
    const reviewLine = screenshot
      ? 'Review the screenshot and signals.'
      : 'Review the signals (no screenshot available).';
    const userPrompt = `Page URL: ${url}\n\nStructured signals (JSON):\n${JSON.stringify(signals, null, 1)}\n\n${reviewLine} Return the JSON array of problems.`;

    const text = await callLlmText({
      system: SYSTEM_PROMPT,
      user: userPrompt,
      category: 'anomaly',
      cacheDir: options.cacheDir,
      cacheTag: 'anomaly',
      // The screenshot changes the answer as much as the prompt does.
      cacheKeyParts: [screenshot?.data ?? 'no-image'],
      cacheExt: 'json',
      model: options.model,
      apiKey: options.apiKey,
      image: screenshot,
      verbose: options.verbose,
    });
    return text ? parseAnomalies(text, url) : [];
  };

  // API: parallel (cheap HTTPS). CLI: sequential — spawning many headless
  // `claude` processes at once is heavy and the sample is small. Either way,
  // count completed pages so the (LLM-bound, multi-second) pass isn't silent.
  const progress =
    entries.length > 0
      ? new PhaseProgress(`Scanning pages for anomalies${useCli ? ' (CLI)' : ''}`, entries.length)
      : null;
  const trackPage = async (entry: [string, { url?: string | null; files: string[] }]): Promise<Anomaly[]> => {
    const r = await analyzePage(entry);
    progress?.tick();
    return r;
  };

  let results: Anomaly[][];
  if (useCli) {
    results = [];
    for (const entry of entries) results.push(await trackPage(entry));
  } else {
    results = await Promise.all(entries.map(trackPage));
  }
  progress?.done(`Scanned ${entries.length} page(s) for anomalies`);

  return results.flat();
}
