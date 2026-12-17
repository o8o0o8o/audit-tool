/**
 * Configuration Info Section
 * Displays robots.txt, sitemap, and crawl coverage information
 */

import { stripIssueSeverity } from '../../utils';
import { escapeHtml, makeUrlClickable } from '../html-utils';
import { computePageCounts, pageCountsLine, sitemapUrlsLoaded } from '../../utils/page-counts';
import { extractAnalysis, extractBySeverity } from '../data-processor';
import { isSitemapEntry, sitemapSize, unreadSitemaps } from '../../utils/sitemap-facts';
import type { PageInfo, ReportSectionData } from '../../types';

/**
 * Generate the configuration info section
 * @param {Object} data - Report data
 * @param {Object} data.jsonData - Full audit JSON data
 * @param {Array} data.pages - Array of page data
 * @returns {string} HTML string for the config info section
 */
function getConfigInfo(data: ReportSectionData) {
  const { jsonData, pages } = data;

  return `
    <div class="info-section">
      <h2>Configuration & Sitemaps</h2>
      <div class="info-grid">
        ${getRobotsCard(jsonData)}
        ${getSitemapsCard(jsonData)}
        ${getIssuesCard(jsonData)}
        ${getCoverageCard(jsonData, pages, data.pageData?.pages, data.pageData?.byError)}
      </div>
      ${getAuditConfigCard(jsonData)}
      ${getAnalysisConfigCard(jsonData)}
    </div>
  `;
}

/**
 * Generate the robots.txt info card
 */
function getRobotsCard(jsonData: Record<string, unknown>) {
  const robots = (jsonData.robots ?? {}) as Record<string, unknown>;
  const robotsSitemaps = (robots.sitemaps ?? []) as unknown[];
  const userAgents = (robots['user-agent'] ?? {}) as Record<string, unknown>;
  const analysisObj = extractAnalysis(jsonData);
  const overallIssues = (analysisObj.overall ?? []) as unknown[];
  const hasRobotsErrors =
    overallIssues.some((err: unknown) => err && typeof err === 'string' && err.toLowerCase().includes('robots')) ||
    false;

  let robotsStatus = 'success';
  let robotsStatusText = 'Found';

  if (hasRobotsErrors) {
    const errors = Array.from(overallIssues).filter(
      (err: unknown) => err && typeof err === 'string' && err.toLowerCase().includes('robots'),
    ) as string[];
    if (errors.some((e: string) => e.includes('Error fetching'))) {
      robotsStatus = 'error';
      robotsStatusText = 'Not Found';
    } else if (errors.some((e: string) => e.includes('empty'))) {
      robotsStatus = 'warning';
      robotsStatusText = 'Empty';
    }
  }

  const sitemapsList =
    robotsSitemaps.length > 0
      ? `
    <ul>
      ${robotsSitemaps
        .slice(0, 3)
        .map((sm: unknown) => `<li>${escapeHtml(sm)}</li>`)
        .join('')}
      ${robotsSitemaps.length > 3 ? `<li>... and ${robotsSitemaps.length - 3} more</li>` : ''}
    </ul>
  `
      : '<p style="color: var(--color-warning);">⚠ No sitemaps listed in robots.txt</p>';

  return `
    <div class="info-card ${robotsStatus}">
      <h3>Robots.txt</h3>
      <p><span class="label">Status:</span> ${robotsStatusText}</p>
      <p><span class="label">Sitemaps Listed:</span> ${robotsSitemaps.length}</p>
      ${sitemapsList}
      <p><span class="label">User-Agent Rules:</span> ${Object.keys(userAgents).length}</p>
    </div>
  `;
}

/** A capped crawl: says how many pages were loaded and how many sitemap URLs were left out. */
export function pageCapNote(raw: unknown): string {
  const cap = raw as { cap?: number; pagesLoaded?: number; sitemapHeld?: number } | null | undefined;
  if (!cap?.cap) return '';
  const held = cap.sitemapHeld
    ? `${cap.sitemapHeld.toLocaleString()} sitemap URLs were not loaded`
    : 'more pages were found through links and not loaded';
  return `<p style="color: var(--color-warning); margin-top: 8px;">⚠ Page cap of ${cap.cap.toLocaleString()} reached: ${(cap.pagesLoaded ?? 0).toLocaleString()} pages loaded, chosen across page templates; ${held}.</p>`;
}

/**
 * Generate the sitemaps info card
 */
