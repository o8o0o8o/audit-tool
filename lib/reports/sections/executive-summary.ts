/**
 * Executive Summary Section
 * Displays overall score, issue counts, and category health
 * Supports dual-origin comparison mode
 */

import { crawlerBlockedMessage, detectCrawlerBlocked, type CrawlerBlockedInput } from '../../utils/blocked-fetch';
import { isSitemapEntry, sitemapSize, sitemapUnreadNotice } from '../../utils/sitemap-facts';
import { CATEGORY_CONFIG } from '../metrics-metadata';
import { formatDeltaBadge, extractComparisonLabels, getDeltaCssColor } from '../comparison-helpers';
import { getScoreColor, getScoreClass } from '../html-utils';
import { extractSummary, extractPageInsights } from '../data-processor';
import { getLetterGrade, estimateScoreAfterFixes, escapeHtml } from '../../utils';
import { SCORING } from '../../constants';
import { scoringRulesHtml } from '../../scoring/scoring-rules';
import { computePageCounts } from '../../utils/page-counts';
import { getIssueTableCounts, reportDetails } from './issues-detail';
import type { PageInfo, ReportSectionData, CategoryScores, ComparisonData } from '../../types';

/**
 * Generate the executive summary section
 */
function getExecutiveSummary(data: ReportSectionData) {
  const { jsonData, comparison } = data;

  if (comparison) {
    return getComparisonExecutiveSummary(jsonData, comparison, data.noScore === true);
  }

  return getSingleExecutiveSummary(data);
}

export { isSitemapEntry };

/**
 * Pages crawled (`computePageCounts`: loaded pages, error responses included, no redirects or
 * files) vs. the sitemap total (`total: null` = no sitemap, size unknown); null when nothing was crawled.
 */
function getCrawlScope(
  jsonData: Record<string, unknown>,
  data: ReportSectionData,
): { crawled: number; records: number; total: number | null } | null {
  const records = data.pageData?.pages ?? Object.fromEntries((data.pages ?? []).map((p) => [p.url, p]));
  const crawled = computePageCounts(records, data.pageData?.byError ?? {}).crawled;
  if (crawled === 0) return null;
  const total = sitemapSize(jsonData).listed;
  // `crawled` (pages, not redirects or files) is what the scope note shows; whether the run
  // covered the sitemap is judged on every URL handled, since the sitemap total counts
  // redirecting URLs and files too.
  return { crawled, records: Object.keys(records).length, total: total > 0 ? total : null };
}

const ISSUE_TYPES_HINT = 'distinct kinds of issue, not pages';
const SEVERITY_HINT = 'kinds of issue';
const PAGES_OK_HINT = 'share of crawled pages that loaded without errors';

/**
 * Issue counts of the issues table (duplicates folded; crawler errors, empty
 * findings and agentic findings shown in their own block left out), so the cards
 * agree with the table. Falls back to the saved summary when the run has no
 * finding details.
 */
function listedIssueCounts(jsonData: ReportSectionData['jsonData']): Record<string, number> {
  const data = jsonData as Record<string, unknown>;
  if (!Object.keys(reportDetails(data)).length) return {};
  const t = getIssueTableCounts(data);
  return {
    totalIssues: t.total,
    criticalCount: t.critical,
    highCount: t.high,
    mediumCount: t.medium,
    lowCount: t.low,
  };
}

