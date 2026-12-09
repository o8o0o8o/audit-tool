/**
 * The Next.js build fingerprint (`/_next/`, `__NEXT_DATA__`) in finding
 * examples, counted only on the audited site. A third-party embed or script
 * built with Next.js (a chat widget, a booking page) leaves `/_next/` URLs in
 * the crawl data of a site that is not Next.js; those must not switch the
 * report to Next.js fix advice.
 */

import { orgDomain } from '../analyzers/site-checks/site-checks-types';

/** Same organisation: `www.`, `cdn.` or `static.` hosts of the audited domain all count. */
const sameSite = (a: string, b: string) => orgDomain(a) === orgDomain(b);

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The examples' Next.js fingerprints that belong to `host`: each `/_next/` URL
 * on the audited site, and each `__NEXT_DATA__` mention whose example names
 * only pages of the audited site. Feed the result to `isNextjsAudit`.
 */
export function siteNextjsFingerprints(examples: Iterable<string>, host: string | null | undefined): string[] {
  const site = (host ?? '').toLowerCase();
  if (!site) return [];
  const out: string[] = [];
  for (const ex of examples) {
    const urls = (ex.match(/https?:\/\/[^\s<>"'`)]+/g) ?? []).map((u) => ({ u, host: hostOf(u) }));
    for (const { u, host: h } of urls) if (h && sameSite(h, site) && /\/_next\//.test(u)) out.push(u);
    if (/__NEXT_DATA__/.test(ex) && urls.length > 0 && urls.every(({ host: h }) => h && sameSite(h, site))) {
      out.push('__NEXT_DATA__');
    }
  }
  return out;
}

/** The audited host from the stored page URLs: the most common one. */
export function auditedHost(pageUrls: Iterable<string>): string | null {
  const counts = new Map<string, number>();
  for (const url of pageUrls) {
    const h = hostOf(url);
    if (h) counts.set(h, (counts.get(h) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [h, n] of counts)
    if (!best || n > (counts.get(best) ?? 0) || (n === counts.get(best) && h < best)) best = h;
  return best;
}