function getSitemapsCard(jsonData: Record<string, unknown>) {
  const sitemaps = (jsonData.sitemaps ?? {}) as Record<string, unknown>;
  const totalUrls = sitemapSize(jsonData).listed;

  // Get list of individual sitemaps (not the aggregated data)
  const individualSitemaps = Object.keys(sitemaps).filter((key) => isSitemapEntry(sitemaps, key));

  const analysisData = extractAnalysis(jsonData);
  const overallIssues = (analysisData.overall ?? []) as unknown[];
  const hasSitemapErrors =
    overallIssues.some((err: unknown) => err && typeof err === 'string' && err.toLowerCase().includes('sitemap')) ||
    false;

  const sitemapStatus = totalUrls > 0 ? 'success' : 'error';

  const sitemapsList =
    individualSitemaps.length > 0
      ? `
    <ul>
      ${individualSitemaps
        .slice(0, 3)
        .map((sm) => {
          const smData = (sitemaps[sm] ?? {}) as Record<string, unknown>;
          return `<li>${escapeHtml(sm)} <span style="color: var(--color-text-disabled);">(${smData.total ?? 0} URLs)</span></li>`;
        })
        .join('')}
      ${individualSitemaps.length > 3 ? `<li>... and ${individualSitemaps.length - 3} more</li>` : ''}
    </ul>
  `
      : '<p style="color: var(--color-error);">✗ No sitemaps found</p>';

  const unread = unreadSitemaps(sitemaps);
  const unreadNote = unread.length
    ? `<p style="color: var(--color-warning); margin-top: 8px;">⚠ Not read during this audit: ${unread
        .slice(0, 3)
        .map((f) => escapeHtml(f.url))
        .join(', ')}${unread.length > 3 ? ` and ${unread.length - 3} more` : ''}</p>`
    : '';

  const errorsNote = hasSitemapErrors
    ? '<p style="color: var(--color-warning); margin-top: 8px;">⚠ Issues detected (see analysis below)</p>'
    : '';

  return `
    <div class="info-card ${sitemapStatus}">
      <h3>Sitemaps</h3>
      <p><span class="label">Total Sitemaps:</span> ${individualSitemaps.length}</p>
      <p><span class="label">Total URLs:</span> ${totalUrls.toLocaleString()}</p>${pageCapNote(jsonData.pageCap)}
      ${sitemapsList}${unreadNote}
      ${errorsNote}
    </div>
  `;
}

/**
 * Generate the related issues card
 */
function getIssuesCard(jsonData: Record<string, unknown>) {
  const bySeverity = extractBySeverity(jsonData) as Record<string, unknown[]>;

  // Filter for robots.txt and sitemap related issues
  const filterRobotsSitemap = (issues: unknown[]) =>
    issues.filter(
      (issue: unknown): issue is string =>
        typeof issue === 'string' &&
        (issue.toLowerCase().includes('robots') || issue.toLowerCase().includes('sitemap')),
    );
  const robotsSitemapIssues = {
    critical: filterRobotsSitemap(bySeverity.critical || []),
    high: filterRobotsSitemap(bySeverity.high || []),
    medium: filterRobotsSitemap(bySeverity.medium || []),
    low: filterRobotsSitemap(bySeverity.low || []),
  };

  const totalRobotsSitemapIssues =
    robotsSitemapIssues.critical.length +
    robotsSitemapIssues.high.length +
    robotsSitemapIssues.medium.length +
    robotsSitemapIssues.low.length;

  let issuesStatus = 'success';
  if (robotsSitemapIssues.critical.length > 0 || robotsSitemapIssues.high.length > 0) {
    issuesStatus = 'error';
  } else if (robotsSitemapIssues.medium.length > 0) {
    issuesStatus = 'warning';
  }

  if (totalRobotsSitemapIssues === 0) {
    return `
      <div class="info-card ${issuesStatus}">
        <h3>Related Issues</h3>
        <p style="color: var(--color-success);">✓ No robots.txt or sitemap issues detected</p>
      </div>
    `;
  }

  const badgeCounts = [
    robotsSitemapIssues.critical.length > 0
      ? `<p><span class="issue-badge critical">CRITICAL</span> ${robotsSitemapIssues.critical.length}</p>`
      : '',
    robotsSitemapIssues.high.length > 0
      ? `<p><span class="issue-badge high">HIGH</span> ${robotsSitemapIssues.high.length}</p>`
      : '',
    robotsSitemapIssues.medium.length > 0
      ? `<p><span class="issue-badge medium">MEDIUM</span> ${robotsSitemapIssues.medium.length}</p>`
      : '',
    robotsSitemapIssues.low.length > 0
      ? `<p><span class="issue-badge low">LOW</span> ${robotsSitemapIssues.low.length}</p>`
      : '',
  ]
    .filter(Boolean)
    .join('');

  const issuesList = [
    ...robotsSitemapIssues.critical.slice(0, 2),
    ...robotsSitemapIssues.high.slice(0, 2),
    ...robotsSitemapIssues.medium.slice(0, 2),
  ]
    .map((issue) => {
      const cleanIssue = stripIssueSeverity(issue);
      return `<li>${escapeHtml(cleanIssue)}</li>`;
    })
    .join('');

  return `
    <div class="info-card ${issuesStatus}">
      <h3>Related Issues</h3>
      <p><span class="label">Total Issues:</span> ${totalRobotsSitemapIssues}</p>
      ${badgeCounts}
      <ul style="margin-top: 8px;">
        ${issuesList}
        ${totalRobotsSitemapIssues > 6 ? `<li>... and ${totalRobotsSitemapIssues - 6} more issues</li>` : ''}
      </ul>
    </div>
  `;
}

