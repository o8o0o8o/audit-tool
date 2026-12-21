/**
 * The print report's data (`audit-report.print.html` → `audit-report.print.pdf`): the four sections a
 * client PDF holds — summary, performance, charts, insights — built from the run's loaded data.
 * Pure: no files, no clock (the caller passes the date). Rendering is `print-html.ts`.
 */
import { SCORING, THRESHOLDS } from '../../constants';
import { estimateScoreAfterFixes, getLetterGrade, statPercentile } from '../../utils';
import { isLoadedHtmlPage, loadedPageMetric } from '../../utils/page-counts';
import { pageStatus } from '../../utils/page-status';
import type { AnalysisDetail, PageInfo } from '../../types';

export type PrintSectionId = 'summary' | 'performance' | 'charts' | 'insights';
export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type Rating = 'good' | 'ni' | 'poor';

export interface PrintInput {
  domain: string;
  /** e.g. "Full audit", "Quick scan (25 pages, passive)" (generateHTML's audit-type label). */
  auditType: string;
  /** Already formatted, e.g. "8 Dec 2026". */
  dateLabel: string;
  noScore: boolean;
  /** Sections to print, in the report's order; the print keeps its own fixed order. */
  sections: PrintSectionId[];
  /** analysis.summary of the run (scores, quickWins). */
  summary: Record<string, unknown>;
  details: Record<string, AnalysisDetail>;
  /** Issue counts as the report's Issues table shows them. */
  counts: Record<Severity, number>;
  pages: PageInfo[];
  cruxData: unknown;
  /** Sitemap size when it is larger than what was crawled (a sample). */
  sitemapListed?: number;
}

export interface CategoryScore { key: string; label: string; score: number }
export interface Priority { issue: string; severity: Severity; pages: number; effort?: string }
export interface FieldMetric { key: string; label: string; p75: number; unit: 'ms' | ''; rating: Rating; dist: { good: number; ni: number; poor: number } }
export interface LabMetric { key: string; label: string; median: number; p75: number; unit: 'ms' | ''; target: number; poorAt: number; counts: { good: number; ni: number; poor: number } }

export interface PrintModel {
  domain: string;
  auditType: string;
  dateLabel: string;
  sections: PrintSectionId[];
  summary: {
    scopeLine: string;
    score: number | null;
    grade: string | null;
    categories: CategoryScore[];
    projected: number | null;
    counts: Record<Severity, number>;
    priorities: Priority[];
  };
  performance: {
    field: { period: string; metrics: FieldMetric[] } | null;
    lab: { pages: number; metrics: LabMetric[]; pageWeight: { median: number; p75: number; target: number } | null } | null;
    bottlenecks: { total: number; rows: Array<{ label: string; count: number }> } | null;
    slowest: Array<{ path: string; lcp: number }>;
  } | null;
  charts: {
    status: { ok: number; redirect: number; clientError: number; serverError: number };
    lcpRatings: { good: number; ni: number; poor: number } | null;
    words: Array<{ label: string; count: number; thin: boolean }> | null;
  };
  insights: {
    coverage: { jsUnusedPct: number; jsUnused: number; jsTotal: number; cssUnusedPct: number; cssUnused: number; cssTotal: number; pages: number } | null;
    wordSections: { boilerplatePct: number; rows: Array<{ label: string; avg: number; pct: number }> } | null;
    conversion: { forms: number; buttons: number; phone: number; email: number; aboveFold: number; pages: number } | null;
    outbound: { checked: number; redirected: number; broken: number } | null;
  } | null;
}

const CATEGORY_LABELS: Array<[string, string]> = [
  ['seo', 'SEO'],
  ['performance', 'Performance'],
  ['accessibility', 'Accessibility'],
  ['security', 'Security'],
  ['technical', 'Technical'],
  ['agentic', 'Agentic browsing'],
];

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low'];

const BOTTLENECK_LABELS: Record<string, string> = {
  redirect: 'Redirect',
  resourceLoad: 'Main image download',
  renderDelay: 'Render delay',
  resourceDelay: 'Main image found late',
  ttfb: 'Server response',
};

