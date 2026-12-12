import { THRESHOLDS } from '../constants';

/**
 * Facts about the run's sitemap that every report reads the same way: which sitemaps could not
 * be read on our side, and how many URLs the sitemap lists.
 */

/**
 * Why a sitemap could not be read. `timeout`, `network`, `blocked`, `error` and `time-budget`
 * failed on our side (a slow server, a refused request, an exception in the audit, the run's time
 * for reading sitemaps ran out) and are never a finding against the site; `server-error` (5xx)
 * is also reported as a finding.
 */
export type SitemapReadFailureReason = 'timeout' | 'network' | 'blocked' | 'server-error' | 'error' | 'time-budget';

export interface SitemapReadFailure {
  url: string;
  reason: SitemapReadFailureReason;
  status?: number;
}

/** A failure that is the site's own fault and also gets a finding. */
export function isSiteSideSitemapFailure(reason: SitemapReadFailureReason): boolean {
  return reason === 'server-error';
}

/** The sitemaps the run could not read (`sitemaps.unread`), or an empty list. */
export function unreadSitemaps(sitemaps: unknown): SitemapReadFailure[] {
  const list = (sitemaps as { unread?: unknown } | null | undefined)?.unread;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (f): f is SitemapReadFailure =>
      !!f && typeof (f as SitemapReadFailure).url === 'string' && typeof (f as SitemapReadFailure).reason === 'string',
  );
}

/** True when some sitemap could not be read: the run does not know every URL the sitemap lists. */
export function isSitemapIncomplete(sitemaps: unknown): boolean {
  return unreadSitemaps(sitemaps).length > 0;
}

function reasonLabel(failure: SitemapReadFailure): string {
  switch (failure.reason) {
    case 'timeout':
      return 'timed out twice';
    case 'network':
      return 'network error';
    case 'blocked':
      return `refused by the site${failure.status ? ` (HTTP ${failure.status})` : ''}`;
    case 'server-error':
      return `server error${failure.status ? ` (HTTP ${failure.status})` : ''}`;
    case 'error':
      return 'could not be processed';
    case 'time-budget':
      return 'not read: time limit';
  }
}

/**
 * One-paragraph run notice for the top of the HTML and Phase 2 reports: which sitemaps were not
 * read and what the report therefore leaves out. Empty string when every sitemap was read.
 */
export function sitemapUnreadNotice(sitemaps: unknown): string {
  const unread = unreadSitemaps(sitemaps);
  if (unread.length === 0) return '';
  const shown = unread
    .slice(0, 5)
    .map((f) => `${f.url} (${reasonLabel(f)})`)
    .join('; ');
  const more = unread.length > 5 ? ` and ${unread.length - 5} more` : '';
  const what = unread.length === 1 ? 'One sitemap' : `${unread.length} sitemaps`;
  const held = (sitemaps as { heldBack?: { notInSitemap?: unknown; orphans?: unknown } } | null | undefined)?.heldBack;
  const count = (n: unknown) => (typeof n === 'number' && n > 0 ? n : 0);
  const heldParts = [
    count(held?.notInSitemap) ? `${count(held?.notInSitemap)} page(s) as missing from the sitemap` : '',
    count(held?.orphans) ? `${count(held?.orphans)} page(s) as orphaned` : '',
  ].filter(Boolean);
  const heldNote = heldParts.length ? ` Left out for that reason: ${heldParts.join(' and ')}.` : '';
  // Sitemaps skipped for time would hit the same limit again; only the failed ones are worth a re-run.
  const skipped = unread.filter((f) => f.reason === 'time-budget').length;
  const failed = unread.length - skipped;
  const minutes = Math.round(THRESHOLDS.SITEMAP_READ_BUDGET_MS / 60000);
  const skippedNote = skipped
    ? ` ${skipped === unread.length ? 'They were' : `${skipped} of them were`} skipped because reading the sitemaps reached the audit's ${minutes}-minute limit.`
    : '';
  const rerun = failed ? ` Re-run the audit to check ${skipped ? 'the others' : 'them'}.` : '';
  return (
    `${what} could not be read during this audit: ${shown}${more}. ` +
    `The pages they list are unknown to this run, so the report makes no "not in sitemap" or orphan-page claims.${heldNote}` +
    `${skippedNote}${rerun}`
  );
}

/** How many URLs the sitemap lists, and how many of them this run took to load. */
export interface SitemapSize {
  /** Every URL the sitemap lists (before `--exclude`, `--limit`, the page cap or a quick scan's pick). */
  listed: number;
  /** The URLs the run took from it to load (`sitemaps.total`). */
  selected: number;
  /** Why fewer were taken than listed, in reader words; null when the run took them all. */
  limitedBy: 'page cap' | 'quick scan' | 'excluded' | 'page limit' | null;
}

const positive = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null);

/** A per-sitemap entry of `sitemaps` (not the merged `urls`, `total`, `heldBack`, the `allUrls` or `unread` lists). */
export function isSitemapEntry(sitemaps: Record<string, unknown>, key: string): boolean {
  const v = sitemaps[key];
  if (key === 'urls' || key === 'total' || key === 'allUrls' || key === 'heldBack') return false;
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * The sitemap's size for every reader (HTML report, Phase 2 report, CLI summary, CSV, model).
 * `sitemaps.total` keeps meaning "URLs this run took" (the time estimate reads it so); the full
 * size comes from `sitemaps.allUrls`, the page cap record, the quick scan record, or the
 * per-sitemap totals. A single-page audit took its one page on purpose: no "N of M".
 */
export function sitemapSize(run: {
  sitemaps?: unknown;
  pageCap?: unknown;
  leadScan?: unknown;
  singlePage?: unknown;
}): SitemapSize {
  const sitemaps = (run.sitemaps ?? {}) as Record<string, unknown>;
  const selected = positive(sitemaps.total) ?? 0;
  if (run.singlePage) return { listed: selected, selected, limitedBy: null };
  const capListed = positive((run.pageCap as { sitemapUrls?: unknown } | null | undefined)?.sitemapUrls);
  const leadListed = positive((run.leadScan as { sitemapTotal?: unknown } | null | undefined)?.sitemapTotal);
  const allUrls = Array.isArray(sitemaps.allUrls) ? positive(sitemaps.allUrls.length) : null;
  const perSitemap = positive(
    Object.keys(sitemaps)
      .filter((key) => isSitemapEntry(sitemaps, key))
      .reduce((sum, key) => sum + (positive((sitemaps[key] as { total?: unknown }).total) ?? 0), 0),
  );
  const listed = Math.max(selected, allUrls ?? capListed ?? leadListed ?? perSitemap ?? 0);
  // `sitemaps.excluded`: URLs `--exclude` left out (SEOData).
  const excluded = positive(sitemaps.excluded) ?? 0;
  let limitedBy: SitemapSize['limitedBy'] = null;
  if (listed > selected) {
    if (run.pageCap) limitedBy = 'page cap';
    else if (run.leadScan) limitedBy = 'quick scan';
    else if (excluded > 0 && listed - excluded <= selected) limitedBy = 'excluded';
    else limitedBy = 'page limit';
  }
  return { listed, selected, limitedBy };
}
