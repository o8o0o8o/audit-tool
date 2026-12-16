/**
 * The page cap of a full audit: the crawl stops after `DEFAULT_PAGE_CAP` page loads unless
 * `--max-pages` says otherwise. When the site has more pages than the cap, the pages are not taken
 * in sitemap order but spread over the site's templates, so the run sees as many kinds of page as
 * it can. The sitemap URLs left out are kept in `HELD_SITEMAP_FILE`, and
 * `--proceed --max-pages=<more>` continues the same run with them.
 */
import { languagePrefix, pathSegments, templateKey } from '../leads/page-selector';
import { normalizeUrlForComparison } from '../utils';

export const DEFAULT_PAGE_CAP = 5000;

/** Sitemap entries the cap left out, by URL; read back by a `--proceed` run. */
export const HELD_SITEMAP_FILE = 'sitemap-held.json.gz';

/** Recorded in the run's metadata only when the cap stopped the crawl. */
export interface PageCapInfo {
  cap: number;
  pagesLoaded: number;
  /** Sitemap URLs after `--exclude` / `--limit`, before the cap. */
  sitemapUrls: number | null;
  /** Sitemap URLs not loaded because of the cap. */
  sitemapHeld: number;
}

/** `--max-pages`: absent → the default, 0 → no cap. Lead scans and single-page audits have their own limits. */
export function resolvePageCap(maxPages: number | null | undefined, lead: boolean, singlePage: boolean): number | null {
  if (lead || singlePage) return null;
  if (maxPages === 0) return null;
  return maxPages && maxPages > 0 ? Math.floor(maxPages) : DEFAULT_PAGE_CAP;
}

/**
 * Page loads a full audit may make: `--limit=N` allows N sitemap pages and N found through links,
 * and the cap bounds the total.
 */
export function fullAuditPageBudget(limit: number | null | undefined, cap: number | null): number | null {
  const fromLimit = limit ? limit * 2 : null;
  if (fromLimit && cap) return Math.min(fromLimit, cap);
  return fromLimit ?? cap;
}