/** Lab rating thresholds [good, poor] (Core Web Vitals). */
const LAB: Array<{ key: 'LCP' | 'FCP' | 'TTFB' | 'CLS'; label: string; good: number; poor: number; unit: 'ms' | '' }> = [
  { key: 'LCP', label: 'Largest Contentful Paint', good: THRESHOLDS.LCP, poor: 4000, unit: 'ms' },
  { key: 'FCP', label: 'First Contentful Paint', good: THRESHOLDS.FCP, poor: 3000, unit: 'ms' },
  { key: 'TTFB', label: 'Time to First Byte', good: THRESHOLDS.TTFB, poor: 1800, unit: 'ms' },
  { key: 'CLS', label: 'Cumulative Layout Shift', good: THRESHOLDS.CLS, poor: 0.25, unit: '' },
];

const FIELD: Array<{ key: string; label: string; good: number; poor: number; unit: 'ms' | '' }> = [
  { key: 'LCP', label: 'Largest Contentful Paint', good: 2500, poor: 4000, unit: 'ms' },
  { key: 'INP', label: 'Interaction to Next Paint', good: 200, poor: 500, unit: 'ms' },
  { key: 'CLS', label: 'Cumulative Layout Shift', good: 0.1, poor: 0.25, unit: '' },
  { key: 'FCP', label: 'First Contentful Paint', good: 1800, poor: 3000, unit: 'ms' },
];

const rate = (v: number, good: number, poor: number): Rating => (v <= good ? 'good' : v <= poor ? 'ni' : 'poor');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function urlPath(url: string): string {
  try {
    const u = new URL(url);
    return (u.pathname + u.search) || '/';
  } catch {
    return url;
  }
}

function buildSummary(input: PrintInput, loaded: PageInfo[]): PrintModel['summary'] {
  const s = input.summary;
  const overall = num(s.overallScore);
  const cats = (s.categoryScores ?? {}) as Record<string, unknown>;
  const categories = input.noScore
    ? []
    : CATEGORY_LABELS.flatMap(([key, label]) => {
        const score = num(cats[key]);
        return score === null ? [] : [{ key, label, score: Math.round(score) }];
      });
  const projected =
    !input.noScore && overall !== null && input.counts.critical + input.counts.high > 0
      ? estimateScoreAfterFixes(overall, cats as Record<string, number>, SCORING.CATEGORY_WEIGHTS)
      : null;

  // Effort estimates come from the quick wins; the list itself is every critical and high issue,
  // most severe first, then by pages affected.
  const effort = new Map<string, string>();
  for (const w of (s.quickWins ?? []) as Array<{ issue?: string; effort?: string }>) {
    if (w.issue && w.effort) effort.set(w.issue, w.effort.replace(/minutes?/, 'min').replace(/hours?/, 'h'));
  }
  const priorities = Object.entries(input.details)
    .map(([issue, d]) => ({ issue, severity: String(d.severity ?? '').toLowerCase() as Severity, pages: Number(d.count ?? 0) }))
    .filter((p) => p.severity === 'critical' || p.severity === 'high')
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || b.pages - a.pages)
    .slice(0, 6)
    .map((p) => ({ ...p, effort: effort.get(p.issue) }));

  const crawled = input.pages.length;
  const status = statusCounts(input.pages);
  const parts = [
    `${crawled} page${crawled === 1 ? '' : 's'} checked` +
      (input.sitemapListed && input.sitemapListed > crawled ? ` (a sample of the ${input.sitemapListed} in the sitemap)` : ''),
    `${loaded.length} loaded`,
    status.clientError + status.serverError > 0 ? `${status.clientError + status.serverError} returned an error` : '',
    status.redirect > 0 ? `${status.redirect} redirected` : '',
  ].filter(Boolean);

  return {
    scopeLine: `${input.auditType}. ${parts.join(', ')}.`,
    score: input.noScore ? null : overall,
    grade: input.noScore || overall === null ? null : getLetterGrade(overall),
    categories,
    projected,
    counts: input.counts,
    priorities,
  };
}

function statusCounts(pages: PageInfo[]): PrintModel['charts']['status'] {
  const out = { ok: 0, redirect: 0, clientError: 0, serverError: 0 };
  for (const p of pages) {
    const code = Number(pageStatus(p));
    if (!code) continue;
    if (code < 300) out.ok++;
    else if (code < 400) out.redirect++;
    else if (code < 500) out.clientError++;
    else out.serverError++;
  }
  return out;
}

