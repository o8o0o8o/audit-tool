/**
 * Redirect Chain Analyzer
 * Detects redirect chains, loops, and inefficient redirect patterns
 */

import { SEVERITY, THRESHOLDS } from '../../constants';
import { incrementCounter, stripWww, getHostname, shortenUrl } from '../../utils';
import type { Issue, PageInfo } from '../../types';

/**
 * The time the redirects took before the page's own request: the crawl's measured split
 * (`vitals.redirectTime`), else the sum of hop timings (older checkpoints); undefined when neither,
 * or when any hop has no timing or the checkpoint cut the chain to 10 entries (a partial sum
 * would understate the cost).
 */
function redirectTime(pageData: PageInfo): number | undefined {
  const measured = pageData.vitals?.redirectTime as number | undefined;
  if (measured != null) return measured;
  const chain = pageData.redirectChain ?? [];
  if ((pageData.redirectCount ?? 0) > chain.length) return undefined;
  const hops = chain.slice(0, -1);
  if (hops.length === 0 || hops.some((r) => r.timing == null)) return undefined;
  return hops.reduce((sum, r) => sum + (r.timing ?? 0), 0);
}

/**
 * Redirect cost as its own finding: MEDIUM when the redirects take over the TTFB budget or cross
 * domains (apex and www. are one), HIGH when slow and also cross-domain or 2+ hops.
 */
function redirectCost(pageData: PageInfo, url: string, hops: number): { time?: number; issue?: Issue } {
  const time = redirectTime(pageData);
  const urls = [url, ...(pageData.redirectChain ?? []).map((r) => r.url)];
  const hosts = [...new Set(urls.map((u) => getHostname(u)).filter((h): h is string => !!h).map(stripWww))];
  const crossDomain = hosts.length > 1;
  const slow = time != null && time > THRESHOLDS.TTFB;
  if (!slow && !crossDomain) return { time };

  const path = hosts.join(' → ');
  const took = time != null && time > 0 ? ` took ${Math.round(time)}ms` : '';
  return {
    time,
    issue: {
      message: 'Redirects delay the page',
      detail: `${hops} redirect hop${hops === 1 ? '' : 's'} (${path})${took} before the page's own request started. Link to the final URL so visitors skip the redirect.`,
      severity: slow && (crossDomain || hops >= 2) ? SEVERITY.HIGH : SEVERITY.MEDIUM,
    },
  };
}

