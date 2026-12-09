import { SEVERITY } from '../../constants';
import { formatUrlList, escapeHtml, truncateText, normalizeUrlForComparison, basePathForComparison } from '../../utils';
import type { Issue, PageInfo, SeverityLevel } from '../../types';
import { canonicalPointsElsewhere, isNoindex, languageVersionGroups } from './crawl-graph-checks';

/**
 * Why a page is left out of the duplicate title/description comparison, or null
 * when it is compared. Such pages are expected to share a title with the page
 * that ranks: search engines index only that one.
 */
export function duplicateExclusionReason(url: string, page: PageInfo): string | null {
  // A redirect source (`/x` → `/x/`, old path → new path) holds the
  // destination's title; the redirect is its own per-page finding.
  if (page.hasRedirects) return 'redirect';
  if (isNoindex(page)) return 'noindex';
  if (canonicalPointsElsewhere(page, url)) return 'canonicalised';
  // Page 2, 3… of a list (/page/N, ?page=N, ?paged=N, -page-N) repeat the list's title
  // by design. `?p=N` and `/p/N` are left out: they are WordPress post URLs and product
  // ids far more often than page numbers, and those pages must still be compared.
  if (listPageNumber(url) > 1) return 'paginated';
  return null;
}

// The number must end its path segment or parameter: "/landing-page-2025-checklist" is a slug.
const LIST_PAGE = [
  /[?&]page=(\d+)(?:&|#|$)/i,
  /[?&]paged=(\d+)(?:&|#|$)/i,
  /\/page\/(\d+)\/?(?:[?#]|$)/i,
  /-page-(\d+)\/?(?:[?#]|$)/i,
  /_page_(\d+)\/?(?:[?#]|$)/i,
];

/** The page number of a list page (2 for `/blog/page/2`), or 0 when the URL is not one. */
function listPageNumber(url: string): number {
  for (const rx of LIST_PAGE) {
    const m = rx.exec(url);
    if (m) return Number(m[1]);
  }
  return 0;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Site-wide Duplicate Checker
 * Analyzes all pages to detect duplicate titles and meta descriptions.
 */
class DuplicateChecker {
  /**
   * Check for duplicate titles and descriptions across all pages.
   *
   * @param {Object} allPages - Object containing all page data { url: pageData }
   * @returns {Object} { duplicateTitles: Map, duplicateDescriptions: Map, issues: [] }
   */
  static checkDuplicates(allPages: Record<string, PageInfo>) {
    console.log('\nChecking for duplicate titles and descriptions...');

    const titleMap: Record<string, string[]> = {}; // title -> array of URLs
    const descriptionMap: Record<string, string[]> = {}; // description -> array of URLs
    const issues: Issue[] = [];
    // Per-value sets of already-counted URLs (normalized), so a page that the
    // crawl reached under both its slash and no-slash form — `/x` and `/x/`,
    // when NEITHER redirects (both serve 200) — is counted once. Without this,
    // a single page (e.g. the homepage `https://site.com` vs `https://site.com/`)
    // is reported as a "duplicate title" of itself: a false positive that also
    // inflates every duplicate finding's occurrence count.
    // Language versions (pages that list each other as hreflang alternates)
    // count as one page, so a title kept in English on /de/ is not a duplicate.
    const titleSeen: Record<string, Set<string>> = {};
    const descriptionSeen: Record<string, Set<string>> = {};
    const languageGroupOf = languageVersionGroups(allPages);

    // Build maps of titles and descriptions. URLs in a fixed order: pages are stored in the
    // order concurrent loads finish, and the first version of a language group stands for it.
    for (const url of Object.keys(allPages).sort(byCodePoint)) {
      const page = allPages[url];
      if (duplicateExclusionReason(url, page)) continue;

      const normUrl = languageGroupOf(normalizeUrlForComparison(url));

      // Track titles (skip empty ones as they're already reported)
      if (page.title?.trim()) {
        const title = page.title.trim();
        const seen = (titleSeen[title] ??= new Set());
        if (!seen.has(normUrl)) {
          seen.add(normUrl);
          (titleMap[title] ??= []).push(url);
        }
      }

      // Track descriptions (skip empty ones as they're already reported)
      if (page.description?.trim()) {
        const description = page.description.trim();
        const seen = (descriptionSeen[description] ??= new Set());
        if (!seen.has(normUrl)) {
          seen.add(normUrl);
          (descriptionMap[description] ??= []).push(url);
        }
      }
    }

    // Find and report duplicate titles. Genuine cross-page duplicates and
    // same-page parameterized variants get distinct findings (see emitDuplicateIssues).
    const duplicateTitles = new Map<string, string[]>();
    const duplicateTitleCount = DuplicateChecker.emitDuplicateIssues(titleMap, duplicateTitles, issues, {
      noun: 'title',
      crossPathMessage: 'Duplicate page titles found',
      // The title is a ranking and click signal, and two indexable pages with
      // one title compete for the same query; Google may rewrite either.
      crossPathSeverity: SEVERITY.MEDIUM,
      paramMessage: 'Parameterized URLs share a title',
      format: (title) => escapeHtml(title),
    });

    // Find and report duplicate descriptions (same split as titles).
    const duplicateDescriptions = new Map<string, string[]>();
    const duplicateDescriptionCount = DuplicateChecker.emitDuplicateIssues(
      descriptionMap,
      duplicateDescriptions,
      issues,
      {
        noun: 'description',
        crossPathMessage: 'Duplicate meta descriptions found',
        // The description is not a ranking signal: Google writes its own snippet
        // when it is not useful, so a shared one costs only snippet quality.
        crossPathSeverity: SEVERITY.LOW,
        paramMessage: 'Parameterized URLs share a description',
        format: (description) => escapeHtml(truncateText(description, 100)),
      },
    );

    if (duplicateTitleCount > 0) {
      console.log(`Found ${duplicateTitleCount} duplicate titles`);
    }
    if (duplicateDescriptionCount > 0) {
      console.log(`Found ${duplicateDescriptionCount} duplicate descriptions`);
    }
    if (duplicateTitleCount === 0 && duplicateDescriptionCount === 0) {
      console.log('No duplicate titles or descriptions found');
    }

    return {
      duplicateTitles,
      duplicateDescriptions,
      issues,
    };
  }

  /**
   * Partition the URLs that share one title/description value into:
   *  - `paramGroups`: clusters of ≥2 URLs that collapse to a single base path
   *    (the same page seen through different query strings — faceted/sort/
   *    pagination params). Their SEO remedy is canonicalize-to-base or noindex,
   *    NOT a unique title.
   *  - `crossPathReps`: one representative URL per distinct base path. When ≥2
   *    distinct base paths share the value, those are GENUINE cross-page
   *    duplicates (two different pages with the same title).
   *
   * A single value can yield both (e.g. `/a`, `/a?x=1`, `/b` → param group
   * [`/a`, `/a?x=1`] plus cross-path reps [`/a`, `/b`]).
   */
  private static partitionByBasePath(urls: string[]): {
    paramGroups: string[][];
    crossPathReps: string[];
  } {
    const byBase = new Map<string, string[]>();
    for (const u of urls) {
      const base = basePathForComparison(u);
      const group = byBase.get(base);
      if (group) group.push(u);
      else byBase.set(base, [u]);
    }
    const paramGroups: string[][] = [];
    const crossPathReps: string[] = [];
    for (const group of byBase.values()) {
      if (group.length > 1) paramGroups.push(group);
      crossPathReps.push(group[0]);
    }
    return { paramGroups, crossPathReps };
  }

  /**
   * Emit duplicate-value findings for one value map (titles or descriptions),
   * splitting genuine cross-page duplicates from same-page parameterized
   * variants so each carries accurate framing and the correct fix. Populates
   * `duplicateMap` with every duplicated value (used downstream for counts).
   * Returns the number of distinct duplicated values.
   */
  private static emitDuplicateIssues(
    valueMap: Record<string, string[]>,
    duplicateMap: Map<string, string[]>,
    issues: Issue[],
    opts: {
      noun: 'title' | 'description';
      crossPathMessage: string;
      crossPathSeverity: SeverityLevel;
      paramMessage: string;
      format: (value: string) => string;
    },
  ): number {
    let count = 0;
    for (const value in valueMap) {
      const urls = valueMap[value];
      if (urls.length <= 1) continue;
      count++;
      duplicateMap.set(value, urls);

      const display = opts.format(value);
      const { paramGroups, crossPathReps } = DuplicateChecker.partitionByBasePath(urls);

      // Genuine cross-page duplicate: ≥2 DISTINCT pages share the value.
      if (crossPathReps.length > 1) {
        issues.push({
          message: opts.crossPathMessage,
          detail: `The ${opts.noun} "${display}" is used on ${crossPathReps.length} pages:<ul>${formatUrlList(crossPathReps)}</ul>`,
          severity: opts.crossPathSeverity,
          pages: crossPathReps.length,
        });
      }

      // Same-page parameterized variants: identical base path, different query
      // string — one page viewed through different filters. Canonicalize/noindex,
      // do not retitle.
      for (const group of paramGroups) {
        const base = basePathForComparison(group[0]);
        issues.push({
          message: opts.paramMessage,
          detail: `The ${opts.noun} "${display}" is shared by ${group.length} parameterized URLs of the same page (<code>${escapeHtml(base)}</code>) — these are one page viewed through different query strings, not separate pages:<ul>${formatUrlList(group)}</ul>`,
          severity: SEVERITY.MEDIUM,
          pages: group.length,
        });
      }
    }
    return count;
  }
}

export { DuplicateChecker };