function buildPerformance(input: PrintInput, loaded: PageInfo[]): PrintModel['performance'] {
  const crux = input.cruxData as {
    metrics?: Record<string, { percentiles?: { p75?: unknown }; distribution?: { good?: number; needsImprovement?: number; poor?: number } }>;
    collectionPeriod?: { firstDate?: { year: number; month: number; day: number }; lastDate?: { year: number; month: number; day: number } };
  } | null;
  const fieldMetrics: FieldMetric[] = [];
  for (const m of FIELD) {
    const d = crux?.metrics?.[m.key];
    const p75 = num(Number(d?.percentiles?.p75));
    if (d?.percentiles?.p75 === undefined || p75 === null) continue;
    fieldMetrics.push({
      key: m.key,
      label: m.label,
      p75,
      unit: m.unit,
      rating: rate(p75, m.good, m.poor),
      dist: { good: d.distribution?.good ?? 0, ni: d.distribution?.needsImprovement ?? 0, poor: d.distribution?.poor ?? 0 },
    });
  }
  const period = crux?.collectionPeriod;
  const fmtDate = (d?: { year: number; month: number; day: number }) =>
    d ? new Date(Date.UTC(d.year, d.month - 1, d.day)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
  const field = fieldMetrics.length
    ? { period: period ? `${fmtDate(period.firstDate)} – ${fmtDate(period.lastDate)}` : 'last 28 days', metrics: fieldMetrics }
    : null;

  const withVitals = loaded.filter((p) => [p.TTFB, p.LCP, p.CLS, p.FCP].some((v) => num(v) !== null));
  const labMetrics: LabMetric[] = [];
  for (const m of LAB) {
    const values = loadedPageMetric(withVitals, (p) => p[m.key], m.key === 'CLS');
    if (!values.length) continue;
    const counts = { good: 0, ni: 0, poor: 0 };
    for (const v of values) counts[rate(v, m.good, m.poor)]++;
    labMetrics.push({ key: m.key, label: m.label, median: statPercentile(values, 0.5), p75: statPercentile(values, 0.75), unit: m.unit, target: m.good, poorAt: m.poor, counts });
  }
  const sizes = loadedPageMetric(withVitals, (p) => p.totalResponseSize);
  const lab = labMetrics.length
    ? {
        pages: withVitals.length,
        metrics: labMetrics,
        pageWeight: sizes.length ? { median: statPercentile(sizes, 0.5), p75: statPercentile(sizes, 0.75), target: THRESHOLDS.PAGE_SIZE } : null,
      }
    : null;

  const bn: Record<string, number> = {};
  for (const p of loaded) {
    const b = (p.vitals?.lcpAnalysis as { bottleneck?: string } | undefined)?.bottleneck;
    if (b) bn[b] = (bn[b] ?? 0) + 1;
  }
  const bnTotal = Object.values(bn).reduce((a, b) => a + b, 0);
  const bottlenecks = bnTotal
    ? { total: bnTotal, rows: Object.entries(bn).sort((a, b) => b[1] - a[1]).map(([k, count]) => ({ label: BOTTLENECK_LABELS[k] ?? k, count })) }
    : null;

  const slowest = withVitals
    .filter((p) => num(p.LCP) !== null && (p.LCP as number) > THRESHOLDS.LCP)
    .sort((a, b) => (b.LCP as number) - (a.LCP as number))
    .slice(0, 5)
    .map((p) => ({ path: urlPath(p.url), lcp: p.LCP as number }));

  if (!field && !lab) return null;
  return { field, lab, bottlenecks, slowest };
}

function buildCharts(input: PrintInput, loaded: PageInfo[], perf: PrintModel['performance']): PrintModel['charts'] {
  const lcp = perf?.lab?.metrics.find((m) => m.key === 'LCP');
  const buckets = [
    { label: 'Under 100', max: 100, thin: true },
    { label: '100–300', max: 300, thin: true },
    { label: '300–600', max: 600, thin: false },
    { label: '600–1,000', max: 1000, thin: false },
    { label: '1,000+', max: Infinity, thin: false },
  ].map((b) => ({ ...b, count: 0 }));
  let withWords = 0;
  for (const p of loaded) {
    const w = num(p.contentQuality?.wordCount);
    if (w === null) continue;
    withWords++;
    buckets.find((b) => w < b.max)!.count++;
  }
  return {
    status: statusCounts(input.pages),
    lcpRatings: lcp ? lcp.counts : null,
    words: withWords >= 3 ? buckets.map(({ label, count, thin }) => ({ label, count, thin })) : null,
  };
}

function buildInsights(loaded: PageInfo[]): PrintModel['insights'] {
  let jsT = 0, jsU = 0, cssT = 0, cssU = 0, covPages = 0;
  for (const p of loaded) {
    if (!((p.codeCoverage?.totalBytes ?? 0) > 0)) continue;
    covPages++;
    jsT += p.codeCoverage?.js?.total ?? 0;
    jsU += p.codeCoverage?.js?.unused ?? 0;
    cssT += p.codeCoverage?.css?.total ?? 0;
    cssU += p.codeCoverage?.css?.unused ?? 0;
  }
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
  const coverage = covPages && jsT + cssT > 0
    ? { jsUnusedPct: pct(jsU, jsT), jsUnused: jsU, jsTotal: jsT, cssUnusedPct: pct(cssU, cssT), cssUnused: cssU, cssTotal: cssT, pages: covPages }
    : null;

  const totals: Record<string, number> = { main: 0, nav: 0, header: 0, footer: 0, sidebar: 0 };
  let secPages = 0;
  for (const p of loaded) {
    const s = p.contentQuality?.wordCountBySection;
    if (!s || Array.isArray(s)) continue;
    secPages++;
    for (const k of Object.keys(totals)) totals[k] += (s as Record<string, number>)[k] ?? 0;
  }
  const secTotal = Object.values(totals).reduce((a, b) => a + b, 0);
  const secLabels: Record<string, string> = { main: 'Main content', nav: 'Navigation', header: 'Header', footer: 'Footer', sidebar: 'Sidebar' };
  const wordSections = secPages >= 3 && secTotal > 0
    ? {
        boilerplatePct: pct(totals.nav + totals.header + totals.footer, secTotal),
        rows: Object.entries(totals)
          .filter(([, v]) => v > 0)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => ({ label: secLabels[k], avg: Math.round(v / secPages), pct: pct(v, secTotal) })),
      }
    : null;

  const conv = { forms: 0, buttons: 0, phone: 0, email: 0, aboveFold: 0, pages: 0 };
  for (const p of loaded) {
    const s = p.ctaData?.summary;
    if (!s) continue;
    conv.pages++;
    conv.forms += s.forms ?? 0;
    conv.buttons += s.ctaButtons ?? 0;
    conv.phone += s.phoneLinks ?? 0;
    conv.email += s.emailLinks ?? 0;
    if ((s.aboveFoldCount ?? 0) > 0) conv.aboveFold++;
  }
  const conversion = conv.pages ? conv : null;

  const out = { checked: 0, redirected: 0, broken: 0 };
  const brokenUrls = new Set<string>();
  for (const p of loaded) {
    const h = p.outboundLinkHealth;
    if (!h) continue;
    out.checked += h.totalChecked ?? 0;
    out.redirected += h.redirected?.length ?? 0;
    for (const b of h.broken ?? []) brokenUrls.add(b.url);
  }
  out.broken = brokenUrls.size;
  const outbound = out.checked > 0 ? out : null;

  if (!coverage && !wordSections && !conversion && !outbound) return null;
  return { coverage, wordSections, conversion, outbound };
}

export function buildPrintModel(input: PrintInput): PrintModel {
  const loaded = input.pages.filter((p) => isLoadedHtmlPage(p));
  const performance = buildPerformance(input, loaded);
  const insights = buildInsights(loaded);
  const charts = buildCharts(input, loaded, performance);
  const available: Record<PrintSectionId, boolean> = {
    summary: true,
    performance: performance !== null,
    charts: input.pages.length > 0,
    insights: insights !== null,
  };
  const order: PrintSectionId[] = ['summary', 'performance', 'charts', 'insights'];
  return {
    domain: input.domain,
    auditType: input.auditType,
    dateLabel: input.dateLabel,
    sections: order.filter((id) => input.sections.includes(id) && available[id]),
    summary: buildSummary(input, loaded),
    performance,
    charts,
    insights,
  };
}