/** Single-origin executive summary (original behavior) */
function getSingleExecutiveSummary(data: ReportSectionData) {
  const { jsonData } = data;
  const noScore = data.noScore === true;
  const summary = { ...extractSummary(jsonData), ...listedIssueCounts(jsonData) };
  // No page loaded (every response an error): no score at all, shown as "not measured", never 0.
  const measuredScore = typeof summary.overallScore === 'number' ? summary.overallScore : null;
  const categoryScores = (summary.categoryScores ?? {}) as Record<string, number>;

  // A capped run (--limit) or a sitemap-less crawl isn't a whole-site verdict: say "Score" and how many pages it covers.
  const scope = getCrawlScope(jsonData, data);
  const isBounded = scope !== null && (scope.total === null || scope.records < scope.total);
  const scoreLabel = isBounded ? 'Score' : 'Site Health';
  const scopeNoteText = !scope
    ? ''
    : scope.total !== null
      ? `Based on ${scope.crawled} of ${scope.total} pages found on this site — not a full-site score.`
      : `Based on ${scope.crawled} page${scope.crawled === 1 ? '' : 's'} — no sitemap was found for this site, so full-site coverage isn't known.`;
  const scopeNoteHtml = isBounded
    ? `<div class="text-center" style="margin-top: var(--space-2); font-size: var(--font-size-xs); color: var(--color-text-muted);">${scopeNoteText}</div>`
    : '';

  const crawlAbortedBanner = getCrawlAbortedBanner(jsonData);
  const crawlerBlockedBanner = getCrawlerBlockedBanner(jsonData);
  const sitemapUnreadBanner = getSitemapUnreadBanner(jsonData);

  const categoryHealthHtml =
    !noScore && Object.keys(categoryScores).length > 0
      ? `
    <div class="summary-hero__categories">
      <div class="summary-hero__label">Category health</div>
      ${getCategoryBars(categoryScores, summary.performanceSource as string | undefined)}
    </div>
  `
      : '';

  return `
    <div class="executive-summary">
      <h2>Executive Summary</h2>

      ${crawlAbortedBanner}${crawlerBlockedBanner}${sitemapUnreadBanner}

      ${
        noScore
          ? ''
          : `<div class="summary-hero">
        <div class="summary-hero__score">
          <div class="summary-score">
            ${scoreCircle(measuredScore, scoreLabel)}
          </div>
          ${measuredScore === null ? '' : getEstimatedScoreAfterFixes(summary, measuredScore)}
        </div>
        ${categoryHealthHtml}
      </div>`
      }
      ${scopeNoteHtml}

      <div class="summary-grid">
        <div class="summary-card">
          <div class="summary-card-value">${summary.totalIssues ?? 0}</div>
          <div class="summary-card-label">Total Issues</div>
          <div class="summary-card-hint">${ISSUE_TYPES_HINT}</div>
        </div>
        <div class="summary-card">
          <div class="summary-card-value" style="color: var(--red-400);">${summary.criticalCount ?? 0}</div>
          <div class="summary-card-label">Critical</div>
          ${((summary.criticalCount as number) ?? 0) > 0 ? `<div class="summary-card-hint">${SEVERITY_HINT} · fix immediately</div>` : `<div class="summary-card-hint">${SEVERITY_HINT}</div>`}
        </div>
        <div class="summary-card">
          <div class="summary-card-value" style="color: var(--orange-500);">${summary.highCount ?? 0}</div>
          <div class="summary-card-label">High</div>
          ${((summary.highCount as number) ?? 0) > 0 ? `<div class="summary-card-hint">${SEVERITY_HINT} · fix this week</div>` : `<div class="summary-card-hint">${SEVERITY_HINT}</div>`}
        </div>
        <div class="summary-card">
          <div class="summary-card-value" style="color: var(--amber-400);">${summary.mediumCount ?? 0}</div>
          <div class="summary-card-label">Medium</div>
          <div class="summary-card-hint">${SEVERITY_HINT}</div>
        </div>
        <div class="summary-card">
          <div class="summary-card-value" style="color: var(--blue-400);">${summary.lowCount ?? 0}</div>
          <div class="summary-card-label">Low</div>
          <div class="summary-card-hint">${SEVERITY_HINT}</div>
        </div>
        <div class="summary-card">
          <div class="summary-card-value">${summary.passRate ?? 0}%</div>
          <div class="summary-card-label">Pass Rate</div>
          <div class="summary-card-hint">${PAGES_OK_HINT}</div>
        </div>
      </div>

      ${noScore ? '' : scoringRulesHtml()}

      ${getInsightHighlights(jsonData)}
    </div>
  `;
}

