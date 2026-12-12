/**
 * Error Aggregator
 * Centralized error tracking and aggregation for SEO audit
 */

import type { SeverityLevel, AnalysisDetail, FindingKind } from '../types';
import { SEVERITY, CRAWL_SETTINGS, isFindingKind } from '../constants';
import { compareExamplesWorstFirst } from '../utils';

/**
 * Findings whose SUBJECT is a page being defective / non-real — a broken
 * pagination tail or a soft 404 (HTTP 200 serving "not found" content). A
 * defective page must be KEPT in these (they are the findings telling you to
 * fix or remove the page) and removed from every on-page-quality finding
 * (canonical, alt, perf, a11y, content, …) where its presence is just
 * count-inflating noise. Hard 4xx/5xx pages are intentionally absent: the
 * crawler skips analysis for non-200 responses, so they never reach on-page
 * findings, and they legitimately belong in HTTP-error / sitemap-reconciliation
 * findings — so they are neither suppressed nor need a keep-rule here.
 */
export function isDefectivePageOwnerFinding(key: string): boolean {
  return (
    key.startsWith('Broken pagination') || key.startsWith('Additional pagination series') || /\bsoft 404\b/i.test(key)
  );
}

/**
 * The URLs in `urls` an example string cites. Extracts every absolute URL the
 * example embeds (link text and/or `href="…"`) and tests exact set membership,
 * decoding `&amp;` so escaped query strings still match. Exact match (not
 * substring) so `/page/7` does not also catch `/page/70`.
 */
function citedUrls(example: string, urls: Set<string>): Set<string> {
  const cited = new Set<string>();
  for (const raw of example.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? []) {
    const url = raw.replace(/&amp;/g, '&');
    if (urls.has(url)) cited.add(url);
  }
  return cited;
}

type SiteReach = NonNullable<AnalysisDetail['siteReach']>;

/**
 * Pages one example stands for: the page count its site-wide entry recorded (`siteReach.pages`),
 * else one page. A checkpoint written before counts were recorded falls back to the whole reach
 * when it has one example, else to the pages the example links to.
 */
