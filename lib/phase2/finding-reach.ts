/**
 * What a finding's `count` counts. A per-page finding raised once per page, a
 * site-level fact collapsed to "N of M pages" (`siteWide`), and a site-wide
 * finding reported once for N pages (`Issue.pages`, which the aggregator adds
 * to the count) all count pages. A finding raised several times on one page
 * (one entry per link, per script…) counts occurrences.
 */

interface ReachDetail {
  count?: number;
  examples?: string[];
  truncated?: boolean;
  siteWide?: unknown;
  /** Reach added by site-wide entries with a page count (`Issue.pages`). */
  siteReach?: { count: number };
}

/** The page an example names (its first URL), or null. */
function exampleUrl(example: string): string | null {
  const m = /https?:\/\/[^\s<>"'`]+/.exec(example);
  return m ? m[0].replace(/[.,;:)]+$/, '') : null;
}

/** 'pages' when the finding's count is a number of pages, else 'occurrences'. */
export function countUnit(detail: ReachDetail): 'pages' | 'occurrences' {
  const count = detail.count ?? 0;
  const examples = detail.examples ?? [];
  if (detail.siteWide) return 'pages';
  // Site-wide entries that said how many pages they reach (one per shared title, per
  // keyword…): the count is pages, whatever the number of examples.
  if ((detail.siteReach?.count ?? 0) > 0) return 'pages';
  // Without truncation every raise keeps an example, so a count above the
  // example count means one entry stood for several pages.
  if (!detail.truncated && examples.length <= 1 && count > examples.length) return 'pages';
  const urls = examples.map(exampleUrl);
  if (urls.length > 0 && urls.every(Boolean) && new Set(urls).size === urls.length && count === urls.length) {
    return 'pages';
  }
  return 'occurrences';
}

/** "12 pages" / "1 page" / "40 occurrences" for a finding's count. */
export function countLabel(detail: ReachDetail): string {
  const n = detail.count ?? 0;
  const unit = countUnit(detail);
  const word = unit === 'pages' ? 'page' : 'occurrence';
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