/**
 * Generate the crawl coverage card: how many sitemap URLs loaded as a page
 * (a 200 page record under that URL), and the page counts every report shows.
 */
function getCoverageCard(
  jsonData: Record<string, unknown>,
  pages: PageInfo[],
  pageMap: Record<string, PageInfo> | undefined,
  byError: Record<string, unknown> | undefined,
) {
  const sitemapData = (jsonData.sitemaps ?? {}) as Record<string, unknown>;
  // `listed`: the whole sitemap; `selected`: the URLs this run took (fewer under a page cap).
  const { listed: sitemapTotal, selected, limitedBy } = sitemapSize(jsonData);
  const records = pageMap ?? Object.fromEntries(pages.map((p) => [p.url, p]));
  const counts = computePageCounts(records, byError ?? {});
  const sitemapLoaded = sitemapUrlsLoaded(sitemapData.urls as Record<string, unknown> | undefined, records);
  const notLoaded = Math.max(0, sitemapTotal - sitemapLoaded);
  const leftOut = Math.max(0, sitemapTotal - selected);
  const failed = Math.max(0, selected - sitemapLoaded);

  // A sitemap that could not be read lists URLs this card cannot count.
  const unread = unreadSitemaps(sitemapData).length;
  if (notLoaded === 0) {
    return `
      <div class="info-card ${unread ? 'warning' : 'success'}">
        <h3>Crawl Coverage</h3>
        <p style="color: var(--color-success);">${sitemapTotal > 0 ? (unread ? 'Every sitemap URL that was read loaded as a page' : 'Every sitemap URL loaded as a page') : 'No sitemap URLs to check'}</p>
        <p><span class="label">Sitemap URLs:</span> ${sitemapTotal.toLocaleString()}</p>
        <p><span class="label">Pages:</span> ${escapeHtml(pageCountsLine(counts))}</p>
      </div>
    `;
  }

  const coveragePercent = sitemapTotal > 0 ? ((sitemapLoaded / sitemapTotal) * 100).toFixed(1) : '0.0';
  // URLs a page cap left out are a choice of the run, not a fault of the site.
  const cardClass = failed > selected * 0.1 ? 'error' : 'warning';
  const limitNote = limitedBy ? ` (${limitedBy})` : '';
  const whyNotLoaded = [
    leftOut > 0 ? `${leftOut.toLocaleString()} were not taken this run${limitNote}` : '',
    failed > 0 ? `${failed.toLocaleString()} returned an error, redirected, or were not crawled` : '',
  ]
    .filter(Boolean)
    .join('; ');

  // Sitemap URLs with no 200 page record: never crawled, an error response, or a redirect.
  const ok = (url: string) => {
    const p = records[url];
    return !!p && !p.redirectOnly && !p.nonHtml && Number(p.status ?? p.statusCode) === 200;
  };
  const missingUrls = Object.keys((sitemapData.urls ?? {}) as Record<string, unknown>).filter((url) => !ok(url));
  const showUrls = missingUrls.slice(0, 10);

  const missingUrlsHtml =
    missingUrls.length > 0
      ? `
    <details style="margin-top: 8px;">
      <summary style="cursor: pointer; color: var(--color-info); font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold);">
        Show ${missingUrls.length} sitemap URL(s) that did not load
      </summary>
      <ul style="margin-top: 8px; font-size: var(--font-size-xs); max-height: 200px; overflow-y: auto;">
        ${showUrls.map((url) => `<li style="word-break: break-all; margin: 4px 0;">${makeUrlClickable(url)}</li>`).join('')}
        ${missingUrls.length > 10 ? `<li style="color: var(--color-text-disabled);">... and ${missingUrls.length - 10} more</li>` : ''}
      </ul>
    </details>
  `
      : '';

  return `
    <div class="info-card ${cardClass}">
      <h3>Crawl Coverage</h3>
      <p><span class="label">Coverage:</span> ${sitemapLoaded.toLocaleString()} of ${sitemapTotal.toLocaleString()} sitemap URLs loaded${limitNote} (${coveragePercent}%)</p>
      <p><span class="label">Sitemap URLs:</span> ${sitemapTotal.toLocaleString()}</p>
      <p><span class="label">Pages:</span> ${escapeHtml(pageCountsLine(counts))}</p>
      <p><span class="label" style="color: var(--color-warning);">Sitemap URLs not loaded:</span> ${notLoaded.toLocaleString()}</p>
      <p style="margin-top: 8px; font-size: var(--font-size-xs); color: var(--color-text-muted);">
        ${notLoaded.toLocaleString()} URL(s) from the sitemap did not load as a page: ${whyNotLoaded}.
      </p>
      ${missingUrlsHtml}
    </div>
  `;
}