/** Dual-origin comparison executive summary */
function getComparisonExecutiveSummary(
  jsonData: Record<string, unknown>,
  comparison: ComparisonData,
  noScore: boolean,
) {
  const originSummary = extractSummary(jsonData);
  const compareSummary = extractSummary(comparison.compareJsonData);

  // A side with no score (no page loaded) shows "not measured" and there is no delta.
  const originScore = typeof originSummary.overallScore === 'number' ? originSummary.overallScore : null;
  const compareScore = typeof compareSummary.overallScore === 'number' ? compareSummary.overallScore : null;
  const scoreDelta = originScore !== null && compareScore !== null ? compareScore - originScore : null;

  const { originLabel, compareLabel } = extractComparisonLabels(comparison);

  const originCategoryScores = (originSummary.categoryScores ?? {}) as Record<string, number>;
  const compareCategoryScores = (compareSummary.categoryScores ?? {}) as Record<string, number>;

  return `
    <div class="executive-summary">
      <h2>Comparison Summary</h2>

      ${
        noScore
          ? ''
          : `<div class="flex justify-center items-center gap-8 flex-wrap" style="margin: var(--space-6) 0;">
        <div class="text-center">
          ${scoreCircle(originScore, originLabel)}
        </div>

        <div class="text-center">
          <div class="text-base opacity-70 mb-3">Delta</div>
          ${
            scoreDelta === null
              ? `<div class="font-bold" style="font-size: var(--font-size-3xl); font-weight: var(--font-weight-extrabold); color: rgba(255,255,255,0.5);">n/a</div>
          <div class="text-xs" style="color: rgba(255,255,255,0.6);">${originScore === null && compareScore === null ? 'Not measured on either site' : 'Not measured on one site'}</div>`
              : `<div class="font-bold" style="font-size: var(--font-size-3xl); font-weight: var(--font-weight-extrabold); color: ${scoreDelta > 0 ? 'var(--color-success)' : scoreDelta < 0 ? 'var(--color-error)' : 'rgba(255,255,255,0.5)'};">
            ${scoreDelta > 0 ? '+' : ''}${scoreDelta}
          </div>
          <div class="text-xs" style="color: rgba(255,255,255,0.6);">${scoreDelta > 0 ? 'Compare is better' : scoreDelta < 0 ? 'Origin is better' : 'Equal'}</div>`
          }
        </div>

        <div class="text-center">
          ${scoreCircle(compareScore, compareLabel)}
        </div>
      </div>`
      }

      <!-- Dual issue counts -->
      <div class="summary-grid">
        ${getDualSummaryCard('Total Issues', (originSummary.totalIssues as number) ?? 0, (compareSummary.totalIssues as number) ?? 0, originLabel, compareLabel, '', true, '', ISSUE_TYPES_HINT)}
        ${getDualSummaryCard('Critical', (originSummary.criticalCount as number) ?? 0, (compareSummary.criticalCount as number) ?? 0, originLabel, compareLabel, 'var(--red-400)', true)}
        ${getDualSummaryCard('High', (originSummary.highCount as number) ?? 0, (compareSummary.highCount as number) ?? 0, originLabel, compareLabel, 'var(--orange-500)', true)}
        ${getDualSummaryCard('Medium', (originSummary.mediumCount as number) ?? 0, (compareSummary.mediumCount as number) ?? 0, originLabel, compareLabel, 'var(--amber-400)', true)}
        ${getDualSummaryCard('Low', (originSummary.lowCount as number) ?? 0, (compareSummary.lowCount as number) ?? 0, originLabel, compareLabel, 'var(--blue-400)', true)}
        ${getDualSummaryCard('Pass Rate', (originSummary.passRate as number) || 0, (compareSummary.passRate as number) || 0, originLabel, compareLabel, '', false, '%', PAGES_OK_HINT)}
      </div>

      <!-- Dual category health -->
      ${
        !noScore && (Object.keys(originCategoryScores).length > 0 || Object.keys(compareCategoryScores).length > 0)
          ? `
      <div class="mt-7 border-t" style="border-color: rgba(255,255,255,0.2); padding-top: var(--space-6);">
        <div class="text-center mb-5 text-base opacity-90">Category Health</div>
        ${getDualCategoryBars(originCategoryScores, compareCategoryScores, originLabel, compareLabel)}
      </div>
      `
          : ''
      }

      ${noScore ? '' : scoringRulesHtml()}

      ${getInsightHighlights(jsonData)}
    </div>
  `;
}

