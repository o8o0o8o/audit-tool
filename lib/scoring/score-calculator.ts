/**
 * Score Calculator
 *
 * Anchored to documented methodologies — no string-pattern categorisation or
 * hand-tuned penalty curves.
 *
 *   • Performance   — Lighthouse log-normal CDF per metric, weighted average
 *   • Accessibility — mean of per-page a11yScore (axe-style deductions)
 *   • Security      — mean of per-page securityScore (Observatory deductions)
 *   • SEO           — Ahrefs URL-pass on Error-tier issues
 *   • Technical     — Ahrefs URL-pass on Error-tier issues
 *   • Overall       — weighted average of the above
 *
 * Tier and category are looked up in the issue catalog (lib/scoring/seo-catalog.ts),
 * with severity-based fallback for unknown titles.
 */

import { SCORING, AGENTIC_FINDING_MESSAGES } from '../constants';
import { stripIssueSeverity, compareExamplesWorstFirst, blendOverallScore } from '../utils';
import { EXTENDED_FIX_RECOMMENDATIONS } from './fix-recommendations-extended';
import { logNormalScore, urlPassScore, mean } from './methodologies';
import { classifyIssue, type IssueTier, type IssueCategory } from './seo-catalog';
import { pageStatus } from '../utils/page-status';
import type {
  PerformanceSource,
  PageInfo,
  PageData,
  AnalysisDetail,
  FixRecommendation,
  AuditSummary,
  CategoryScores,
  QuickWinFull,
  AgenticCoverage,
} from '../types';

type AgenticChecks = Record<string, { passed?: boolean } | undefined>;
interface AgenticPage {
  agentic?: { checks?: AgenticChecks; computedHintsUnavailable?: boolean };
}

/** Weight of the per-page checks in the agentic score; llms.txt (site-level) carries the rest. */
export const AGENTIC_PER_PAGE_WEIGHT = 0.8;

function agenticPages(pages: Record<string, PageInfo> | undefined): AgenticPage[] {
  return (Object.values(pages ?? {}) as AgenticPage[]).filter(
    (p) => typeof p === 'object' && p !== null && typeof p.agentic?.checks === 'object' && p.agentic.checks !== null,
  );
}

/**
 * Pages that ran the agentic checks, out of the pages they could run on; null
 * when none did. Redirect stubs, error responses (the 404s a broken link leads
 * to) and non-HTML files are not counted: the checks never run there, so they
 * made a full run read as partial ("ran on 384 of 435 pages").
 */
export function agenticCoverage(pages: Record<string, PageInfo> | undefined): AgenticCoverage | null {
  const covered = agenticPages(pages);
  if (covered.length === 0) return null;
  const eligible = Object.values(pages ?? {}).filter(
    (p) => !p.redirectOnly && !p.nonHtml && (p.status === undefined || p.status === 200),
  ).length;
  return {
    covered: covered.length,
    total: Math.max(eligible, covered.length),
    hintsLimited: covered.filter((p) => p.agentic?.computedHintsUnavailable === true).length,
  };
}

/**
 * 0.8 × mean per-page pass ratio of the four page checks + 0.2 × llms.txt
 * (valid 100, invalid 50, missing 0). Null when no page carries agentic data.
 */
export function scoreAgentic(
  pages: Record<string, PageInfo> | undefined,
  details: Record<string, unknown> | undefined,
): number | null {
  const covered = agenticPages(pages);
  if (covered.length === 0) return null;
  const ratios = covered.map((p) => {
    const checks = Object.values(p.agentic?.checks ?? {}).filter((c) => c !== undefined);
    return checks.length === 0 ? 1 : checks.filter((c) => c?.passed !== false).length / checks.length;
  });
  const perPage = (ratios.reduce((a, b) => a + b, 0) / ratios.length) * 100;
  const messages = Object.keys(details ?? {}).map((m) =>
    stripIssueSeverity(m)
      .replace(/<[^>]*>/g, '')
      .trim(),
  );
  const has = (msg: string) => messages.some((m) => m.startsWith(msg));
  const llms = has(AGENTIC_FINDING_MESSAGES.llmsTxtMissing.message)
    ? 0
    : has(AGENTIC_FINDING_MESSAGES.llmsTxtInvalid.message)
      ? 50
      : 100;
  return Math.round(AGENTIC_PER_PAGE_WEIGHT * perPage + (1 - AGENTIC_PER_PAGE_WEIGHT) * llms);
}

interface EnrichedIssue {
  title: string;
  tier: IssueTier;
  category: IssueCategory;
  /** Occurrence count from the analyzer. May exceed totalPages because the
   *  same URL can be counted multiple times by one finding. */
  affected: number;
  /** Unique URLs that this finding flagged, extracted from detail.examples.
   *  Used by URL-pass scoring to count UNIQUE pages with at least one error,
   *  not the sum of (potentially overlapping) occurrence counts. */
  urls: string[];
  /** The finding names neither pages nor a count: it is about the site as a whole. */
  siteLevel: boolean;
}

/** Pull each real https?:// URL out of an analyzer example string. Templated
 *  series keys (`…/page/{N}`) aren't real pages, so they're excluded — counting
 *  one would inflate a finding's affected-page tally. */