class RedirectChainAnalyzer {
  /**
   * Analyze redirect chain for a page
   * @param {object} pageData - Page data with redirect information
   * @param {string} url - Original URL
   * @returns {object} Analysis results
   */
  static analyze(pageData: PageInfo, url: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const info = {
      redirectCount: 0,
      redirectChain: [] as { url: string; status: number | string; timing?: number }[],
      finalUrl: url,
      hasHttpToHttps: false,
      hasWwwRedirect: false,
      totalRedirectTime: 0,
    };

    // Extract redirect chain from page data
    const redirectChain = pageData.redirectChain ?? [];
    info.redirectCount = redirectChain.length;
    info.redirectChain = redirectChain;
    info.finalUrl = pageData.finalUrl ?? url;

    if (redirectChain.length === 0) {
      return { issues, warnings, info };
    }

    // Analyze the redirect chain

    for (let i = 0; i < redirectChain.length; i++) {
      const redirect = redirectChain[i];
      const fromUrl = i === 0 ? url : redirectChain[i - 1].url;
      const toUrl = redirect.url;

      // Check for HTTP to HTTPS redirect
      if (fromUrl.startsWith('http://') && toUrl.startsWith('https://')) {
        info.hasHttpToHttps = true;
      }

      // Check for www redirect
      {
        const fromHost = getHostname(fromUrl);
        const toHost = getHostname(toUrl);
        if (
          fromHost && toHost &&
          ((fromHost.startsWith('www.') && !toHost.startsWith('www.')) ||
          (!fromHost.startsWith('www.') && toHost.startsWith('www.')))
        ) {
          info.hasWwwRedirect = true;
        }
      }

      // previousUrl tracking removed - not currently used
    }

    // Check for redirect chain length
    const chainStr = redirectChain.map((r) => `${r.url} (${r.status})`).join(' → ');
    // The chain lists every URL visited, the final 2xx included: hops = 3xx entries.
    const hops = redirectChain.filter((r) => {
      const code = Number(r.status);
      return code >= 300 && code < 400;
    }).length;
    info.redirectCount = hops;
    if (hops > 3) {
      issues.push({
        message: 'Long redirect chain detected',
        detail: `${hops} redirects — each adds latency and wastes crawl budget. Chain: ${chainStr}`,
        severity: SEVERITY.HIGH,
      });
    } else if (hops > 1) {
      warnings.push({
        message: 'Multiple redirects detected',
        detail: `${hops} redirects — consider reducing to a single redirect. Chain: ${chainStr}`,
        severity: SEVERITY.MEDIUM,
      });
    }

    const cost = redirectCost(pageData, url, hops);
    info.totalRedirectTime = cost.time ?? 0;
    if (cost.issue) issues.push(cost.issue);

    // Check for separate HTTP→HTTPS and www redirects (should be combined)
    if (info.hasHttpToHttps && info.hasWwwRedirect && hops >= 2) {
      issues.push({
        message: 'HTTP→HTTPS and www redirects not combined',
        detail: `Separate redirects for protocol and www. Configure server to redirect directly to final canonical URL in one hop.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Check redirect status codes
    for (const redirect of redirectChain) {
      if (redirect.status === 302 || redirect.status === 307) {
        warnings.push({
          message: 'Temporary redirect used instead of permanent',
          detail: `Status ${redirect.status} redirect to ${redirect.url}. Use 301 for permanent redirects to pass link equity.`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Check for a true redirect loop: the same URL issues a 3xx redirect more than
    // once (a genuine cycle). The chain ends in a final non-redirect response, so a
    // URL that simply reappears as the terminal hop — or a benign revisit like a
    // login bounce (/dashboard → /login → /dashboard 200) — is a chain, not a loop.
    // Infinite loops never reach here: the browser aborts with ERR_TOO_MANY_REDIRECTS
    // and is handled on the error path.
    const isRedirectStatus = (status: number | string) => {
      const code = typeof status === 'number' ? status : parseInt(status, 10);
      return code >= 300 && code < 400;
    };
    const redirectingHopCounts = new Map();
    for (const redirect of redirectChain) {
      if (isRedirectStatus(redirect.status)) {
        incrementCounter(redirectingHopCounts, redirect.url);
      }
    }
    const loopUrls = [...redirectingHopCounts.entries()].filter(([, count]) => count > 1);
    if (loopUrls.length > 0) {
      const chainStr = redirectChain.map((r) => `${r.url} (${r.status})`).join(' → ');
      issues.push({
        message: 'Redirect loop detected',
        detail: `URL redirects more than once within the same chain: ${loopUrls
          .map(([u]) => u)
          .join(', ')}. Chain: ${chainStr}`,
        severity: SEVERITY.CRITICAL,
      });
    }

    // Check if final URL differs significantly from original
    try {
      const originalUrl = new URL(url);
      const finalUrl = new URL(info.finalUrl);

      // Different domain entirely
      if (
        originalUrl.hostname !== finalUrl.hostname &&
        stripWww(originalUrl.hostname) !== stripWww(finalUrl.hostname)
      ) {
        warnings.push({
          message: 'Redirect to different domain',
          detail: `Original: ${originalUrl.hostname} → Final: ${finalUrl.hostname}`,
          severity: SEVERITY.LOW,
        });
      }
    } catch {
      // Invalid URL
    }

    return { issues, warnings, info };
  }

  /**
   * Analyze redirect patterns across the site
   * @param {object} pages - All pages data
   * @returns {object} Site-wide analysis
   */
  static analyzeSiteWide(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const stats = {
      totalRedirects: 0,
      pagesWithRedirects: 0,
      avgRedirectsPerPage: 0,
      longestChain: 0,
      redirectTypes: { 301: 0, 302: 0, 307: 0, 308: 0, other: 0 } as Record<string | number, number>,
      httpToHttps: 0,
      wwwRedirects: 0,
    };

    const pagesWithLongChains: { url: string; length: number }[] = [];

    for (const [url, pageData] of Object.entries(pages)) {
      const chain = pageData.redirectChain ?? [];

      if (chain.length > 0) {
        stats.pagesWithRedirects++;
        stats.totalRedirects += chain.length;

        if (chain.length > stats.longestChain) {
          stats.longestChain = chain.length;
        }

        if (chain.length > 2) {
          pagesWithLongChains.push({ url, length: chain.length });
        }

        // Count redirect types
        for (const redirect of chain) {
          const status = redirect.status;
          if (stats.redirectTypes[status] !== undefined) {
            stats.redirectTypes[status]++;
          } else {
            stats.redirectTypes.other++;
          }
        }

        // Check for HTTP to HTTPS
        if (url.startsWith('http://') && pageData.finalUrl?.startsWith('https://')) {
          stats.httpToHttps++;
        }
      }
    }

    if (stats.pagesWithRedirects > 0) {
      stats.avgRedirectsPerPage = parseFloat((stats.totalRedirects / stats.pagesWithRedirects).toFixed(2));
    }

    // Site-wide issues
    const totalPages = Object.keys(pages).length;
    const redirectPercentage = totalPages > 0 ? ((stats.pagesWithRedirects / totalPages) * 100).toFixed(1) : 0;

    if (parseFloat(redirectPercentage as string) > 30) {
      issues.push({
        message: 'High percentage of pages have redirects',
        detail: `${redirectPercentage}% of crawled pages (${stats.pagesWithRedirects}/${totalPages}) have redirects. Review internal linking to use final URLs.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    if (pagesWithLongChains.length > 0) {
      for (const p of pagesWithLongChains) {
        issues.push({
          message: 'Long redirect chain',
          detail: `<a href="${p.url}">${shortenUrl(p.url)}</a> — ${p.length} redirects before the final URL; reduce to a single hop.`,
          severity: SEVERITY.HIGH,
        });
      }
    }

    if (stats.redirectTypes[302] > stats.redirectTypes[301]) {
      warnings.push({
        message: 'More temporary redirects than permanent',
        detail: `Found ${stats.redirectTypes[302]} 302 redirects vs ${stats.redirectTypes[301]} 301 redirects. Consider using 301 for permanent redirects.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    return { issues, warnings, stats };
  }
}

export { RedirectChainAnalyzer };
