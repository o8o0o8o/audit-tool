/**
 * Checks whether the site's endpoints reflect an arbitrary Origin (and the
 * `null` origin) in Access-Control-Allow-Origin. With credentials allowed, any
 * website a logged-in user visits can read their responses. Two GETs per URL,
 * the origin plus at most 5 API URLs.
 */

import { SEVERITY } from '../../constants';
import type { Issue } from '../../types';
import { escapeHtml } from '../../utils';
import { defaultHttpFetcher, plural, runPool, type HttpProbeFetcher } from './http-probe';
import { orgDomain, type SiteProbeResult } from './site-checks-types';

export const CORS_TEST_ORIGIN = 'https://cors-check.invalid';
const TEST_ORIGINS = [CORS_TEST_ORIGIN, 'null'];
const MAX_API_URLS = 5;
const CONCURRENCY = 2;

export type CorsVerdict = 'credentials' | 'reflect' | null;

/** Pure verdict for one response to a request sent with `Origin: sent`. */
export function corsVerdict(headers: Record<string, string>, sent: string): CorsVerdict {
  const acao = (headers['access-control-allow-origin'] ?? '').trim();
  if (!acao || acao === '*' || acao.toLowerCase() !== sent.toLowerCase()) return null;
  return (headers['access-control-allow-credentials'] ?? '').trim().toLowerCase() === 'true'
    ? 'credentials'
    : 'reflect';
}

export interface RequestEntry {
  url: string;
  resourceType?: string;
  method?: string;
}

/** Same-site fetch/xhr GET URLs, deduped by host+path, capped at 5. */
export function selectApiUrls(origin: string, requests: Iterable<RequestEntry>, limit = MAX_API_URLS): string[] {
  let org: string;
  try {
    org = orgDomain(new URL(origin).hostname);
  } catch {
    return [];
  }
  const out = new Map<string, string>();
  for (const r of requests) {
    if (out.size >= limit) break;
    if (r.resourceType && r.resourceType !== 'fetch' && r.resourceType !== 'xhr') continue;
    if (r.method && r.method.toUpperCase() !== 'GET') continue;
    try {
      const u = new URL(r.url);
      const h = u.hostname.toLowerCase();
      if (!/^https?:$/.test(u.protocol) || (h !== org && !h.endsWith(`.${org}`))) continue;
      const key = `${u.host}${u.pathname}`;
      if (!out.has(key)) out.set(key, u.href);
    } catch {
      /* skip */
    }
  }
  return [...out.values()];
}

/** True when a cookie for `domain` (leading dot allowed) is sent to `host`. */
function cookieReaches(domain: string, host: string): boolean {
  const d = domain.replace(/^\./, '').toLowerCase();
  const h = host.toLowerCase();
  return !!d && (h === d || h.endsWith(`.${d}`));
}

export class CorsProbe {
  /**
   * `cookieDomains`: domains of cookies the crawl saw on the site. A credentialed CORS
   * reflection is HIGH only when the endpoint's host has cookies (seen in the crawl or set
   * in the probe's own responses); without any there is nothing for another site to read with.
   */
  static async probe(
    origin: string,
    apiUrls: string[] = [],
    fetcher: HttpProbeFetcher = defaultHttpFetcher,
    cookieDomains: Iterable<string> = [],
  ): Promise<SiteProbeResult> {
    const urls = [...new Set([origin, ...apiUrls.slice(0, MAX_API_URLS)])];
    const withCreds = new Map<string, string>();
    const reflect = new Map<string, string>();
    const setsCookie = new Set<string>();
    let answered = 0;
    const jobs = urls.flatMap((url) => TEST_ORIGINS.map((sent) => ({ url, sent })));
    await runPool(jobs, CONCURRENCY, async ({ url, sent }) => {
      const res = await fetcher(url, { headers: { Origin: sent }, redirect: 'manual', maxBytes: 0 });
      if (!res) return;
      answered++;
      if (res.headers['set-cookie']) setsCookie.add(url);
      const v = corsVerdict(res.headers, sent);
      const label = `${url} (Origin: ${sent})`;
      if (v === 'credentials') withCreds.set(url, label);
      else if (v === 'reflect' && !withCreds.has(url)) reflect.set(url, label);
    });
    for (const u of withCreds.keys()) reflect.delete(u);

    const issues: Issue[] = [];
    const fmt = (m: Map<string, string>) => [...m.values()].map(escapeHtml).join(', ');
    if (withCreds.size) {
      const domains = [...cookieDomains];
      const hasCookies = [...withCreds.keys()].some((url) => {
        if (setsCookie.has(url)) return true;
        try {
          const host = new URL(url).hostname;
          return domains.some((d) => cookieReaches(d, host));
        } catch {
          return false;
        }
      });
      issues.push({
        message: 'CORS reflects arbitrary origins with credentials',
        detail: hasCookies
          ? `These endpoints echo any Origin in Access-Control-Allow-Origin and send Access-Control-Allow-Credentials: true: ${fmt(withCreds)}. Any website a logged-in visitor opens can read these responses with the visitor's cookies. Allow only a fixed list of trusted origins.`
          : `These endpoints echo any Origin in Access-Control-Allow-Origin and send Access-Control-Allow-Credentials: true: ${fmt(withCreds)}. The scan saw no cookies for these hosts, so today there may be nothing for another website to read with a visitor's session; once a login or session cookie is added, any website a visitor opens could read these responses as that visitor. Allow only a fixed list of trusted origins.`,
        severity: hasCookies ? SEVERITY.HIGH : SEVERITY.MEDIUM,
      });
    }
    if (reflect.size) {
      issues.push({
        message: 'CORS reflects arbitrary origins',
        detail: `These endpoints echo any Origin in Access-Control-Allow-Origin (without credentials): ${fmt(reflect)}. Low risk for public data, but use a fixed allow-list or "*" so it cannot turn into a credentialed leak later.`,
        severity: SEVERITY.LOW,
      });
    }
    return {
      issues,
      checks: [
        {
          id: 'cors',
          label: 'CORS policy',
          status: withCreds.size ? 'fail' : reflect.size ? 'warn' : answered ? 'pass' : 'skipped',
          note: answered ? `${plural(urls.length, 'URL')} checked` : 'no response',
        },
      ],
    };
  }
}