function extractUrlsFromExample(example: string): string[] {
  const matches = example.match(/https?:\/\/[^\s<>"'`]+/g);
  return matches ? matches.filter((u) => !/[{}]/.test(u)) : [];
}

class ScoreCalculator {
  static calculateSummary(
    analysisData: { bySeverity: Record<string, string[]>; details: Record<string, AnalysisDetail> },
    pageData: PageData,
    pages: Record<string, PageInfo>,
    /** The run's CrUX data; scores performance when no page has lab metrics. */
    cruxData?: unknown,
  ): AuditSummary {
    const criticalCount = analysisData.bySeverity.critical.length;
    const highCount = analysisData.bySeverity.high.length;
    const mediumCount = analysisData.bySeverity.medium.length;
    const lowCount = analysisData.bySeverity.low.length;

    const field = fieldMetricsFromCrux(cruxData);
    const categoryScores = this.calculateCategoryScores(analysisData, pages, field);
    const totalPages = pageData.totalWithoutError + pageData.totalWithError;
    const coverage = agenticCoverage(pages);
    const overallScore = this.calculateOverallScore(analysisData, pages, categoryScores);
    const source = performanceSource(Object.values(pages || {}) as PageInfo[], field);

    return {
      totalIssues: criticalCount + highCount + mediumCount + lowCount,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      categoryScores,
      // No category measured means no overall score: the field is left out, never written as 0.
      ...(overallScore === null ? {} : { overallScore }),
      passRate: totalPages > 0 ? Math.round((pageData.totalWithoutError / totalPages) * 100) : 0,
      quickWins: this.identifyQuickWins(analysisData.details),
      ...(coverage && { agenticCoverage: coverage }),
      ...(source && { performanceSource: source }),
    } as AuditSummary;
  }

  /** Weighted mean of category scores, using SCORING.CATEGORY_WEIGHTS; null when no category has a score. */
  static calculateOverallScore(
    _analysisData: { bySeverity: Record<string, string[]>; details: Record<string, AnalysisDetail> },
    _pages: Record<string, PageInfo>,
    categoryScores: CategoryScores,
  ): number | null {
    return blendOverallScore({ ...categoryScores });
  }

  static calculateCategoryScores(
    analysisData: { bySeverity: Record<string, string[]>; details: Record<string, AnalysisDetail> },
    pages: Record<string, PageInfo>,
    field: FieldMetrics | null = null,
  ): CategoryScores {
    const pageArray = Object.values(pages || {}) as PageInfo[];
    // No page loaded (every response an error, e.g. a firewall answering 403 everywhere): nothing
    // on the site was measured, so there is no score at all. Scoring the error pages gave 100 for
    // Accessibility and Security (the analyzers never ran) next to a "Site blocked the crawler" note.
    if (loadedPageCount(pages) === 0) return {};
    const totalPages = scoredPageCount(pages);
    const issues = enrichIssues(analysisData);

    // A category with nothing measured is absent (left out of the overall and of deltas), never 100.
    const measured = (value: number | null): number | undefined =>
      value === null || !Number.isFinite(value) ? undefined : roundScore(value);
    const scores: CategoryScores = {};
    const entries: Array<[keyof CategoryScores, number | undefined]> = [
      ['seo', measured(scoreFromUrlPass(issues, 'seo', totalPages))],
      ['technical', measured(scoreFromUrlPass(issues, 'technical', totalPages))],
      ['performance', measured(scorePerformance(pageArray, field))],
      ['accessibility', measured(scoreAccessibility(pageArray))],
      ['security', measured(scoreSecurity(pageArray))],
      ['agentic', scoreAgentic(pages, analysisData.details) ?? undefined],
    ];
    for (const [key, value] of entries) if (value !== undefined) scores[key] = value;
    return scores;
  }

  static identifyQuickWins(issueDetails: Record<string, AnalysisDetail>): QuickWinFull[] {
    const fixRecommendations = this.getFixRecommendations();
    const quickWins: QuickWinFull[] = [];

    for (const [title, data] of Object.entries(issueDetails)) {
      const recommendation = fixRecommendations[title] ?? ({} as Partial<FixRecommendation>);
      const affected = data.count || data.examples?.length || 0;
      if (affected <= 0 || !recommendation.effort) continue;

      const desc = classifyIssue(title, data.severity, data.kind);
      const impactScore = this.calculateImpactScore(desc.tier, affected);
      const effortMinutes = this.parseEffort(recommendation.effort);

      if (impactScore >= SCORING.QUICK_WIN_MIN_IMPACT && effortMinutes <= SCORING.QUICK_WIN_MAX_EFFORT_MINUTES) {
        quickWins.push({
          issue: title,
          severity: data.severity,
          affectedPages: affected,
          impact: impactScore >= 70 ? 'High' : 'Medium',
          effort: recommendation.effort,
          effortMinutes,
          fix: recommendation.fix,
          example: recommendation.example,
          resources: recommendation.resources ?? [],
          impactScore,
          // Sort worst-first before slicing so the retained examples lead with
          // the most severe pages, and don't depend on the concurrent
          // crawl-completion order they were collected in (the comparator's
          // lexicographic tiebreak keeps the sample deterministic).
          examples: [...(data.examples ?? [])].sort(compareExamplesWorstFirst).slice(0, 3),
          ...(data.kind && { kind: data.kind }),
        });
      }
    }

    // Final `issue` tiebreaker keeps ordering deterministic when impact and
    // effort tie — without it, equal items would fall back to the
    // crawl-completion insertion order, which varies run to run.
    quickWins.sort(
      (a, b) => b.impactScore - a.impactScore || a.effortMinutes - b.effortMinutes || a.issue.localeCompare(b.issue),
    );
    return quickWins.slice(0, SCORING.QUICK_WIN_MAX_RESULTS);
  }

  /**
   * Quick-win impact: tier baseline + bonus for breadth (more affected pages
   * → higher impact, with diminishing returns).
   */
  static calculateImpactScore(tierOrSeverity: string, affectedCount: number): number {
    const tier: IssueTier =
      tierOrSeverity === 'error' || tierOrSeverity === 'warning' || tierOrSeverity === 'notice'
        ? (tierOrSeverity as IssueTier)
        : classifyIssue('', tierOrSeverity).tier;
    const base = SCORING.TIER_IMPACT_BASE[tier] ?? SCORING.TIER_IMPACT_BASE.notice;
    const breadthBonus = Math.min(20, Math.log2(1 + affectedCount) * 4);
    return Math.round(Math.min(100, base + breadthBonus));
  }

  static parseEffort(effortStr: string): number {
    const match = effortStr.match(/(\d+)\s*(min|minute|hour|hr)/i);
    if (!match) return 60;
    const value = parseInt(match[1], 10);
    return match[2].toLowerCase().startsWith('h') ? value * 60 : value;
  }

  /**
   * Coarse effort level for reports. We deliberately do NOT surface time
   * estimates ("~30 minutes", "1-2 hours") — the heuristic isn't precise enough
   * to justify them and readers treat a number as a commitment. Show
   * low / medium / high instead. Thresholds: ≤30 min → low, ≤2 h → medium,
   * otherwise high. A pre-parsed `effortMinutes` is preferred when supplied.
   */
  static effortLevel(effort: string | undefined, effortMinutes?: number): 'low' | 'medium' | 'high' {
    const mins = typeof effortMinutes === 'number' ? effortMinutes : effort ? this.parseEffort(effort) : 60;
    if (mins <= 30) return 'low';
    if (mins <= 120) return 'medium';
    return 'high';
  }

  static getFixRecommendations(): Record<string, FixRecommendation> {
    // Original curated entries take precedence over extended ones when keys
    // collide. Both are normalized at lookup time in phase2-runner.
    return { ...EXTENDED_FIX_RECOMMENDATIONS, ...buildMessageAliases(), ...FIX_RECOMMENDATIONS };
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function roundScore(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)));
}

/**
 * Pages the page analyzers ran on: HTML pages that answered 200 (`status`, or a salvage record's
 * `statusCode`). The crawler analyzes only a 200; any other answer — another 2xx such as a 202
 * firewall challenge, a redirect stub, 403, 404, 500 — and a page without a status is recorded as
 * an error, so no score may be made from it.
 */
export function loadedPageCount(pages: Record<string, PageInfo> | undefined | null): number {
  return Object.values(pages ?? {}).filter((p) => p && !p.nonHtml && !p.redirectOnly && pageStatus(p) === 200)
    .length;
}

function enrichIssues(analysisData: {
  bySeverity: Record<string, string[]>;
  details: Record<string, AnalysisDetail>;
}): EnrichedIssue[] {
  const issues: EnrichedIssue[] = [];
  const seen = new Set<string>();

  for (const [title, detail] of Object.entries(analysisData.details ?? {})) {
    const { tier, category } = classifyIssue(title, detail.severity, detail.kind);
    const urls: string[] = [];
    for (const example of detail.examples ?? []) {
      urls.push(...extractUrlsFromExample(example));
    }
    issues.push({
      title,
      tier,
      category,
      affected: detail.count || detail.examples?.length || 1,
      urls,
      siteLevel: !detail.count && !detail.examples?.length,
    });
    seen.add(title);
  }

  // bySeverity entries not in details: no pages and no count, so they are about the whole site.
  for (const [severity, list] of Object.entries(analysisData.bySeverity ?? {})) {
    for (const labelled of list) {
      const title = stripIssueSeverity(labelled);
      if (seen.has(title)) continue;
      const { tier, category } = classifyIssue(title, severity);
      issues.push({ title, tier, category, affected: 1, urls: [], siteLevel: true });
      seen.add(title);
    }
  }

  return issues;
}

/**
 * Ahrefs URL-pass: count UNIQUE URLs touched by any error-tier finding in
 * the category, divide by totalPages × 100. Falls back to occurrence-count
 * semantics for findings whose examples don't carry URLs (defensive).
 */
/**
 * SEO and technical: every Error-tier issue lowers the score in proportion to how much of the site
 * it reaches, and issues compound: 100 × Π (1 − ERROR_ISSUE_WEIGHT × share). One issue on every
 * page gives 50, the same issue on 1 page in 25 gives 98. A finding with a count reaches that many
 * pages, whatever its examples look like (full URL, path or plain text); only a finding with no
 * examples and no count is site-wide (share 1). Warnings and notices are reported but not scored.
 *
 * Before: "pages with no error ÷ pages crawled", so one issue on every page gave 0 whatever else
 * the site got right.
 */
function scoreFromUrlPass(issues: EnrichedIssue[], category: IssueCategory, totalPages: number): number {
  let score = 1;
  for (const issue of issues) {
    const factor = issueFactor(issue, totalPages);
    if (issue.category === category && factor !== null) score *= factor;
  }
  return score * 100;
}

/** The factor an Error-tier issue multiplies its category's score by; null for any other tier. */
function issueFactor(issue: EnrichedIssue, totalPages: number): number | null {
  if (issue.tier !== 'error') return null;
  // Page URLs when the finding names them (examples may be capped, so the count can be higher).
  const reach = issue.siteLevel ? totalPages : Math.max(new Set(issue.urls).size, Math.min(issue.affected, totalPages));
  const share = Math.min(1, reach / totalPages);
  return 1 - SCORING.ERROR_ISSUE_WEIGHT * share;
}

/**
 * Pages the SEO and Technical shares are taken over: every page the crawl
 * loaded, error responses (404, 500…) included, since findings about those
 * errors name them. A redirect source and a non-HTML file (image, PDF) are
 * records of a URL, not pages, so they are left out. At least 1.
 */
export function scoredPageCount(pages: Record<string, PageInfo> | undefined | null): number {
  const real = Object.values(pages ?? {}).filter((p) => p && !p.redirectOnly && !p.nonHtml).length;
  return Math.max(real, 1);
}

/** One finding's place in the SEO or Technical formula. */
export interface ScoredFinding {
  /** Finding title (the `details` key, or the severity-stripped `bySeverity` entry). */
  title: string;
  category: 'seo' | 'technical';
  /** What the finding multiplies its category's score by (1 − weight × share). */
  factor: number;
}

/**
 * The findings the SEO and Technical scores are built from, each with its
 * factor: the category score is 100 × the product of its findings' factors.
 * Warnings, notices and findings of other categories are not listed: they are
 * not scored. Lets a report work out what fixing a finding is worth by
 * re-running the formula without it.
 */
export function scoredFindings(
  analysisData: { bySeverity?: Record<string, string[]>; details: Record<string, AnalysisDetail> },
  totalPages: number,
): ScoredFinding[] {
  const out: ScoredFinding[] = [];
  const pagesTotal = Math.max(1, totalPages);
  for (const issue of enrichIssues({ bySeverity: analysisData.bySeverity ?? {}, details: analysisData.details })) {
    if (issue.category !== 'seo' && issue.category !== 'technical') continue;
    const factor = issueFactor(issue, pagesTotal);
    if (factor !== null) out.push({ title: issue.title, category: issue.category, factor });
  }
  return out;
}

/**
 * Performance: log-normal CDF on per-page CWV metrics, weighted by
 * PERFORMANCE_METRIC_WEIGHTS; real-user (CrUX) p75 values when no page has lab
 * metrics; null (no score) when neither was measured.
 */
/** Real-user p75 values (CrUX), in the units the lab metrics use (ms; CLS unitless). */
export interface FieldMetrics {
  LCP?: number;
  CLS?: number;
  INP?: number;
  FCP?: number;
  TTFB?: number;
}

/** The p75 values from a CrUX response (`metrics.<NAME>.percentiles.p75`), or null when there are none. */
export function fieldMetricsFromCrux(crux: unknown): FieldMetrics | null {
  const metrics = (crux as { metrics?: Record<string, { percentiles?: { p75?: unknown } }> } | null)?.metrics;
  if (!metrics) return null;
  const out: FieldMetrics = {};
  for (const name of ['LCP', 'CLS', 'INP', 'FCP', 'TTFB'] as const) {
    const value = Number(metrics[name]?.percentiles?.p75);
    if (metrics[name]?.percentiles?.p75 !== undefined && Number.isFinite(value)) out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function hasLabMetrics(page: PageInfo): boolean {
  return [
    page.LCP ?? page.lcp,
    page.TBT ?? page.tbt,
    page.CLS ?? page.cls,
    page.FCP ?? page.fcp,
    page.TTFB ?? page.ttfb,
  ].some((v) => Number.isFinite(v as number));
}

/**
 * Where `scorePerformance` takes its score from, in the same order; undefined when neither was
 * measured (then there is no performance score).
 */
export function performanceSource(pages: PageInfo[], field: FieldMetrics | null): PerformanceSource | undefined {
  if (pages.some(hasLabMetrics)) return 'lab';
  return field ? 'field' : undefined;
}

/** Real-user p75 values on the lab curves; INP takes TBT's weight (both measure blocked interaction). */
export function scoreFieldMetrics(field: FieldMetrics): number | null {
  const cps = SCORING.PERFORMANCE_CONTROL_POINTS;
  const ws = SCORING.PERFORMANCE_METRIC_WEIGHTS;
  const parts: Array<[number | undefined, number, { p10: number; median: number }]> = [
    [field.LCP, ws.LCP, cps.LCP],
    [field.INP, ws.TBT, SCORING.FIELD_INP_CONTROL_POINT],
    [field.CLS, ws.CLS, cps.CLS],
    [field.FCP, ws.FCP, cps.FCP],
    [field.TTFB, ws.TTFB, cps.TTFB],
  ];
  let weighted = 0;
  let totalWeight = 0;
  for (const [value, weight, cp] of parts) {
    if (value === undefined) continue;
    weighted += weight * logNormalScore(value, cp.p10, cp.median);
    totalWeight += weight;
  }
  return totalWeight > 0 ? weighted / totalWeight : null;
}

function scorePerformance(pages: PageInfo[], field: FieldMetrics | null = null): number | null {
  const cps = SCORING.PERFORMANCE_CONTROL_POINTS;
  const ws = SCORING.PERFORMANCE_METRIC_WEIGHTS;
  const perPageScores: number[] = [];

  for (const page of pages) {
    const lcp = page.LCP ?? page.lcp;
    const tbt = page.TBT ?? page.tbt;
    const cls = page.CLS ?? page.cls;
    const fcp = page.FCP ?? page.fcp;
    const ttfb = page.TTFB ?? page.ttfb;

    let weighted = 0;
    let totalWeight = 0;
    if (Number.isFinite(lcp as number)) {
      weighted += ws.LCP * logNormalScore(lcp as number, cps.LCP.p10, cps.LCP.median);
      totalWeight += ws.LCP;
    }
    // TBT, not INP: INP needs interaction the crawler never performs, so it
    // records 0ms (a perfect score) on every page. TBT is the lab-measurable
    // main-thread-blocking proxy and is collected per page. See
    // SCORING.PERFORMANCE_METRIC_WEIGHTS.
    if (Number.isFinite(tbt as number)) {
      weighted += ws.TBT * logNormalScore(tbt as number, cps.TBT.p10, cps.TBT.median);
      totalWeight += ws.TBT;
    }
    if (Number.isFinite(cls as number)) {
      weighted += ws.CLS * logNormalScore(cls as number, cps.CLS.p10, cps.CLS.median);
      totalWeight += ws.CLS;
    }
    if (Number.isFinite(fcp as number)) {
      weighted += ws.FCP * logNormalScore(fcp as number, cps.FCP.p10, cps.FCP.median);
      totalWeight += ws.FCP;
    }
    if (Number.isFinite(ttfb as number)) {
      weighted += ws.TTFB * logNormalScore(ttfb as number, cps.TTFB.p10, cps.TTFB.median);
      totalWeight += ws.TTFB;
    }

    if (totalWeight > 0) perPageScores.push(weighted / totalWeight);
  }

  if (perPageScores.length > 0) return mean(perPageScores);

  // No lab data (a run without --perf, or a lead scan): real users' p75 values are a measurement,
  // so they come before the count of performance findings.
  if (field) {
    const fieldScore = scoreFieldMetrics(field);
    if (fieldScore !== null) return fieldScore;
  }

  // Nothing was measured: no score. Counting performance findings instead gave 0 for any site with
  // a few large images, and the overall blend then fell to its worst category.
  return null;
}

/**
 * Accessibility: mean of per-page a11yScore (analyzer-computed, axe-style
 * deductions). Falls back to violationCount and formData.accessibilityScore
 * when a11yScore isn't available.
 */
function scoreAccessibility(pages: PageInfo[]): number | null {
  const samples: number[] = [];
  for (const page of pages) {
    if (page.accessibility?.a11yScore != null) {
      samples.push(page.accessibility.a11yScore);
    } else if (page.accessibility?.violationCount != null) {
      samples.push(Math.max(0, 100 - page.accessibility.violationCount * 10));
    }
    if (page.formData?.accessibilityScore != null) {
      samples.push(page.formData.accessibilityScore);
    }
  }
  return mean(samples);
}

/** Security: mean of per-page securityScore (Observatory-style deductions). */
function scoreSecurity(pages: PageInfo[]): number | null {
  const samples = pages.map((p) => p.security?.securityScore).filter((s): s is number => typeof s === 'number');
  return mean(samples);
}

// ─── Fix recommendations (data only, no logic) ──────────────────────────────

/**
 * Maps the stabilized, count-free finding messages — emitted after the
 * site-wide analyzers switched from baked-in-count titles ("13 pages …") to
 * per-page emission — onto the existing catalog entries that were keyed to the
 * older "<N> pages …" phrasings. Reusing the same entry by reference keeps fix
 * recommendations resolving without duplicating their text. Keep in sync with
 * the analyzers' message constants and docs/report-rules.md.
 */
const FIX_MESSAGE_ALIASES: Record<string, string> = {
  'Soft 404 page': 'soft 404 pages detected',
  'Page has critical JavaScript errors': 'pages have critical JavaScript errors',
  'Page blocked via X-Robots-Tag: noindex (HTTP header)': 'page(s) blocked via X-Robots-Tag: noindex',
  'Important content rendered in Shadow DOM': 'pages have important content in Shadow DOM',
  'Paginated page has incorrect canonical': 'paginated pages have incorrect canonicals',
  'Orphan page (no internal links point to it)': 'orphan pages detected (no internal links pointing to them)',
  'Dead-end page (no outgoing internal links)': 'dead-end pages have no outgoing internal links',
  'Page unreachable from homepage via internal links': 'pages are unreachable from homepage via internal links',
  'Content language does not match declared language': 'page(s) have content language mismatches',
  'Broken external link': 'broken external link(s) verified',
  'Slow server response (TTFB)': 'pages have slow server response',
  'Site connects to many unique origins': 'Site connects to unique origins',
  'High average unused JavaScript site-wide': 'Site-wide: % of JavaScript is unused on average',
  'High average unused CSS site-wide': 'Site-wide: % of CSS is unused on average',
  'Some scripts consistently have high unused code': 'script(s) consistently have high unused code',
  'Long redirect chain': 'Pages with long redirect chains',
  'A notable share of pages have insufficient content': 'pages have insufficient content',
  'Form inputs across the site are missing labels': 'form inputs across site missing labels',
  'Page has form accessibility issues': 'pages have form accessibility issues',
  'Active mixed content on page': 'Active mixed content across site',
  'Videos across the site lack captions': 'videos across site lack captions',
  'Broken outbound link': 'broken outbound link(s) found across the site',
  'Page has very low internal link equity': 'pages have very low internal link equity',
  'Pages have very similar content': 'pages have very similar content',
  'A notable share of pages have near-duplicate content': 'pages have near-duplicate content',
  'Page has too many links': 'page(s) have more than links',
};

/** Resolve {@link FIX_MESSAGE_ALIASES} against the extended catalog by reference. */
function buildMessageAliases(): Record<string, FixRecommendation> {
  const out: Record<string, FixRecommendation> = {};
  for (const [newKey, srcKey] of Object.entries(FIX_MESSAGE_ALIASES)) {
    const rec = EXTENDED_FIX_RECOMMENDATIONS[srcKey];
    if (rec) out[newKey] = rec;
  }
  return out;
}

const FIX_RECOMMENDATIONS: Record<string, FixRecommendation> = {
  'Some pages are missing alt attribute on images': {
    effort: '5 minutes',
    fix: 'Add descriptive alt text to all images. Alt text should describe the image content for screen readers and SEO.',
    example: '<img src="product.jpg" alt="Blue ceramic coffee mug with white handle">',
    resources: [{ text: 'Image Alt Text Guide', url: 'https://moz.com/learn/seo/alt-text' }],
  },
  'Some pages have missing or empty title': {
    effort: '10 minutes',
    fix: 'Add unique, descriptive title tags (50-60 characters) to each page. Include primary keywords near the beginning.',
    example: '<title>Organic Coffee Beans | Free Shipping | Coffee Shop Name</title>',
    resources: [{ text: 'Title Tag Guide', url: 'https://moz.com/learn/seo/title-tag' }],
  },
  'Some pages have missing or empty meta description': {
    effort: '15 minutes',
    fix: 'Add compelling meta descriptions (150-160 characters) that summarize page content and encourage clicks.',
    example:
      '<meta name="description" content="Shop premium organic coffee beans with free shipping. Arabica & robusta blends roasted fresh daily. Order now!">',
    resources: [{ text: 'Meta Description Guide', url: 'https://moz.com/learn/seo/meta-description' }],
  },
  'Some pages are missing canonical URL': {
    effort: '10 minutes',
    fix: 'Add canonical link tags to prevent duplicate content issues. Point to the preferred version of the page.',
    example: '<link rel="canonical" href="https://example.com/page">',
    resources: [{ text: 'Canonical URL Guide', url: 'https://moz.com/learn/seo/canonicalization' }],
  },
  'Canonicals are not set for some pages': {
    effort: '10 minutes',
    fix: 'Add a self-referencing canonical link tag to every indexable page. On paginated and parameterised URLs (e.g. ?postType=…), point the canonical at the preferred version so search engines consolidate ranking signals instead of treating each variant as duplicate content.',
    example: '<link rel="canonical" href="https://example.com/page">',
    resources: [{ text: 'Canonical URL Guide', url: 'https://moz.com/learn/seo/canonicalization' }],
  },
  'Some pages have more than one h1 tag': {
    effort: '10 minutes',
    fix: 'Use only one H1 tag per page. The H1 should be the main heading and contain primary keywords.',
    example: '<h1>Main Page Heading</h1>\n<!-- Use h2, h3, etc. for subheadings -->',
    resources: [],
  },
  'Some pages have TTFB more than 800ms': {
    effort: '30 minutes',
    fix: 'Improve server response time by: 1) Enable server caching, 2) Use a CDN, 3) Optimize database queries, 4) Upgrade hosting if needed.',
    example: 'Add cache headers:\nCache-Control: public, max-age=3600',
    resources: [{ text: 'TTFB Optimization', url: 'https://web.dev/articles/ttfb' }],
  },
  'Some pages have LCP more than 2500ms': {
    effort: '20 minutes',
    fix: 'Optimize largest contentful paint by: 1) Optimize images (use WebP, lazy loading), 2) Remove render-blocking resources, 3) Use CDN.',
    example: '<img src="hero.webp" loading="lazy" width="800" height="600">',
    resources: [{ text: 'Optimize LCP', url: 'https://web.dev/articles/optimize-lcp' }],
  },
  'Some pages have duplicate title': {
    effort: '20 minutes',
    fix: 'Make each page title unique. Include page-specific keywords and differentiators.',
    example: 'Products: "Blue Coffee Mug - Coffee Shop"\nBlog: "How to Brew Perfect Coffee - Coffee Shop"',
    resources: [],
  },
  'Some pages have duplicate description': {
    effort: '25 minutes',
    fix: 'Write unique meta descriptions for each page. Highlight what makes each page different.',
    example: 'Product: "Buy our blue ceramic coffee mug..."\nCategory: "Browse all coffee mugs in various colors..."',
    resources: [],
  },
  'Some pages are not listed in sitemap': {
    effort: '15 minutes',
    fix: 'Add discovered pages to your sitemap.xml file. Ensure all important pages are included for better crawling.',
    example: '<url>\n  <loc>https://example.com/new-page</loc>\n  <lastmod>2025-12-09</lastmod>\n</url>',
    resources: [
      {
        text: 'Sitemap Guide',
        url: 'https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap',
      },
    ],
  },
  'Detected content language does not match declared language': {
    effort: '10 minutes',
    fix: 'Ensure the html lang attribute matches the actual content language. Use ISO 639-1 codes (e.g., "en", "fr", "de").',
    example: '<html lang="en">',
    resources: [],
  },
  'Content-Language header mismatches html lang attribute': {
    effort: '10 minutes',
    fix: 'Align the Content-Language HTTP header with the html lang attribute. Configure your server to send the correct header.',
    example: 'Content-Language: en',
    resources: [],
  },
  'High percentage of unused JavaScript': {
    effort: '30 minutes',
    fix: 'Reduce unused JavaScript through code splitting, lazy loading, and tree shaking. Remove unused libraries.',
    example: 'import(/* webpackChunkName: "chart" */ "./chart.js")',
    resources: [{ text: 'Remove Unused Code', url: 'https://web.dev/articles/remove-unused-code' }],
  },
  'High percentage of unused CSS': {
    effort: '20 minutes',
    fix: 'Purge unused CSS rules using tools like PurgeCSS. Extract critical CSS and defer non-critical styles.',
    example: 'npx purgecss --css style.css --content index.html --output purged.css',
    resources: [{ text: 'Remove Unused CSS', url: 'https://web.dev/articles/unused-css-rules' }],
  },
  'Large amount of unused code': {
    effort: '1-2 hours',
    fix: 'Audit your JS/CSS bundles with source maps or coverage tools. Split large bundles with dynamic imports, remove unused dependencies, and defer non-critical scripts.',
    example:
      '// Dynamic import for non-critical code\nconst module = await import("./heavy-feature.js");\n\n// Defer non-critical CSS\n<link rel="preload" href="non-critical.css" as="style" onload="this.rel=\'stylesheet\'">',
    resources: [
      { text: 'Remove Unused Code', url: 'https://web.dev/articles/remove-unused-code' },
      { text: 'Code Splitting', url: 'https://web.dev/articles/reduce-javascript-payloads-with-code-splitting' },
    ],
  },
  'Page has broken outbound link(s)': {
    effort: '15 minutes',
    fix: 'Fix or remove broken external links. Broken outbound links hurt user trust and may negatively impact SEO.',
    example: 'Replace dead links with archived versions or remove them entirely.',
    resources: [],
  },
  'Some pages have redirect chains or loops': {
    effort: '20 minutes',
    fix: 'Fix redirect chains by pointing directly to the final destination. Eliminate redirect loops by correcting server configuration.',
    example: 'Instead of A→B→C, redirect A→C directly.\nCheck .htaccess, nginx config, or CDN redirect rules.',
    resources: [
      { text: 'Redirect Chains', url: 'https://developers.google.com/search/docs/crawling-indexing/301-redirects' },
    ],
  },
  'Some pages have very thin content': {
    effort: '30 minutes',
    fix: 'Add meaningful, unique content to thin pages. Aim for at least 300 words of substantive content per page.',
    example: 'Expand product descriptions, add FAQs, or consolidate thin pages into comprehensive ones.',
    resources: [
      { text: 'Thin Content Guide', url: 'https://developers.google.com/search/docs/essentials/spam-policies' },
    ],
  },
  'Critical JavaScript errors detected': {
    effort: '30 minutes',
    fix: 'Fix JavaScript errors that prevent page rendering or functionality. Check browser console for specific error messages.',
    example: 'Use try/catch for error-prone code. Test with JavaScript disabled for graceful degradation.',
    resources: [],
  },
  'Some pages have excessive third-party payload': {
    effort: '30 minutes',
    fix: 'Audit and reduce third-party scripts. Defer non-critical scripts, use facade patterns for heavy embeds (YouTube, maps).',
    example:
      '<script src="analytics.js" defer></script>\n<!-- Use lite-youtube-embed instead of full YouTube embed -->',
    resources: [{ text: 'Third-Party Performance', url: 'https://web.dev/articles/optimizing-third-party-javascript' }],
  },
  'Some pages have render-blocking third-party scripts': {
    effort: '15 minutes',
    fix: 'Add async or defer attributes to non-critical third-party scripts to prevent render blocking.',
    example: '<script src="https://cdn.example.com/widget.js" async></script>',
    resources: [{ text: 'Render-Blocking Resources', url: 'https://web.dev/articles/render-blocking-resources' }],
  },
  'Form inputs missing labels': {
    effort: '15 minutes',
    fix: 'Add <label> elements associated with each form input using for/id attributes or by wrapping the input.',
    example: '<label for="email">Email address</label>\n<input type="email" id="email" name="email">',
    resources: [{ text: 'Form Labels', url: 'https://www.w3.org/WAI/tutorials/forms/labels/' }],
  },
  "Some loc and canonical don't match": {
    effort: '15 minutes',
    fix: 'Ensure the canonical URL on each page matches its sitemap <loc> URL. Pick one canonical form and use it consistently.',
    example: 'If sitemap has https://example.com/page/, canonical should also be https://example.com/page/',
    resources: [
      {
        text: 'Canonical Best Practices',
        url: 'https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls',
      },
    ],
  },
  // 'HTML document exceeds 3MB' was the severe-band twin of 'Large HTML document';
  // the two collapsed into one canonical 'Large HTML document' finding
  // (report-rules.md §5). Its fix recommendation lives in EXTENDED_FIX_RECOMMENDATIONS.
  'Pages have image files larger than recommended': {
    effort: '20 minutes',
    fix: 'Resize images to their display dimensions. Use modern formats (WebP/AVIF). Compress images to reduce file size.',
    example:
      '<picture>\n  <source srcset="image.avif" type="image/avif">\n  <source srcset="image.webp" type="image/webp">\n  <img src="image.jpg" width="800" height="600" loading="lazy">\n</picture>',
    resources: [{ text: 'Image Optimization', url: 'https://web.dev/articles/fast#optimize_your_images' }],
  },
  'LCP image not preloaded': {
    effort: '10 minutes',
    fix: 'Add a preload link for the LCP image in the <head> to ensure it loads as early as possible.',
    example: '<link rel="preload" as="image" href="/hero.webp" fetchpriority="high">',
    resources: [
      {
        text: 'Preload LCP Image',
        url: 'https://web.dev/articles/optimize-lcp#optimize_when_the_resource_is_discovered',
      },
    ],
  },
  'Some pages have identical titles': {
    effort: '20 minutes',
    fix: 'Ensure every page has a unique title tag. Use page-specific keywords and descriptors.',
    example: 'Home: "Company Name - Tagline"\nAbout: "About Us | Company Name"',
    resources: [],
  },
  'Some pages have identical descriptions': {
    effort: '25 minutes',
    fix: 'Write unique meta descriptions for each page. Summarize the specific content of each page.',
    example: 'Tailor each description to the page content with unique selling points.',
    resources: [],
  },
  'Suspicious external link without nofollow': {
    effort: '10 minutes',
    fix: 'Add rel="nofollow" or rel="sponsored" to external links pointing to untrusted or paid content.',
    example: '<a href="https://external.com" rel="nofollow">External Link</a>',
    resources: [],
  },
  'Session ID detected in URL': {
    effort: '15 minutes',
    fix: 'Move session IDs from URLs to cookies. URL-based session IDs create duplicate content and security issues.',
    example: 'Use server-side session management with cookies instead of URL parameters.',
    resources: [],
  },
  'Some pages have skipped heading levels': {
    effort: '10 minutes',
    fix: 'Use headings in sequential order (H1→H2→H3). Do not skip levels (e.g., H1→H3).',
    example: '<h1>Page Title</h1>\n<h2>Section</h2>\n<h3>Subsection</h3>',
    resources: [],
  },
  'Incorrect origin in sitemap': {
    effort: '10 minutes',
    fix: "Ensure all URLs in the sitemap use the correct domain/origin. All <loc> entries should match the site's canonical domain.",
    example: 'If site is https://www.example.com, sitemap URLs should start with https://www.example.com/',
    resources: [],
  },
  'External scripts missing Subresource Integrity (SRI)': {
    effort: '15 minutes',
    fix: 'Add integrity attributes to external script and stylesheet tags to protect against compromised CDNs.',
    example: '<script src="https://cdn.example.com/lib.js" integrity="sha384-..." crossorigin="anonymous"></script>',
    resources: [
      { text: 'SRI Guide', url: 'https://developer.mozilla.org/en-US/docs/Web/Security/Subresource_Integrity' },
    ],
  },
  'Missing Permissions-Policy header': {
    effort: '10 minutes',
    fix: 'Add a Permissions-Policy header to restrict browser features like camera, microphone, and geolocation.',
    example: 'Permissions-Policy: camera=(), microphone=(), geolocation=(self)',
    resources: [
      {
        text: 'Permissions Policy',
        url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Permissions-Policy',
      },
    ],
  },
  'Weak Content-Security-Policy directives': {
    effort: '30 minutes',
    fix: "Review and tighten CSP directives. Remove 'unsafe-inline' and 'unsafe-eval' where possible. Use nonces or hashes instead.",
    example:
      "Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-abc123'; style-src 'self' 'unsafe-inline'",
    resources: [{ text: 'CSP Guide', url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP' }],
  },
  'Color contrast fails WCAG AA': {
    effort: '20 minutes',
    fix: 'Increase contrast between text and background colors. Use a contrast checker tool to verify ratios meet WCAG AA (4.5:1 for normal text, 3:1 for large text).',
    example: 'Change light gray text (#999) on white to darker gray (#595959) for 7:1 ratio.',
    resources: [{ text: 'Contrast Checker', url: 'https://webaim.org/resources/contrastchecker/' }],
  },
  'Excessive DOM size': {
    effort: '30 minutes',
    fix: 'Reduce DOM complexity by simplifying markup, using virtualization for long lists, and removing unnecessary wrapper elements.',
    example:
      'Use virtual scrolling for lists >100 items. Flatten nested divs. Remove hidden elements from DOM instead of display:none.',
    resources: [{ text: 'DOM Size', url: 'https://developer.chrome.com/docs/lighthouse/performance/dom-size' }],
  },
  'No prefers-reduced-motion CSS support': {
    effort: '15 minutes',
    fix: 'Add @media (prefers-reduced-motion: reduce) CSS rules to disable or simplify animations for users who prefer reduced motion.',
    example:
      '@media (prefers-reduced-motion: reduce) {\n  *, *::before, *::after {\n    animation-duration: 0.01ms !important;\n    transition-duration: 0.01ms !important;\n  }\n}',
    resources: [{ text: 'prefers-reduced-motion', url: 'https://web.dev/articles/prefers-reduced-motion' }],
  },
  'Intrusive interstitial/popup detected': {
    effort: '20 minutes',
    fix: 'Ensure popups and overlays do not cover more than 30% of the viewport on mobile. Use less intrusive alternatives like banners or inline CTAs.',
    resources: [
      {
        text: 'Interstitial Guidelines',
        url: 'https://developers.google.com/search/docs/appearance/avoid-intrusive-interstitials',
      },
    ],
  },
  'Deprecated HTML elements found': {
    effort: '15 minutes',
    fix: 'Replace deprecated HTML elements with modern equivalents. Use CSS for presentational styling instead of HTML elements.',
    example: 'Replace <center> with CSS text-align:center. Replace <font> with CSS font properties.',
    resources: [],
  },
};

/**
 * A summary saved before `performanceSource` existed scored a run without lab data from its
 * performance findings, even when real-user data was there (a lead scan showed 0/100 next to
 * good real-user vitals). Rescore such a summary from the real-user data; anything else is
 * returned unchanged.
 */
export function withFieldPerformance<T extends Partial<AuditSummary> | undefined>(
  summary: T,
  pages: Record<string, PageInfo> | undefined,
  cruxData: unknown,
): T {
  if (!summary || summary.performanceSource || !summary.categoryScores) return summary;
  const field = fieldMetricsFromCrux(cruxData);
  const source = performanceSource(Object.values(pages ?? {}) as PageInfo[], field);
  if (source !== 'field' || !field) return source ? { ...summary, performanceSource: source } : summary;
  const score = scoreFieldMetrics(field);
  if (score === null) return summary;
  const categoryScores = { ...summary.categoryScores, performance: roundScore(score) };
  return {
    ...summary,
    categoryScores,
    overallScore: blendOverallScore({ ...categoryScores }) ?? summary.overallScore,
    performanceSource: source,
  };
}

export { ScoreCalculator };
