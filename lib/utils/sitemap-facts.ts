/**
 * Facts about the run's sitemap that every report reads the same way: which sitemaps could not
 * be read on our side, and how many URLs the sitemap lists.
 */

/**
 * Why a sitemap could not be read. `timeout`, `network`, `blocked` and `error` failed on our side
 * (a slow server, a refused request, an exception in the audit) and are never a finding against
 * the site; `server-error` (5xx) is also reported as a finding.
 */
export type SitemapReadFailureReason = 'timeout' | 'network' | 'blocked' | 'server-error' | 'error';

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
  return (
    `${what} could not be read during this audit: ${shown}${more}. ` +
    'The pages they list are unknown to this run, so the report makes no "not in sitemap" or orphan-page claims. ' +
    'Re-run the audit to check them.'
  );
}
