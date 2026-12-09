import { domainToASCII } from 'node:url';
import { DEFAULT_USER_AGENT, SEVERITY } from '../constants';
import { orgDomain } from '../analyzers/site-checks/site-checks-types';
import { isFetchAllowed } from '../../validators';
import { escapeHtml } from '../reports/html-utils';

export interface HomeRedirect {
  from: string;
  to: string;
}

/** A homepage move to a host other than the one the platform's scan guard checked. */
export interface RefusedHomeRedirect {
  to: string;
  guardedHost: string;
}

export const HOME_REDIRECT_TITLE = 'Homepage redirects to another domain';

const HOME_REDIRECT_TIMEOUT_MS = 15_000;
const HOME_REDIRECT_MAX_HOPS = 10;

// Sign-in, parked-domain and bot-challenge hosts: landing there is not the site having moved.
const NOT_A_SITE_HOST =
  /(^|\.)(auth0\.com|okta\.com|oktapreview\.com|login\.microsoftonline\.com|accounts\.google\.com|sedo\.com|sedoparking\.com|dan\.com|afternic\.com|parkingcrew\.net|bodis\.com|godaddy\.com|challenges\.cloudflare\.com|incapsula\.com|imperva\.com|edgesuite\.net)$/;

/**
 * Loads the origin's homepage once, following redirects. Returns the move when it ends on a page
 * of another organisation, `null` when it stays on the site, and `undefined` when it could not be
 * told (network error, blocked, error status, not HTML, a login / parking / challenge host).
 */
export async function resolveHomeDomainMove(
  origin: string,
  fetchImpl: typeof fetch = fetch,
): Promise<HomeRedirect | null | undefined> {
  const from = new URL(origin).origin;
  const originHost = new URL(from).hostname;
  const final = await followRedirects(new URL(`${from}/`), originHost, fetchImpl, {
    headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'text/html' },
    timeoutMs: HOME_REDIRECT_TIMEOUT_MS,
  });
  if (!final) return undefined;
  const { url, response } = final;
  if (orgDomain(url.hostname) === orgDomain(originHost)) return null;
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !/text\/html|application\/xhtml/i.test(contentType)) return undefined;
  if (NOT_A_SITE_HOST.test(url.hostname)) return undefined;
  return { from, to: url.origin };
}

/**
 * Follows redirects by hand so every hop the site names is checked before it is requested.
 * Returns the final URL and its non-redirect response, or `undefined` when a hop is blocked,
 * fails, names an unparseable location or the hop limit is reached.
 */
export async function followRedirects(
  start: URL,
  originHost: string,
  fetchImpl: typeof fetch,
  request: { headers: Record<string, string>; timeoutMs: number },
): Promise<{ url: URL; response: Response } | undefined> {
  const signal = AbortSignal.timeout(request.timeoutMs);
  let url = start;
  for (let hop = 0; hop <= HOME_REDIRECT_MAX_HOPS; hop++) {
    if (!isFetchAllowed(url.href, { originHost }).allowed) return undefined;
    let response: Response;
    try {
      response = await fetchImpl(url.href, {
        redirect: 'manual',
        headers: request.headers,
        signal,
      });
    } catch {
      return undefined;
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return { url, response };
    await response.body?.cancel().catch(() => undefined);
    try {
      url = new URL(location, url);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function homeRedirectFinding({ from, to }: HomeRedirect) {
  return {
    title: HOME_REDIRECT_TITLE,
    detail: `${escapeHtml(from)} redirects to ${escapeHtml(to)}; the audit followed it and analysed the pages on ${escapeHtml(to)} as the site's own`,
    severity: SEVERITY.LOW,
  };
}

/**
 * The comparable form of a host or URL: hostname only, lower-case, no trailing dot, IDN as punycode.
 * `www.` is kept: apex and `www.` are different hosts to the scan guard.
 */
export function normalizeHost(hostOrUrl: string): string {
  let host = hostOrUrl.trim();
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(host) ? host : `http://${host}`).hostname;
  } catch {
    // Not parseable as a host: compared as given.
  }
  host = host.toLowerCase().replace(/\.$/, '');
  return domainToASCII(host) || host;
}

/**
 * On a fresh run resolves the move and records it with its finding; on `--proceed` keeps the
 * checkpoint's answer. With `guardedHost` (the host the platform's scan guard checked), a move to
 * any other host, resolved now or restored from the checkpoint, is not followed: it is recorded as `homeRedirectRefused` and comes back as `dropped`. Returns the move the crawl follows.
 */
export async function followHomeDomainMove(
  results: { homeRedirect?: HomeRedirect; homeRedirectRefused?: RefusedHomeRedirect },
  opts: {
    origin: string | null;
    proceed: boolean;
    guardedHost?: string;
    saveError: (title: string, detail: string, severity: string) => void;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{ move?: HomeRedirect; dropped?: RefusedHomeRedirect }> {
  if (!opts.proceed && opts.origin) {
    const move = await resolveHomeDomainMove(opts.origin, fetchImpl);
    if (move && !isGuardedMove(move, opts.guardedHost)) return { dropped: refuseMove(results, move, opts.guardedHost!) };
    if (move) {
      results.homeRedirect = move;
      const finding = homeRedirectFinding(move);
      opts.saveError(finding.title, finding.detail, finding.severity);
    }
  } else if (results.homeRedirect && !isGuardedMove(results.homeRedirect, opts.guardedHost)) {
    const move = results.homeRedirect;
    delete results.homeRedirect;
    return { dropped: refuseMove(results, move, opts.guardedHost!) };
  }
  return { move: results.homeRedirect };
}

function isGuardedMove(move: HomeRedirect, guardedHost: string | undefined): boolean {
  return !guardedHost || normalizeHost(move.to) === normalizeHost(guardedHost);
}

function refuseMove(
  results: { homeRedirectRefused?: RefusedHomeRedirect },
  move: HomeRedirect,
  guardedHost: string,
): RefusedHomeRedirect {
  console.warn(`homepage moves to ${new URL(move.to).hostname}, which the scan guard did not check; staying on ${move.from}`);
  results.homeRedirectRefused = { to: move.to, guardedHost: normalizeHost(guardedHost) };
  return results.homeRedirectRefused;
}