/**
 * The overall score ring: the score, its grade and `label`; with no score (no page loaded) "n/a"
 * and "not measured", never 0 / F.
 */
function scoreCircle(score: number | null, label: string): string {
  if (score === null) {
    return `<div class="score-circle" style="position: relative;">
            <div class="score-ring" style="--score: 0; --color: var(--color-text-muted);"></div>
            <div class="score-number">n/a</div>
            <div class="score-label">${label}: not measured</div>
          </div>`;
  }
  return `<div class="score-circle" style="position: relative;">
            <div class="score-ring" style="--score: ${score}; --color: ${getScoreColor(score)};"></div>
            <div class="score-number ${getScoreClass(score)}">${score}</div>
            <div class="score-label">${label} (${getLetterGrade(score)})</div>
          </div>`;
}

/** Render a summary card with two values and a delta */
function getDualSummaryCard(
  label: string,
  originVal: number,
  compareVal: number,
  originLabel: string,
  compareLabel: string,
  color: string,
  lowerIsBetter: boolean,
  unit = '',
  hint = SEVERITY_HINT,
): string {
  const delta = compareVal - originVal;
  const deltaBadge = formatDeltaBadge(delta, unit, lowerIsBetter);

  return `
    <div class="summary-card">
      <div class="flex justify-center items-center gap-5" style="align-items: baseline;">
        <div class="text-center">
          <div class="text-2xs font-semibold text-upper" style="color: #93c5fd;">${originLabel}</div>
          <div class="summary-card-value" ${color ? `style="color: ${color};"` : ''}>${originVal}${unit}</div>
        </div>
        <div class="text-xs" style="padding-top: var(--space-4);">${deltaBadge}</div>
        <div class="text-center">
          <div class="text-2xs font-semibold text-upper" style="color: #c4b5fd;">${compareLabel}</div>
          <div class="summary-card-value" ${color ? `style="color: ${color};"` : ''}>${compareVal}${unit}</div>
        </div>
      </div>
      <div class="summary-card-label">${label}</div>
      <div class="summary-card-hint">${hint}</div>
    </div>
  `;
}

/** Estimated score after fixes section */
function getEstimatedScoreAfterFixes(summary: Record<string, unknown>, overallScore: number): string {
  if (((summary.criticalCount as number) ?? 0) + ((summary.highCount as number) ?? 0) === 0) return '';

  const cats = (summary.categoryScores ?? {}) as Record<string, number>;
  const predicted = estimateScoreAfterFixes(overallScore, cats, SCORING.CATEGORY_WEIGHTS);
  if (!predicted) return '';

  return `
    <div class="summary-hero__estimate">
      Fix all critical and high issues to reach about
      <strong style="color: var(--color-success);">${predicted}/100</strong>
    </div>`;
}

/**
 * Generate insight highlight badges for executive summary
 */
