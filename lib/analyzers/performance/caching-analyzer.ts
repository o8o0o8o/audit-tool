import type { ChromePage, NetworkRequest } from '../../types';
import { getHeader, truncateText } from '../../utils';
import { orgDomain } from '../site-checks/site-checks-types';

class CachingAnalyzer {
  static async analyzeCaching(
    chromePage: ChromePage,
    requests: NetworkRequest[] | Record<string, NetworkRequest>,
    url: string,
  ) {
    const cachingAnalysis = {
      hasCDN: false,
      cdnProvider: null as string | null,
      htmlCacheable: false,
      staticCached: 0,
      staticUncached: 0,
      hasServiceWorker: false,
      cacheScore: 0,
      issues: [] as string[],
    };

    // 1. Check for CDN usage via headers and domains
    const cdnIndicators = {
      headers: ['cf-ray', 'x-cache', 'x-amz-cf-id', 'x-cdn', 'server', 'via'],
      domains: ['cloudflare', 'cloudfront', 'fastly', 'akamai', 'cdn77', 'maxcdn', 'bunnycdn', 'keycdn'],
      providers: {
        'cf-ray': 'Cloudflare',
        'x-amz-cf-id': 'CloudFront',
        fastly: 'Fastly',
        akamai: 'Akamai',
      },
    };

    // The CDN is read from the site's own responses: the HTML document first, then same-site files
    // (a static.example.com bucket). A vendor's script served by CloudFront says nothing about the
    // CDN in front of this site.
    const pageHost = (() => {
      try {
        return orgDomain(new URL(url).hostname);
      } catch {
        return '';
      }
    })();
    const sameSite = (reqUrl: string) => {
      try {
        return orgDomain(new URL(reqUrl).hostname) === pageHost;
      } catch {
        return false;
      }
    };
    const providerFrom = (reqUrl: string, headers: Record<string, string>): string | null => {
      let found = false;
      for (const header of cdnIndicators.headers) {
        if (!headers[header]) continue;
        found = true;
        for (const [indicator, provider] of Object.entries(cdnIndicators.providers)) {
          if (header === indicator || headers[header]?.toLowerCase().includes(indicator)) return provider;
        }
      }
      for (const domain of cdnIndicators.domains) {
        if (reqUrl.includes(domain)) return domain.charAt(0).toUpperCase() + domain.slice(1);
      }
      return found ? '' : null;
    };
    const all = requests as Record<string, NetworkRequest>;
    const ordered = [
      ...(all[url] ? [[url, all[url]] as const] : []),
      ...Object.entries(all).filter(([reqUrl]) => reqUrl !== url && sameSite(reqUrl)),
    ];
    for (const [reqUrl, reqData] of ordered) {
      const provider = providerFrom(reqUrl, reqData.headers ?? {});
      if (provider === null) continue;
      cachingAnalysis.hasCDN = true;
      if (provider) {
        cachingAnalysis.cdnProvider = provider;
        break;
      }
    }

    // 2. Check HTML page caching
    const pageResponse = (requests as Record<string, NetworkRequest>)[url];
    if (pageResponse?.headers) {
      const cacheControl = getHeader(pageResponse.headers, 'cache-control') ?? '';
      const expires = getHeader(pageResponse.headers, 'expires');
      const etag = getHeader(pageResponse.headers, 'etag');

      cachingAnalysis.htmlCacheable =
        !!(cacheControl.includes('max-age') || cacheControl.includes('public') || expires || etag) &&
        !cacheControl.includes('no-store') &&
        !cacheControl.includes('no-cache');
    }

    // 3. Analyze static resources caching
    const staticExtensions = [
      '.js',
      '.css',
      '.jpg',
      '.jpeg',
      '.png',
      '.gif',
      '.svg',
      '.woff',
      '.woff2',
      '.ttf',
      '.ico',
    ];

    for (const [reqUrl, reqData] of Object.entries(requests)) {
      const urlPath = reqUrl.toLowerCase().split('?')[0]; // strip query params
      const isStatic = staticExtensions.some((ext: string) => urlPath.endsWith(ext));

      if (isStatic) {
        const headers = (reqData as NetworkRequest).headers ?? {};
        const cacheControl = getHeader(headers, 'cache-control') ?? '';
        const expires = getHeader(headers, 'expires');
        const etag = getHeader(headers, 'etag');

        const isCached =
          ((cacheControl && (cacheControl.includes('max-age') || cacheControl.includes('public'))) ||
            expires ||
            etag) &&
          !cacheControl.includes('no-store') &&
          !cacheControl.includes('no-cache');

        if (isCached) {
          cachingAnalysis.staticCached++;
        } else {
          cachingAnalysis.staticUncached++;
          if (cachingAnalysis.staticUncached <= 5) {
            cachingAnalysis.issues.push(`Uncached: ${truncateText(reqUrl, 50)}`);
          }
        }
      }
    }

    // 4. Check for Service Worker
    try {
      cachingAnalysis.hasServiceWorker = await chromePage.evaluate(() => {
        return 'serviceWorker' in navigator && navigator.serviceWorker.controller !== null;
      });
    } catch {
      // Service worker check failed, assume false
      cachingAnalysis.hasServiceWorker = false;
    }

    // 5. Calculate caching effectiveness score (0-100)
    let score = 0;

    // CDN usage: +30 points
    if (cachingAnalysis.hasCDN) score += 30;

    // HTML cacheability: +10 points
    if (cachingAnalysis.htmlCacheable) score += 10;

    // Static resources caching: up to 40 points
    const totalStatic = cachingAnalysis.staticCached + cachingAnalysis.staticUncached;
    if (totalStatic > 0) {
      const cachingRatio = cachingAnalysis.staticCached / totalStatic;
      score += Math.round(cachingRatio * 40);
    }

    // Service Worker: +20 points
    if (cachingAnalysis.hasServiceWorker) score += 20;

    cachingAnalysis.cacheScore = score;

    return cachingAnalysis;
  }
}

export { CachingAnalyzer };