/**
 * Generate the audit configuration card
 */
function getAuditConfigCard(jsonData: Record<string, unknown>) {
  const timing = (jsonData.timing ?? {}) as Record<string, unknown>;
  const phases = (timing.phases ?? []) as Array<Record<string, unknown>>;

  if (phases.length === 0 && !timing.elapsedTimeFormatted) return '';

  const phaseRows = phases
    .map(
      (p: Record<string, unknown>) =>
        `<div class="perf-budget-row" data-phase-ms="${p.durationMs ?? 0}">
      <span class="perf-budget-label">${escapeHtml(p.name)}</span>
      <span class="perf-budget-value">${escapeHtml(p.duration)}</span>
    </div>`,
    )
    .join('');

  return `
    <div style="margin-top: 20px; padding: 16px; background: var(--color-bg-surface); border-radius: var(--radius-lg); box-shadow: var(--shadow-sm);">
      <h3 style="margin: 0 0 12px; color: var(--gray-800); font-size: 15px;">Audit Timing</h3>
      ${timing.elapsedTimeFormatted ? `<p style="color: var(--color-text-muted); font-size: var(--font-size-sm); margin-bottom: 12px;">Total duration: <strong>${escapeHtml(timing.elapsedTimeFormatted)}</strong></p>` : ''}
      <div class="timing-phases">
        ${phaseRows}
      </div>
    </div>
  `;
}

/**
 * Generate analysis configuration card
 */
function getAnalysisConfigCard(jsonData: Record<string, unknown>) {
  const config = (jsonData.config ?? {}) as Record<string, unknown>;
  const analysis = (config.analysis ?? {}) as Record<string, unknown>;
  const flags = [];

  if (config.perf) flags.push('Performance metrics');
  if (config.saveHtml) flags.push('HTML snapshots');
  if (config.screenshots) flags.push('Screenshots');
  if (config.concurrency) flags.push(`Concurrency: ${config.concurrency}`);
  if (config.preset) flags.push(`Preset: ${config.preset}`);

  const analysisSettings = [];
  if (analysis.similarityThreshold) analysisSettings.push(`Similarity threshold: ${analysis.similarityThreshold}`);
  if (analysis.jsUnusedThreshold) analysisSettings.push(`JS unused threshold: ${analysis.jsUnusedThreshold}%`);
  if (analysis.cssUnusedThreshold) analysisSettings.push(`CSS unused threshold: ${analysis.cssUnusedThreshold}%`);
  if (analysis.maxOutboundChecks) analysisSettings.push(`Max outbound checks: ${analysis.maxOutboundChecks}`);
  if (analysis.outboundTimeout) analysisSettings.push(`Outbound timeout: ${analysis.outboundTimeout}ms`);

  if (flags.length === 0 && analysisSettings.length === 0) return '';

  return `
    <div style="margin-top: 20px; padding: 16px; background: var(--color-bg-surface); border-radius: var(--radius-lg); box-shadow: var(--shadow-sm);">
      <h3 style="margin: 0 0 12px; color: var(--gray-800); font-size: 15px;">Audit Configuration</h3>
      ${
        flags.length > 0
          ? `
        <div style="display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;">
          ${flags.map((f) => `<span style="background: var(--color-bg-surface-alt); color: var(--color-text-secondary); padding: 4px 10px; border-radius: var(--radius-sm); font-size: var(--font-size-xs);">${escapeHtml(f)}</span>`).join('')}
        </div>
      `
          : ''
      }
      ${
        analysisSettings.length > 0
          ? `
        <div style="border-top: 1px solid var(--color-border-default); padding-top: 10px;">
          <div style="font-size: var(--font-size-xs); color: var(--color-text-muted); margin-bottom: 6px;">Analysis Settings</div>
          ${analysisSettings.map((s) => `<div style="font-size: var(--font-size-xs); color: var(--color-text-secondary); margin: 3px 0;">${escapeHtml(s)}</div>`).join('')}
        </div>
      `
          : ''
      }
    </div>
  `;
}

export { getConfigInfo };