function examplePages(reach: SiteReach | undefined, index: number, example: string): number {
  if (!reach || index < 0) return 1;
  const recorded = reach.pages?.[index];
  if (typeof recorded === 'number' && recorded > 0) return recorded;
  if (reach.examples.length === 1) return Math.max(1, reach.count);
  return Math.max(1, new Set(example.match(/href="[^"]+"/g) ?? []).size);
}

/**
 * A multi-page example without the pages in `drop`: their list items (or bare links) are taken
 * out and its page count `from` becomes `to` — in "N page(s)", "N of M pages" (M drops too) and
 * a "showing K of N" note. A link list left with only "and N more" reads "N pages".
 */
function exampleWithoutPages(example: string, drop: Set<string>, from: number, to: number): string {
  const cites = (fragment: string) => citedUrls(fragment, drop).size > 0;
  const removedPages = from - to;
  let listedRemoved = 0;
  let text = example.replace(/<li\b[^>]*>[\s\S]*?<\/li>/gi, (item) => {
    if (!cites(item)) return item;
    listedRemoved++;
    return '';
  });
  if (listedRemoved === 0) {
    text = text.replace(/,?\s*<a\b[^>]*>[\s\S]*?<\/a>/gi, (anchor) => {
      if (!cites(anchor)) return anchor;
      listedRemoved++;
      return '';
    });
    // The first link of a list leaves its separator behind: "pages: , <a…" → "pages: <a…".
    text = text.replace(/:\s*,\s*/g, ': ');
    // The only link shown went: "Pages: and 13 more." → "Pages: 13 pages."; "Pages: ." goes.
    text = text.replace(/:\s*and (\d+) more\b/g, ': $1 pages');
    text = text.replace(/\s*\b[A-Z][\w ]*:\s*\.(?=\s|$)/g, '');
  }
  text = text.replace(/showing (\d+) of (\d+)/, (whole, shown: string, total: string) =>
    Number(total) === from ? `showing ${Math.max(0, Number(shown) - listedRemoved)} of ${to}` : whole,
  );
  // "N of M pages": both drop (the defective pages are no longer counted on either side).
  const ofTotal = new RegExp(`\\b${from} of (\\d+)(?= (?:crawled |analysed |indexable )?(?:page|URL))`);
  if (ofTotal.test(text)) {
    return text.replace(ofTotal, (_whole, total: string) => `${to} of ${Math.max(to, Number(total) - removedPages)}`);
  }
  return text.replace(new RegExp(`\\b${from}(?= (?:indexable )?(?:page|URL))`), String(to));
}

/**
 * Per-page findings that describe one site-level fact: a response header or server setting, the
 * site's PWA setup, cookies, or a form/footer/script shared by every page through the template.
 */
const SITE_LEVEL_FINDINGS: (string | RegExp)[] = [
  'Missing Permissions-Policy header',
  'Missing cross-origin isolation headers',
  'External scripts missing Subresource Integrity (SRI)',
  'No web app manifest',
  'No service worker detected',
  'No theme-color meta tag',
  'No Apple touch icon',
  'App not installable',
  'Cookies with excessive lifespan',
  'Multiple tracking cookies set before consent',
  'Tracking cookies without consent banner',
  'Multiple analytics providers',
  'No privacy policy link found',
  'Form inputs missing autocomplete attribute',
  'Radio/checkbox group without fieldset',
  'Render-blocking third-party scripts',
  'Large amount of unused code',
  'High percentage of unused CSS',
  'Link equity concentrated to few domains',
  'Web fonts not preloaded',
  /^(LocalBusiness|Organization|WebSite|WebPage) missing (recommended|required) field/,
  /^Missing .* header$/,
];

export function isSiteLevelFinding(key: string): boolean {
  return SITE_LEVEL_FINDINGS.some((k) => (typeof k === 'string' ? k === key : k.test(key)));
}

export interface AnalysisState {
  overall: Set<string>;
  details: Record<string, AnalysisDetail>;
  bySeverity: Record<string, string[]>;
  summary: {
    totalIssues: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    [key: string]: number;
  };
}

export interface SerializedAnalysis {
  overall?: string[];
  details?: Record<string, AnalysisDetail>;
  bySeverity?: Record<string, string[]>;
  summary?: AnalysisState['summary'];
}

class ErrorAggregator {
  #analysis: AnalysisState;

  /**
   * Create a new ErrorAggregator
   * @param existingAnalysis - Optional existing analysis data (for resume)
   */
  constructor(existingAnalysis: SerializedAnalysis | null = null) {
    if (existingAnalysis) {
      // Resume from existing data
      // Restore details with proper truncation state
      const restoredDetails: Record<string, AnalysisDetail> = {};
      const MAX_EXAMPLES = CRAWL_SETTINGS.MAX_EXAMPLES_PER_ISSUE;

      for (const [key, detail] of Object.entries(existingAnalysis.details ?? {}) as [string, AnalysisDetail][]) {
        restoredDetails[key] = {
          severity: detail.severity,
          count: detail.count || 0,
          examples: Array.isArray(detail.examples) ? detail.examples.slice(0, MAX_EXAMPLES) : [],
          // Restore truncated flag, or set it if examples are at limit
          truncated: detail.truncated ?? (Array.isArray(detail.examples) && detail.examples.length >= MAX_EXAMPLES),
          ...(isFindingKind(detail.kind) ? { kind: detail.kind } : {}),
          ...(detail.siteReach && typeof detail.siteReach.count === 'number'
            ? {
                siteReach: {
                  count: detail.siteReach.count,
                  examples: [...(detail.siteReach.examples ?? [])],
                  ...(Array.isArray(detail.siteReach.pages) ? { pages: [...detail.siteReach.pages] } : {}),
                },
              }
            : {}),
        };
      }

      this.#analysis = {
        overall: new Set(existingAnalysis.overall ?? []),
        details: restoredDetails,
        bySeverity: existingAnalysis.bySeverity ?? {
          critical: [],
          high: [],
          medium: [],
          low: [],
        },
        summary: existingAnalysis.summary ?? {
          totalIssues: 0,
          criticalCount: 0,
          highCount: 0,
          mediumCount: 0,
          lowCount: 0,
        },
      };
    } else {
      // Fresh start
      this.#analysis = {
        overall: new Set(),
        details: {},
        bySeverity: {
          critical: [],
          high: [],
          medium: [],
          low: [],
        },
        summary: {
          totalIssues: 0,
          criticalCount: 0,
          highCount: 0,
          mediumCount: 0,
          lowCount: 0,
        },
      };
    }
  }

  /**
   * A deep copy of the findings as they are now, in the form the constructor restores. Taken
   * just before the site-wide checks, it is kept with the checkpoint so a resumed run can start
   * its site-wide pass from the crawl's findings alone (`ProgressManager.loadProgress`).
   */
  snapshot(): SerializedAnalysis {
    return JSON.parse(JSON.stringify(this.getData())) as SerializedAnalysis;
  }

  /**
   * Take out what earlier site-wide entries with a page count added (reach and example
   * texts), before the site-wide checks run again on a resumed run, so their reach is not
   * counted twice. A finding left with nothing is removed. Only for a checkpoint written before
   * the crawl's findings were kept on their own (`snapshot`): entries without a page count
   * cannot be taken out this way.
   */
  clearSiteWideReach(): void {
    for (const [key, d] of Object.entries(this.#analysis.details)) {
      const r = d.siteReach;
      if (!r) continue;
      d.count = Math.max(0, d.count - r.count);
      for (const example of r.examples) {
        const i = d.examples.indexOf(example);
        if (i >= 0) d.examples.splice(i, 1);
      }
      delete d.siteReach;
      if (d.count === 0 && d.examples.length === 0) this.#dropFinding(key, d.severity);
    }
  }

  /**
   * Add an error to the aggregator
   * @param {string} generalError - General error message (category)
   * @param {string|null} detailedError - Specific error details
   * @param {string} severity - Error severity (critical, high, medium, low)
   * @param kind - Stable finding kind; the first one seen for a message is kept
   * @param pages - Pages this one entry stands for (a site-wide finding about
   *   "N page(s)"); counted instead of 1. Ignored unless a positive whole number.
   * @param pagesOverlap - The entry's pages may be counted by other entries of the
   *   same title: the count becomes max(count, pages) instead of count + pages.
   */
  addError(
    generalError: string,
    detailedError: string | null,
    severity: SeverityLevel | string = SEVERITY.MEDIUM,
    kind?: FindingKind,
    pages?: number,
    pagesOverlap?: boolean,
  ) {
    // Skip empty general errors
    if (!generalError?.trim()) {
      return;
    }

    // Add to overall set
    this.#analysis.overall.add(generalError);

    // Add details with severity
    // Use constants for limits to prevent memory explosion on large sites
    const MAX_EXAMPLES = CRAWL_SETTINGS.MAX_EXAMPLES_PER_ISSUE;
    const MAX_COUNT = CRAWL_SETTINGS.MAX_TOTAL_ISSUE_COUNT;

    if (detailedError) {
      if (!this.#analysis.details[generalError]) {
        this.#analysis.details[generalError] = {
          severity: severity as SeverityLevel,
          count: 0,
          examples: [],
          truncated: false, // Track if examples were truncated
        };
      }

      const details = this.#analysis.details[generalError];
      if (kind && !details.kind) details.kind = kind;

      // Only store up to MAX_EXAMPLES to save memory. Once at the cap, keep the
      // WORST examples (highest embedded metric — request count, unused-code
      // size, …) so the report's affected-pages sample leads with the most
      // severe pages instead of an arbitrary alphabetical slice. Ties (and
      // metric-less bare-URL examples) fall back to a lexicographic order, which
      // is stable regardless of the non-deterministic concurrent
      // crawl-completion order pages arrive in — so the retained sample, and
      // thus the report, is identical run to run.
      let stored = false;
      if (details.examples.length < MAX_EXAMPLES) {
        details.examples.push(detailedError);
        stored = true;
      } else {
        details.truncated = true; // Mark that we've hit the limit (starts false, so not ??=)
        // Find the least-severe example currently retained (ranks last
        // worst-first), then evict it in favour of the newcomer when the
        // newcomer is worse.
        let leastIdx = 0;
        for (let i = 1; i < details.examples.length; i++) {
          if (compareExamplesWorstFirst(details.examples[i], details.examples[leastIdx]) > 0) leastIdx = i;
        }
        if (compareExamplesWorstFirst(detailedError, details.examples[leastIdx]) < 0) {
          details.examples[leastIdx] = detailedError;
          stored = true;
        }
      }

      // Always increment count to track total occurrences accurately
      // Note: count may exceed examples.length when truncated is true
      // Safety limit on count to prevent unbounded growth (but much higher than examples)
      // `pages` adds that many pages instead of 1. With `pagesOverlap` the entry restates
      // pages other entries of the same title may already count (a site-wide summary of
      // per-page findings, or two validators about the same pages): the count becomes the
      // larger of the two, whichever order the entries arrive in.
      const withPages = pages !== undefined && Number.isInteger(pages) && pages > 0;
      const reach = withPages ? pages : 1;
      const add = pagesOverlap ? Math.max(0, reach - details.count) : reach;
      const before = details.count;
      if (details.count < MAX_COUNT) {
        details.count = Math.min(MAX_COUNT, details.count + add);
      } else {
        details.countTruncated ??= true; // Mark that count also hit limit
      }
      if (withPages) {
        // What this entry added, so a resumed run can take it out (`clearSiteWideReach`).
        // Only an example actually kept is recorded.
        details.siteReach ??= { count: 0, examples: [], pages: [] };
        details.siteReach.count += details.count - before;
        if (stored) {
          // Kept per example so the defective-page cleanup knows how many pages each stands for.
          const recorded = (details.siteReach.pages ??= details.siteReach.examples.map(() => 0));
          details.siteReach.examples.push(detailedError);
          recorded.push(pages);
        }
      }
    }

    // Ensure the specific severity level array exists
    if (!this.#analysis.bySeverity[severity]) {
      this.#analysis.bySeverity[severity] = [];
    }

    // Track by severity (unique issues only)
    const issueKey = `${generalError} [${severity}]`;
    if (!this.#analysis.bySeverity[severity].includes(issueKey)) {
      this.#analysis.bySeverity[severity].push(issueKey);

      // Update summary counts
      this.#analysis.summary.totalIssues++;
      this.#analysis.summary[`${severity}Count`]++;
    }
  }

  /**
   * Take the pages in `urls` out of every finding whose key does NOT satisfy
   * `keepKey`. Used after broken-pagination / soft-404 detection so phantom pages
   * (already flagged for deletion) stop inflating the counts of unrelated
   * findings — adding a canonical/alt/etc. to a page that should not exist is
   * never the fix.
   *
   * A per-page example citing such a page is removed and counts one page. A
   * site-wide example that stands for several pages (`siteReach.pages`) loses only
   * those pages: their list items go, its page count drops by them, and it is
   * removed only when no page is left. The finding's count drops by the pages
   * taken out (a site-wide example's page that a removed per-page example of the
   * finding already counted counts once), floored at one
   * while any example is left. A finding left with no examples is dropped
   * (severity tally adjusted) unless its examples were truncated — then other
   * occurrences remain that no example shows.
   *
   * @returns the number of examples removed or rewritten across all findings.
   */
  suppressExamplesByUrl(urls: Set<string>, keepKey: (key: string) => boolean = () => false): number {
    if (urls.size === 0) return 0;
    let touchedTotal = 0;
    for (const [key, detail] of Object.entries(this.#analysis.details)) {
      if (keepKey(key)) continue;
      if (!Array.isArray(detail.examples) || detail.examples.length === 0) continue;
      const reach = detail.siteReach;
      const kept: string[] = [];
      // Each removed per-page example is one page; a site-wide example's pages are counted after
      // the loop, without those a removed per-page example of the finding already counted.
      let removedPages = 0;
      let touched = 0;
      const perPageUrls = new Set<string>();
      const siteWideTaken: Array<{ taken: number; cited: Set<string> }> = [];
      for (const example of detail.examples) {
        const cited = citedUrls(example, urls);
        if (cited.size === 0) {
          kept.push(example);
          continue;
        }
        touched++;
        const index = reach ? reach.examples.indexOf(example) : -1;
        const stood = examplePages(reach, index, example);
        const left = stood > 1 ? stood - cited.size : 0;
        const taken = stood - Math.max(0, left);
        if (index >= 0) siteWideTaken.push({ taken, cited });
        else {
          removedPages += 1;
          for (const url of cited) perPageUrls.add(url);
        }
        if (left > 0) {
          const rewritten = exampleWithoutPages(example, cited, stood, left);
          kept.push(rewritten);
          if (reach && index >= 0) {
            reach.examples[index] = rewritten;
            if (reach.pages) reach.pages[index] = left;
          }
        } else if (reach && index >= 0) {
          reach.examples.splice(index, 1);
          reach.pages?.splice(index, 1);
        }
        // Keep the site-wide record in step, so a resumed run takes out only what is left.
        if (reach && index >= 0) reach.count = Math.max(0, reach.count - taken);
      }
      if (touched === 0) continue;
      for (const { taken, cited } of siteWideTaken) {
        const repeated = [...cited].filter((url) => perPageUrls.has(url)).length;
        removedPages += Math.max(0, taken - repeated);
      }
      touchedTotal += touched;
      detail.examples = kept;
      // Kept examples can name the same pages (a per-page example and its site-wide
      // restatement), so the floor is one page while any example is left, not one per example.
      detail.count = Math.max((detail.count ?? kept.length) - removedPages, kept.length ? 1 : 0);
      if (kept.length === 0 && (detail.count === 0 || !detail.truncated)) this.#dropFinding(key, detail.severity);
    }
    return touchedTotal;
  }

  /**
   * Collapse per-page restatements of one site-level fact into a single site-wide entry. Applies
   * to the keys in `SITE_LEVEL_FINDINGS` that hit at least half of the crawled pages (min 5):
   * the per-page examples are replaced by one line saying how many pages share it, plus one
   * sample page. `count` keeps the affected-page number.
   *
   * @returns the keys that were collapsed.
   */
  collapseSiteLevelFindings(totalPages: number): string[] {
    const collapsed: string[] = [];
    if (totalPages <= 0) return collapsed;
    for (const [key, detail] of Object.entries(this.#analysis.details)) {
      if (!isSiteLevelFinding(key)) continue;
      // a site-wide validator can report the same title as the per-page analyzer (one more row than pages)
      if (detail.count > totalPages) detail.count = totalPages;
      const pages = Math.min(detail.count || detail.examples?.length || 0, totalPages);
      if (pages < Math.max(5, totalPages / 2)) continue;
      const sample = [...(detail.examples ?? [])].sort(compareExamplesWorstFirst)[0];
      detail.examples = [
        `Site-wide: ${pages} of ${totalPages} crawled pages — one shared template, header or setting, so one fix covers every page.`,
        ...(sample ? [sample] : []),
      ];
      detail.truncated = false;
      detail.siteWide = { pages, totalPages };
      // The examples and count were rewritten: the site-wide entries' record no longer matches.
      delete detail.siteReach;
      collapsed.push(key);
    }
    return collapsed;
  }

  /**
   * Remove a finding entirely and keep the severity bookkeeping consistent.
   */
  #dropFinding(key: string, severity: SeverityLevel) {
    delete this.#analysis.details[key];
    this.#analysis.overall.delete(key);
    const arr = this.#analysis.bySeverity[severity];
    if (!arr) return;
    const idx = arr.indexOf(`${key} [${severity}]`);
    if (idx === -1) return;
    arr.splice(idx, 1);
    this.#analysis.summary.totalIssues = Math.max(0, this.#analysis.summary.totalIssues - 1);
    const countKey = `${severity}Count`;
    this.#analysis.summary[countKey] = Math.max(0, (this.#analysis.summary[countKey] ?? 0) - 1);
  }

  /**
   * Get the analysis data for serialization
   * @returns {Object} Analysis data with overall converted to array
   */
  getData() {
    // Sort each finding's retained examples worst-first (highest embedded
    // metric leads) at the serialization choke point, so every consumer of
    // analysis.details — the curated report, quick-win scoring, and the legacy
    // HTML report's CSV export — emits affected pages most-severe-first instead
    // of in the non-deterministic concurrent crawl-completion order they were
    // collected in. The comparator's lexicographic tiebreak keeps it stable.
    for (const detail of Object.values(this.#analysis.details)) {
      if (Array.isArray(detail.examples)) detail.examples.sort(compareExamplesWorstFirst);
    }
    return {
      overall: Array.from(this.#analysis.overall),
      details: this.#analysis.details,
      bySeverity: this.#analysis.bySeverity,
      summary: this.#analysis.summary,
    };
  }

  /**
   * Get raw analysis object (for direct access)
   * @returns {Object} Raw analysis object with Set
   */
  getRawData() {
    return this.#analysis;
  }

  /**
   * Get summary statistics
   * @returns {Object} Summary with issue counts by severity
   */
  getSummary() {
    return { ...this.#analysis.summary };
  }

  /**
   * Get all issues of a specific severity
   * @param {string} severity - Severity level
   * @returns {Array} List of issues
   */
  getIssuesBySeverity(severity: string) {
    return this.#analysis.bySeverity[severity] || [];
  }

  /**
   * Get the total number of unique issues
   * @returns {number} Total unique issues
   */
  getTotalIssues() {
    return this.#analysis.summary.totalIssues;
  }

  /**
   * Check if there are any critical issues
   * @returns {boolean} True if critical issues exist
   */
  hasCriticalIssues() {
    return this.#analysis.summary.criticalCount > 0;
  }
}

export { ErrorAggregator };
