import { FAILURE_CATEGORIES } from '../crawler/resilience';
import { pageStatus } from './page-status';

export interface PageCounts {
  /** Pages the crawl loaded (have a page record), error responses included; redirects and files excluded. */
  crawled: number;
  /** Stored pages with a proven 200 status. */
  successful: number;
  /** Stored pages with any other (or no) status. Always crawled - successful. */
  withErrors: number;
  /** Distinct URLs that never loaded (load failures with no page record). */
  failedToLoad: number;
  /** Records of a URL that is not a page: a redirect source, or a non-HTML file (image, PDF). */
  redirectsOrFiles: number;
}

type StoredPage =
  | { status?: unknown; statusCode?: unknown; redirectOnly?: boolean; nonHtml?: boolean; foundIn?: unknown }
  | null
  | undefined;

/**
 * Single definition of the page counts shown in every report. Derived from
 * per-URL data only (never the running counters), so audits whose counters were
 * inflated by per-attempt counting still add up.
 */
export function computePageCounts(
  pages: Record<string, StoredPage> | null | undefined,
  byError: Record<string, unknown> | null | undefined,
): PageCounts {
  const pageMap = pages ?? {};
  // Redirect-source stubs and non-HTML files are records of a URL, not crawled pages: the
  // redirect target is crawled (and counted) under its own URL.
  const urls = Object.keys(pageMap).filter((u) => !pageMap[u]?.redirectOnly && !pageMap[u]?.nonHtml);
  let successful = 0;
  for (const url of urls) {
    const page = pageMap[url];
    const code = Number(pageStatus(page));
    if (code === 200) successful++;
  }

  const stored = new Set(Object.keys(pageMap));
  const failed = new Set<string>();
  const errors = byError ?? {};
  for (const category of FAILURE_CATEGORIES) {
    const list = errors[category];
    if (!Array.isArray(list)) continue;
    for (const url of list) {
      if (typeof url === 'string' && !stored.has(url)) failed.add(url);
    }
  }

  return {
    crawled: urls.length,
    successful,
    withErrors: urls.length - successful,
    failedToLoad: failed.size,
    redirectsOrFiles: stored.size - urls.length,
  };
}

/**
 * The page counts as one line, the same wording in every report:
 * "469 pages loaded, 86 with errors, 65 redirects/files". "With errors" covers
 * error responses and URLs that never loaded; zero parts after the first are
 * left out.
 */
export function pageCountsLine(counts: PageCounts): string {
  const errors = counts.withErrors + counts.failedToLoad;
  const parts = [`${counts.successful} ${counts.successful === 1 ? 'page' : 'pages'} loaded`];
  if (errors > 0) parts.push(`${errors} with errors`);
  if (counts.redirectsOrFiles > 0) parts.push(`${counts.redirectsOrFiles} redirects/files`);
  return parts.join(', ');
}

/**
 * Sitemap URLs that loaded as a page (a 200 page record under that URL). Read
 * from the sitemap URL list when the run stored it, else from the pages the
 * crawl found in the sitemap. A sitemap URL that redirects or returns an error
 * did not load.
 */
export function sitemapUrlsLoaded(
  sitemapUrls: Record<string, unknown> | null | undefined,
  pages: Record<string, StoredPage> | null | undefined,
): number {
  const pageMap = pages ?? {};
  const ok = (p: StoredPage) => !!p && !p.redirectOnly && !p.nonHtml && Number(pageStatus(p)) === 200;
  const listed = Object.keys(sitemapUrls ?? {});
  if (listed.length > 0) return listed.filter((u) => ok(pageMap[u])).length;
  return Object.values(pageMap).filter((p) => p?.foundIn === 'sitemap' && ok(p)).length;
}