function getInsightHighlights(jsonData: Record<string, unknown>) {
  const pageData = jsonData.pageData as Record<string, unknown> | undefined;
  const pages = Object.values((pageData?.pages as Record<string, PageInfo>) || {});
  if (pages.length === 0) return '';

  const insights = extractPageInsights(pages);
  const badges: string[] = [];

  if (insights.languageMismatches > 0) {
    badges.push(
      `<span class="insight-badge warn">🌐 ${insights.languageMismatches} language mismatch${insights.languageMismatches > 1 ? 'es' : ''}</span>`,
    );
  }

  if (insights.brokenOutboundLinks > 0) {
    badges.push(
      `<span class="insight-badge warn">🔗 ${insights.brokenOutboundLinks} broken outbound link${insights.brokenOutboundLinks > 1 ? 's' : ''}</span>`,
    );
  }

  if (insights.nearDuplicatePages > 0) {
    badges.push(
      `<span class="insight-badge info">📄 ${insights.nearDuplicatePages} near-duplicate page${insights.nearDuplicatePages > 1 ? 's' : ''}</span>`,
    );
  }

  if (insights.avgJsUnused != null && insights.avgJsUnused > 50) {
    badges.push(`<span class="insight-badge warn">📦 ${insights.avgJsUnused.toFixed(0)}% avg unused JS</span>`);
  }

  if (insights.pagesWithoutCTAs > pages.length * 0.3) {
    badges.push(
      `<span class="insight-badge info">🎯 ${insights.pagesWithoutCTAs} page${insights.pagesWithoutCTAs > 1 ? 's' : ''} without CTAs</span>`,
    );
  }

  if (badges.length === 0) return '';

  return `
    <div class="mt-5 border-t" style="border-color: rgba(255,255,255,0.2); padding-top: var(--space-5);">
      <div class="text-center mb-4 text-sm opacity-85">Key Insights</div>
      <div class="flex flex-wrap gap-3 justify-center">
        ${badges.join('')}
      </div>
    </div>
  `;
}

/**
 * Category descriptions for tooltips
 */
const CATEGORY_DESCRIPTIONS: Record<string, string> = {
  seo: 'On-page SEO: titles, descriptions, headings, canonical URLs, structured data, and indexability.',
  performance: 'Core Web Vitals and page speed: TTFB, FCP, LCP, CLS, page size, and request count.',
  accessibility: 'WCAG compliance: ARIA labels, form labels, color contrast, keyboard navigation, and landmarks.',
  security: 'Security posture: HTTPS, security headers, CSP, cookie flags, and XSS prevention.',
  technical: 'Technical implementation: redirects, URL structure, caching, CDN, and Service Worker.',
  agentic:
    'Agentic Browsing: accessible names, form labels, click targets, hover-only content and llms.txt. Not part of the overall score.',
};

/** Ordered list of scoring category keys */
const CATEGORY_KEYS = ['seo', 'performance', 'accessibility', 'security', 'technical', 'agentic'] as const;

/** Human-readable names for each category */
const CATEGORY_NAMES: Record<string, string> = {
  seo: 'SEO',
  performance: 'Performance',
  accessibility: 'Accessibility',
  security: 'Security',
  technical: 'Technical',
  agentic: 'Agentic Browsing',
};

/** Get CSS class for a progress bar based on score */
function getProgressBarClass(score: number): string {
  return `progress-${getScoreClass(score)}`;
}

/**
 * Generate single-origin category progress bars
 */
/** What the Performance score is based on, when it is not the lab metrics. */
const PERFORMANCE_SOURCE_NOTE: Record<string, { label: string; title: string }> = {
  field: {
    label: 'real users',
    title: "Scored from Google's real-user data (CrUX, 75th percentile); this run measured no lab metrics.",
  },
  findings: {
    label: 'from findings',
    title: 'No lab or real-user measurements in this run: estimated from the performance findings.',
  },
};