/** Of a capped run, the loads given to sitemap pages; the rest is for pages found only through links. */
export function sitemapShare(cap: number): number {
  return Math.max(1, Math.floor(cap * 0.9));
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Inside one template: the language and the section under it (`/de/blog/2024/x` → `de|2024`). */
function sectionKey(url: string): string {
  try {
    const { pathname } = new URL(url);
    const segments = pathSegments(pathname);
    return `${languagePrefix(pathname) ?? ''}|${segments.length >= 3 ? segments[1].toLowerCase() : ''}`;
  } catch {
    return '|';
  }
}

const byHash = (a: string, b: string) => hash(a) - hash(b) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * All `urls`, most useful first: one page of every template, then a second of every template, and
 * so on; inside a template the pages alternate between its languages and sections. The order
 * depends only on the set of URLs, so the first N of a larger N are the same pages: a continued run
 * adds pages and never swaps them. `seen` counts pages already loaded per template (they go later).
 */
export function orderForCoverage(
  urls: Iterable<string>,
  opts: { home?: string | null; seen?: Map<string, number> } = {},
): string[] {
  const templates = new Map<string, Map<string, string[]>>();
  for (const url of new Set(urls)) {
    const template = templateKey(url) ?? '?';
    const sections = templates.get(template) ?? new Map<string, string[]>();
    templates.set(template, sections);
    const section = sectionKey(url);
    const list = sections.get(section) ?? [];
    sections.set(section, list);
    list.push(url);
  }
  const ranked: Array<{ url: string; rank: number }> = [];
  for (const [template, sections] of templates) {
    const lists = [...sections.keys()].sort(byHash).map((k) => sections.get(k)!.sort(byHash));
    let rank = opts.seen?.get(template) ?? 0;
    for (let round = 0, left = true; left; round++) {
      left = false;
      for (const list of lists) {
        if (round >= list.length) continue;
        ranked.push({ url: list[round], rank: rank++ });
        left = true;
      }
    }
  }
  const homeKey = opts.home ? opts.home.replace(/\/+$/, '') : null;
  const isHome = (u: string) => homeKey !== null && u.replace(/\/+$/, '') === homeKey;
  ranked.sort((a, b) => Number(isHome(b.url)) - Number(isHome(a.url)) || a.rank - b.rank || byHash(a.url, b.url));
  return ranked.map((r) => r.url);
}

/** Pages already loaded, counted per template. */
export function templateCounts(urls: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const url of urls) {
    const t = templateKey(url) ?? '?';
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return counts;
}

/**
 * Adds to `pageData.urlsLeftUnloaded` the distinct `urls` not loaded yet and not masked; returns
 * what it added.
 */
export function recordUrlsLeft(
  pageData: { processedPages: Iterable<string>; urlsLeftUnloaded?: number },
  urls: Iterable<string>,
  isMasked: (url: string) => boolean,
): number {
  const processed = new Set(pageData.processedPages);
  let left = 0;
  for (const url of new Set(urls)) {
    if (!processed.has(url) && !isMasked(url)) left++;
  }
  pageData.urlsLeftUnloaded = (pageData.urlsLeftUnloaded ?? 0) + left;
  return left;
}

/**
 * True when the crawl has used its page budget; the queued URLs it will not load are then recorded.
 * `navigationsLeft` is a lead scan's `NavigationBudget.remaining`: page loads it may still start.
 */
export function stopAtPageBudget(
  pageData: { processedPages: Set<string>; urlsLeftUnloaded?: number },
  queuedRest: string[],
  maxPages: number | null | undefined,
  isMasked: (url: string) => boolean,
  navigationsLeft: number = Infinity,
): boolean {
  if (!maxPages || (pageData.processedPages.size < maxPages && navigationsLeft > 0)) return false;
  recordUrlsLeft(pageData, queuedRest, isMasked);
  return true;
}

/** True when the crawl was asked to stop; the queued URLs it will not load are then recorded. */
export function stopOnAbort(
  pageData: { processedPages: Set<string>; urlsLeftUnloaded?: number },
  queuedRest: string[],
  aborted: boolean,
  isMasked: (url: string) => boolean,
): boolean {
  if (!aborted) return false;
  recordUrlsLeft(pageData, queuedRest, isMasked);
  return true;
}

/** The URLs found through links that the second pass loads, and those `--limit` cut. */
export function discoveryPassUrls(
  collected: Set<string>,
  opts: { limit?: number | null; coverageOrder?: boolean; processed: Iterable<string> },
): { toCrawl: string[]; cutByLimit: string[] } {
  if (opts.limit) {
    const all = Array.from(collected);
    return { toCrawl: all.slice(0, opts.limit), cutByLimit: all.slice(opts.limit) };
  }
  const toCrawl = opts.coverageOrder
    ? orderForCoverage(collected, { seen: templateCounts(opts.processed) })
    : Array.from(collected);
  return { toCrawl, cutByLimit: [] };
}

/**
 * A resumed run cannot find again the links on pages loaded before the restart (they are skipped),
 * so a checkpoint saved before its crawl finished leaves the run with an unknown rest.
 */
export function resumeLosesFrontier(checkpoint: { restoredPages: number; crawlFinished: boolean }): boolean {
  return checkpoint.restoredPages > 0 && !checkpoint.crawlFinished;
}

/**
 * Only part of the site was loaded, so no page may be called orphaned or unreachable. Loading
 * exactly the page budget with nothing left queued is a full crawl. A sitemap that could not be
 * read (`sitemapIncomplete`) leaves its pages unloaded too.
 */
export function isPartialCrawl(crawl: {
  lead: boolean;
  sitemapUrlsHeld: number;
  urlsLeftUnloaded: number;
  frontierLost: boolean;
  sitemapIncomplete?: boolean;
}): boolean {
  return (
    crawl.lead ||
    crawl.sitemapUrlsHeld > 0 ||
    crawl.urlsLeftUnloaded > 0 ||
    crawl.frontierLost ||
    crawl.sitemapIncomplete === true
  );
}

/**
 * Puts the links a resumed run's checkpoint kept (`pageData.linkFrontier`) back into the discovery
 * set, except those the sitemap selection already holds (same canonical key). Returns how many.
 */
export function seedLinkFrontier(
  frontier: Iterable<string>,
  collectedURLs: Set<string>,
  crawlFrontierKeys: Set<string>,
): number {
  let seeded = 0;
  for (const url of frontier) {
    if (typeof url !== 'string') continue;
    const key = normalizeUrlForComparison(url);
    if (crawlFrontierKeys.has(key)) continue;
    crawlFrontierKeys.add(key);
    collectedURLs.add(url);
    seeded++;
  }
  return seeded;
}

/** The links of `linkFrontier` not loaded yet: what a checkpoint keeps for a resumed run. */
export function unloadedLinkFrontier(frontier: Iterable<string>, processed: Iterable<string>): string[];
export function unloadedLinkFrontier(
  frontier: Iterable<string> | undefined,
  processed: Iterable<string>,
): string[] | undefined;
export function unloadedLinkFrontier(
  frontier: Iterable<string> | undefined,
  processed: Iterable<string>,
): string[] | undefined {
  if (!frontier) return undefined;
  const done = processed instanceof Set ? (processed as Set<string>) : new Set(processed);
  return [...frontier].filter((url) => typeof url === 'string' && !done.has(url));
}

/** The error a page load past a lead scan's budget fails with. */
export const NAVIGATION_BUDGET_REACHED = 'Lead scan page budget reached: no further page loads';

/**
 * Every page load a lead scan starts, counted against its cap: a load that fails, a retry, and each
 * wait-and-try-again after HTTP 429 count as much as a load that works (the site served each one).
 * `take()` refuses a load past the cap; the click probes' site search takes from it too. The
 * tag-behaviour probe's loads are made outside it and added to the scan's total in `SEOData`. Without a
 * cap (full audits) it is not used.
 */
export class NavigationBudget {
  #used = 0;
  #state: { pageLoadsStarted?: number } | null = null;
  constructor(readonly cap: number | null) {}
  /**
   * Keeps the count in `state.pageLoadsStarted` (saved with the checkpoint), continuing from what a
   * run before a restart saved there, so `--proceed` does not start with a fresh budget.
   */
  track(state: { pageLoadsStarted?: number }): void {
    this.#used = Math.max(this.#used, state.pageLoadsStarted ?? 0);
    state.pageLoadsStarted = this.#used;
    this.#state = state;
  }
  /** Page loads started by the crawl, within the cap. */
  get used(): number {
    return this.#used;
  }
  get remaining(): number {
    return this.cap === null ? Infinity : Math.max(0, this.cap - this.#used);
  }
  /** Counts one load; false (nothing counted) once the cap is used up. */
  take(): boolean {
    if (this.remaining <= 0) return false;
    this.#used++;
    if (this.#state) this.#state.pageLoadsStarted = this.#used;
    return true;
  }
}