function getCategoryBars(categoryScores: Partial<CategoryScores>, performanceSource?: string) {
  // A category the run did not measure has no bar rather than a false 0 (or 100).
  const categories = CATEGORY_KEYS.flatMap((key) => {
    const score = categoryScores[key];
    return typeof score === 'number' ? [{ key, name: CATEGORY_NAMES[key], score }] : [];
  });

  return categories
    .map((cat) => {
      const sourceNote =
        cat.key === 'performance' && performanceSource ? PERFORMANCE_SOURCE_NOTE[performanceSource] : undefined;
      const description = sourceNote?.title ?? CATEGORY_DESCRIPTIONS[cat.key] ?? '';
      const name = sourceNote
        ? `${cat.name} <span style="color: var(--color-text-muted); font-weight: 400;">(${sourceNote.label})</span>`
        : cat.name;

      return `
      <div class="summary-category" title="${description}">
        <div class="flex justify-between mb-1 text-sm">
          <span>${name}</span>
          <span class="font-bold">${cat.score}/100</span>
        </div>
        <div class="progress-bar-container">
          <div class="progress-bar ${getProgressBarClass(cat.score)}" style="width: ${cat.score}%;"></div>
        </div>
      </div>
    `;
    })
    .join('');
}

/**
 * Generate dual-origin category bars (two bars per category with delta)
 */
function getDualCategoryBars(
  originScores: Record<string, number>,
  compareScores: Record<string, number>,
  _originLabel: string,
  _compareLabel: string,
) {
  // A category either side did not score (Performance with no measurement, Agentic turned off)
  // gets no bars: a missing score is not a 0, and a delta against it would be made up.
  const scored = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const keys = CATEGORY_KEYS.filter((key) => scored(originScores[key]) && scored(compareScores[key]));
  return keys
    .map((key) => {
      const name = CATEGORY_NAMES[key];
      const originMeasured = scored(originScores[key]);
      const compareMeasured = scored(compareScores[key]);
      const originScore = originScores[key];
      const compareScore = compareScores[key];
      const delta = compareScore - originScore;
      const config = (CATEGORY_CONFIG as Record<string, { name: string; icon: string; color: string }>)[key] || {};
      const icon = config.icon || '';
      const description = CATEGORY_DESCRIPTIONS[key] || '';

      const deltaColor = getDeltaCssColor(delta);
      const deltaText = delta !== 0 ? `${delta > 0 ? '+' : ''}${delta}` : '—';

      return `
      <div class="mb-5" title="${description}">
        <div class="flex justify-between mb-2 text-sm">
          <span>${icon} ${name}</span>
          <span>
            <span class="font-semibold text-xs" style="color: #93c5fd;">${originMeasured ? originScore : 'n/a'}</span>
            <span class="font-bold text-xs" style="color: ${deltaColor}; margin: 0 var(--space-2);">${deltaText}</span>
            <span class="font-semibold text-xs" style="color: #c4b5fd;">${compareMeasured ? compareScore : 'n/a'}</span>
          </span>
        </div>
        <div class="flex gap-1 items-center">
          <span class="text-2xs text-center" style="color: #93c5fd; min-width: 14px;">O</span>
          <div class="progress-bar-container flex-1">
            <div class="progress-bar ${getProgressBarClass(originScore)}" style="width: ${originScore}%;"></div>
          </div>
        </div>
        <div class="flex gap-1 items-center mt-1">
          <span class="text-2xs text-center" style="color: #c4b5fd; min-width: 14px;">C</span>
          <div class="progress-bar-container flex-1">
            <div class="progress-bar ${getProgressBarClass(compareScore)}" style="width: ${compareScore}%;"></div>
          </div>
        </div>
      </div>
    `;
    })
    .join('');
}

/**
 * Render a banner when the crawl was aborted early (e.g. broken pagination)
 * or when one or more paginated URL series were truncated at the discovery cap.
 */
function getCrawlAbortedBanner(jsonData: Record<string, unknown>): string {
  const pageData = jsonData.pageData as
    | {
        crawlAborted?: { reason: string; threshold: number; lastUrl?: string };
        truncatedPaginationSeries?: Record<string, number>;
      }
    | undefined;
  const aborted = pageData?.crawlAborted;
  const truncated = pageData?.truncatedPaginationSeries;
  if (!aborted && (!truncated || Object.keys(truncated).length === 0)) return '';

  let abortBlock = '';
  if (aborted) {
    const lastUrlHtml = aborted.lastUrl
      ? `<div style="margin-top: var(--space-2); font-size: var(--font-size-xs); opacity: 0.85;">Last 404 URL: <a href="${escapeHtml(aborted.lastUrl)}" style="color: inherit; text-decoration: underline;">${escapeHtml(aborted.lastUrl)}</a></div>`
      : '';
    abortBlock = `
      <div style="font-weight: var(--font-weight-bold); font-size: var(--font-size-base); margin-bottom: var(--space-1);">⚠️ Crawl stopped early</div>
      <div style="font-size: var(--font-size-sm); opacity: 0.95;">${escapeHtml(aborted.reason)}. Results below may be incomplete — verify the site's pagination links and re-run.</div>
      ${lastUrlHtml}
    `;
  }

  let truncatedBlock = '';
  if (truncated && Object.keys(truncated).length > 0) {
    const items = Object.entries(truncated)
      .map(([key, count]) => `<li><code>${escapeHtml(key)}</code> — capped at ${count} pages</li>`)
      .join('');
    truncatedBlock = `
      <div style="font-weight: var(--font-weight-bold); font-size: var(--font-size-base); margin-bottom: var(--space-1); ${abortBlock ? 'margin-top: var(--space-3);' : ''}">⚠️ Pagination series truncated</div>
      <div style="font-size: var(--font-size-sm); opacity: 0.95;">Stopped discovering URLs from the following series (likely broken pagination):</div>
      <ul style="font-size: var(--font-size-sm); margin-top: var(--space-1); padding-left: var(--space-5);">${items}</ul>
    `;
  }

  return `
    <div style="background: rgba(220, 38, 38, 0.15); border: 1px solid rgba(220, 38, 38, 0.5); border-radius: var(--radius-md); padding: var(--space-4) var(--space-5); margin: var(--space-4) 0; color: var(--color-error-border);">
      ${abortBlock}${truncatedBlock}
    </div>
  `;
}

function getCrawlerBlockedBanner(jsonData: Record<string, unknown>): string {
  const blocked = detectCrawlerBlocked(jsonData.pageData as CrawlerBlockedInput | undefined);
  if (!blocked.blocked) return '';
  return `
    <div style="background: rgba(220, 38, 38, 0.15); border: 1px solid rgba(220, 38, 38, 0.5); border-radius: var(--radius-md); padding: var(--space-4) var(--space-5); margin: var(--space-4) 0; color: var(--color-error-border);">
      <div style="font-weight: var(--font-weight-bold); font-size: var(--font-size-base); margin-bottom: var(--space-1);">⚠️ Site blocked the crawler</div>
      <div style="font-size: var(--font-size-sm); opacity: 0.95;">${escapeHtml(crawlerBlockedMessage(blocked.pages))} Allow-list the audit's IP or user agent and re-run.</div>
    </div>
  `;
}

/** Run notice: a sitemap could not be read (timeout, network, refused, 5xx, out of time), so "not in sitemap" and orphan claims were left out. */
function getSitemapUnreadBanner(jsonData: Record<string, unknown>): string {
  const notice = sitemapUnreadNotice(jsonData.sitemaps);
  if (!notice) return '';
  return `
    <div class="run-notice run-notice--sitemap" style="background: var(--color-warning-bg); border: 1px solid var(--color-warning-border); border-radius: var(--radius-md); padding: var(--space-4) var(--space-5); margin: var(--space-4) 0; color: var(--color-warning-text);">
      <div style="font-weight: var(--font-weight-bold); font-size: var(--font-size-base); margin-bottom: var(--space-1);">Sitemap not fully read</div>
      <div style="font-size: var(--font-size-sm); opacity: 0.95;">${escapeHtml(notice)}</div>
    </div>
  `;
}

export { getExecutiveSummary };
