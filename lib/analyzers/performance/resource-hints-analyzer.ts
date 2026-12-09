/**
 * Resource Hints Analyzer
 * Analyzes preload, prefetch, preconnect, and dns-prefetch usage
 */

import { parse } from 'node-html-parser';
import { SEVERITY } from '../../constants';
import { getOrigin, incrementCounter, getFileNameFromUrl } from '../../utils';
import type { Issue, PageInfo, ParsedPage, ResourceHintsCollected } from '../../types';
import { withPages } from '../../utils/page-links';

interface ResourceHint {
  href?: string;
  as?: string;
  crossorigin?: string;
  [key: string]: unknown;
}

interface MissingHint {
  url: string;
  type: string;
  reason: string;
}

/** A preload hint; a responsive image preload also lists its `imagesrcset` candidates. */
export type PreloadHint = NonNullable<ResourceHintsCollected['preload']>[number] & { imagesrcset?: string[] };

/** What {@link collectResourceHints} keeps: the hints, plus the images the HTML marks as high priority. */
export interface CollectedResourceHints extends ResourceHintsCollected {
  preload?: PreloadHint[];
  /**
   * `src` and `srcset` candidates of `<img fetchpriority="high">` / `<img loading="eager">` (and the
   * `<source>`s of their `<picture>`). The browser finds these in the HTML and fetches them early,
   * so such an LCP image needs no preload.
   */
  priorityImages?: string[];
}

const IMAGE_URL = /\.(jpg|jpeg|png|gif|webp|avif|svg)(\?|$)/i;

function absolute(raw: string, pageUrl: string): string {
  try {
    return new URL(raw, pageUrl).href;
  } catch {
    return raw;
  }
}

/** The URLs of a `srcset` / `imagesrcset` value (`a.jpg 1x, b.jpg 2x`), absolute. */
export function srcsetUrls(srcset: string | undefined, pageUrl: string): string[] {
  if (!srcset?.trim()) return [];
  // The HTML srcset grammar: a URL runs to whitespace (a URL ending in commas ends there),
  // then descriptors run to the next comma. So "a.jpg 1x,b.jpg 2x" is two candidates,
  // and a comma inside a URL (Cloudinary "w_400,h_300") stays part of it.
  const urls: string[] = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i]!)) i++;
    let url = '';
    while (i < srcset.length && !/\s/.test(srcset[i]!)) url += srcset[i++];
    if (url.endsWith(',')) url = url.replace(/,+$/, '');
    else while (i < srcset.length && srcset[i] !== ',') i++;
    if (url) urls.push(absolute(url, pageUrl));
  }
  return urls;
}

/** Same resource: equal, or one contains the other (the vitals collector cuts the LCP URL at 150 chars). */
function sameResource(a: string, b: string): boolean {
  if (!a || !b) return false; // anyString.includes('') is true
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Read `<link rel=preload|prefetch|preconnect|dns-prefetch|modulepreload>` and the high-priority
 * images. Hints come from `parsedPage`; the priority images from `servedHtml` when given (what the
 * browser's preload scanner sees), else from `parsedPage`.
 */
export function collectResourceHints(
  parsedPage: ParsedPage,
  pageUrl: string,
  servedHtml?: string,
): CollectedResourceHints {
  const out: Required<CollectedResourceHints> = {
    preload: [],
    prefetch: [],
    preconnect: [],
    dnsPrefetch: [],
    modulePreload: [],
    priorityImages: [],
  };
  for (const link of parsedPage.querySelectorAll('link[rel]')) {
    const raw = link.getAttribute('href') ?? '';
    const rels = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    // A responsive image preload may carry only `imagesrcset`, no href.
    const imagesrcset = rels.includes('preload') ? srcsetUrls(link.getAttribute('imagesrcset'), pageUrl) : [];
    if (!raw && imagesrcset.length === 0) continue;
    const href = raw ? absolute(raw, pageUrl) : '';
    const as = link.getAttribute('as') ?? undefined;
    // Bare `crossorigin` is a valid attribute with an empty value (= anonymous).
    const crossorigin = link.hasAttribute('crossorigin') ? link.getAttribute('crossorigin') || 'anonymous' : undefined;
    const type = link.getAttribute('type') ?? undefined;
    for (const rel of rels) {
      if (rel === 'preload') {
        const hint: PreloadHint = { href, as, type, crossorigin };
        if (imagesrcset.length > 0) hint.imagesrcset = imagesrcset;
        out.preload.push(hint);
      } else if (!href) continue;
      else if (rel === 'prefetch') out.prefetch.push({ href, as });
      else if (rel === 'preconnect') out.preconnect.push({ href, crossorigin });
      else if (rel === 'dns-prefetch') out.dnsPrefetch.push({ href });
      else if (rel === 'modulepreload') out.modulePreload.push({ href });
    }
  }
  const imagesRoot = servedHtml ? parse(servedHtml) : parsedPage;
  for (const img of imagesRoot.querySelectorAll('img')) {
    const priority = (img.getAttribute('fetchpriority') ?? '').toLowerCase() === 'high';
    const eager = (img.getAttribute('loading') ?? '').toLowerCase() === 'eager';
    if (!priority && !eager) continue;
    const src = img.getAttribute('src')?.trim();
    if (src) out.priorityImages.push(absolute(src, pageUrl));
    out.priorityImages.push(...srcsetUrls(img.getAttribute('srcset'), pageUrl));
    const picture = img.parentNode;
    if (picture?.tagName?.toLowerCase() === 'picture') {
      for (const source of picture.querySelectorAll('source')) {
        out.priorityImages.push(...srcsetUrls(source.getAttribute('srcset'), pageUrl));
      }
    }
  }
  out.priorityImages = [...new Set(out.priorityImages)];
  return out;
}

/**
 * The page's LCP image when it would load sooner with a preload: an image that no preload (href or
 * `imagesrcset`) names and that the HTML does not already mark `fetchpriority="high"` /
 * `loading="eager"`. Null when there is nothing to report.
 */
export function lcpImageMissingPreload(pageData: PageInfo): string | null {
  const lcpUrl = (pageData.lcpUrl ?? pageData.vitals?.lcpUrl) as string | undefined;
  if (!lcpUrl || !IMAGE_URL.test(lcpUrl)) return null;
  const hints = (pageData.resourceHints ?? {}) as CollectedResourceHints;
  if (ResourceHintsAnalyzer.isPreloaded(lcpUrl, hints.preload ?? [])) return null;
  if ((hints.priorityImages ?? []).some((u) => sameResource(u, lcpUrl))) return null;
  return lcpUrl;
}

class ResourceHintsAnalyzer {
  /**
   * Analyze resource hints for a page
   * @param {object} pageData - Page data
   * @param {string} url - Page URL
   * @returns {object} Analysis results
   */
  static analyze(pageData: PageInfo, url: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const info = {
      preload: [] as ResourceHint[],
      prefetch: [] as ResourceHint[],
      preconnect: [] as ResourceHint[],
      dnsPrefetch: [] as ResourceHint[],
      modulePreload: [] as ResourceHint[],
      missingHints: [] as MissingHint[],
      unnecessaryHints: [] as MissingHint[],
    };

    // Extract resource hints from page data
    const hints = pageData.resourceHints ?? {};
    info.preload = hints.preload ?? [];
    info.prefetch = hints.prefetch ?? [];
    info.preconnect = hints.preconnect ?? [];
    info.dnsPrefetch = hints.dnsPrefetch ?? [];
    info.modulePreload = hints.modulePreload ?? [];

    // Analyze LCP element for preload opportunities. An image already preloaded (href or
    // imagesrcset) or marked fetchpriority="high" / loading="eager" in the HTML is not reported.
    const lcpUrl = lcpImageMissingPreload(pageData);
    if (lcpUrl) {
      info.missingHints.push({
        url: lcpUrl,
        type: 'preload',
        reason: 'LCP image not preloaded',
      });
      issues.push({
        message: 'LCP image not preloaded',
        detail: `The Largest Contentful Paint image (${getFileNameFromUrl(lcpUrl)}) is neither preloaded nor marked fetchpriority="high", so the browser may find it late. Add fetchpriority="high" to the image, or: <link rel="preload" as="image" href="${lcpUrl}">`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Check for critical fonts
    const fonts = (pageData.fonts ?? []) as { url: string; critical?: boolean; usedAboveFold?: boolean }[];
    const criticalFonts = fonts.filter((f) => f.critical ?? f.usedAboveFold);
    for (const font of criticalFonts) {
      if (!this.isPreloaded(font.url, info.preload)) {
        info.missingHints.push({
          url: font.url,
          type: 'preload',
          reason: 'Critical font not preloaded',
        });
        warnings.push({
          message: 'Critical font not preloaded',
          detail: `Font "${getFileNameFromUrl(font.url)}" is used above the fold but not preloaded. Add: <link rel="preload" as="font" href="${font.url}" crossorigin>`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Check for third-party origins that should have preconnect
    const thirdPartyOrigins = this.extractThirdPartyOrigins(pageData, url);
    const criticalOrigins = thirdPartyOrigins.filter((o) => o.critical);
    const connectedOrigins = new Set([
      ...info.preconnect.map((p) => getOrigin(p.href ?? '')),
      ...info.dnsPrefetch.map((p) => getOrigin(p.href ?? '')),
    ]);

    for (const origin of criticalOrigins) {
      if (!connectedOrigins.has(origin.origin)) {
        info.missingHints.push({
          url: origin.origin,
          type: 'preconnect',
          reason: origin.reason,
        });
        warnings.push({
          message: 'Critical third-party origin lacks preconnect',
          detail: `${origin.origin} (${origin.reason}) should use preconnect. Add: <link rel="preconnect" href="${origin.origin}">`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Check for unnecessary preloads (not used within 3s)
    const unusedPreloads = info.preload.filter((p) => {
      const href = p.href ?? '';
      return pageData.unusedPreloads?.some((up) => up.url === href);
    });

    if (unusedPreloads.length > 0) {
      info.unnecessaryHints = unusedPreloads.map((p) => ({
        url: p.href ?? '',
        type: 'preload',
        reason: 'Not used within 3 seconds',
      }));
      warnings.push({
        message: 'Unused preload hints detected',
        detail: `${unusedPreloads.length} preloaded resources not used within 3 seconds: ${unusedPreloads
          .slice(0, 3)
          .map((p) => getFileNameFromUrl(p.href ?? ''))
          .join(', ')}. Remove or defer these preloads.`,
        severity: SEVERITY.LOW,
      });
    }

    // Check preload 'as' attribute
    for (const preload of info.preload) {
      if (!preload.as && typeof preload === 'object') {
        warnings.push({
          message: 'Preload missing "as" attribute',
          detail: `Preload for "${getFileNameFromUrl(preload.href ?? '')}" lacks 'as' attribute. Browser may not prioritize correctly.`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Check for crossorigin on font preloads
    for (const preload of info.preload) {
      if (preload.as === 'font' && !preload.crossorigin) {
        warnings.push({
          message: 'Font preload missing crossorigin',
          detail: `Font preload "${getFileNameFromUrl(preload.href ?? '')}" needs crossorigin attribute to work correctly.`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Summary
    const hasAnyHints =
      info.preload.length + info.prefetch.length + info.preconnect.length + info.dnsPrefetch.length > 0;
    if (!hasAnyHints && (pageData.resources?.length ?? 0) > 10) {
      warnings.push({
        message: 'No resource hints detected',
        detail:
          'Page has no preload, prefetch, preconnect, or dns-prefetch hints. Consider adding hints for critical resources.',
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, info };
  }

  /**
   * Check if URL is preloaded
   */
  static isPreloaded(url: string, preloads: ResourceHint[]) {
    return preloads.some((p) => {
      // An empty href must never count as a match — anyString.includes('') is true.
      if (sameResource(p.href ?? '', url)) return true;
      const candidates = Array.isArray(p.imagesrcset) ? (p.imagesrcset as string[]) : [];
      return candidates.some((c) => sameResource(c, url));
    });
  }

  /**
   * Extract third-party origins from page resources
   */
  static extractThirdPartyOrigins(pageData: PageInfo, pageUrl: string) {
    const origins = new Map();
    const pageOrigin = getOrigin(pageUrl);

    const resources = pageData.resources ?? [];
    for (const resource of resources) {
      const resourceOrigin = getOrigin(resource.url ?? '');
      if (resourceOrigin && resourceOrigin !== pageOrigin) {
        if (!origins.has(resourceOrigin)) {
          origins.set(resourceOrigin, {
            origin: resourceOrigin,
            count: 0,
            types: new Set(),
            critical: false,
            reason: '',
          });
        }
        const entry = origins.get(resourceOrigin);
        entry.count++;
        entry.types.add(resource.type ?? 'unknown');

        // Mark as critical if it's a render-blocking resource or font
        if (
          resource.renderBlocking ||
          resource.type === 'font' ||
          (resource.type === 'script' && !resource.async && !resource.defer)
        ) {
          entry.critical = true;
          entry.reason = resource.type === 'font' ? 'fonts' : 'render-blocking resources';
        }
      }
    }

    // Also check for analytics/tracking origins
    const knownCriticalDomains = [
      { pattern: /google-analytics\.com/, reason: 'analytics' },
      { pattern: /googletagmanager\.com/, reason: 'tag manager' },
      { pattern: /fonts\.googleapis\.com/, reason: 'Google Fonts' },
      { pattern: /fonts\.gstatic\.com/, reason: 'Google Fonts files' },
      { pattern: /cdnjs\.cloudflare\.com/, reason: 'CDN resources' },
      { pattern: /cdn\.jsdelivr\.net/, reason: 'CDN resources' },
      { pattern: /unpkg\.com/, reason: 'CDN resources' },
    ];

    for (const [origin, entry] of origins) {
      for (const known of knownCriticalDomains) {
        if (known.pattern.test(origin)) {
          entry.critical = true;
          entry.reason = known.reason;
          break;
        }
      }
    }

    return Array.from(origins.values());
  }

  /**
   * Analyze resource hints across the site
   * @param {object} pages - All pages data
   * @returns {object} Site-wide analysis
   */
  static analyzeSiteWide(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const stats = {
      pagesWithHints: 0,
      pagesWithoutHints: 0,
      totalPreloads: 0,
      totalPrefetch: 0,
      totalPreconnect: 0,
      totalDnsPrefetch: 0,
      pagesWithLcpPreload: 0,
      pagesWithMissingLcpPreload: 0,
    };

    const commonMissingHints = new Map();
    const missingLcpPreloadUrls: string[] = [];
    const pagesWithoutHintsUrls: string[] = [];

    for (const [url, pageData] of Object.entries(pages)) {
      const hints = pageData.resourceHints ?? {};
      const hasHints =
        (hints.preload?.length ?? 0) +
          (hints.prefetch?.length ?? 0) +
          (hints.preconnect?.length ?? 0) +
          (hints.dnsPrefetch?.length ?? 0) >
        0;

      if (hasHints) {
        stats.pagesWithHints++;
        stats.totalPreloads += hints.preload?.length ?? 0;
        stats.totalPrefetch += hints.prefetch?.length ?? 0;
        stats.totalPreconnect += hints.preconnect?.length ?? 0;
        stats.totalDnsPrefetch += hints.dnsPrefetch?.length ?? 0;
      } else {
        stats.pagesWithoutHints++;
        pagesWithoutHintsUrls.push(url);
      }

      // Check LCP preload (same rule as the per-page finding)
      const lcpUrl = (pageData.lcpUrl ?? pageData.vitals?.lcpUrl) as string | undefined;
      if (lcpUrl) {
        const missing = lcpImageMissingPreload(pageData);
        if (missing) {
          stats.pagesWithMissingLcpPreload++;
          missingLcpPreloadUrls.push(url);
          // Track common missing hints
          const key = getFileNameFromUrl(missing);
          incrementCounter(commonMissingHints, key);
        } else if (this.isPreloaded(lcpUrl, (hints as CollectedResourceHints).preload ?? [])) {
          stats.pagesWithLcpPreload++;
        }
      }
    }

    const totalPages = Object.keys(pages).length;

    // Site-wide issues
    if (stats.pagesWithoutHints > totalPages * 0.5) {
      warnings.push({
        message: 'Most pages lack resource hints',
        detail: `${stats.pagesWithoutHints}/${totalPages} pages have no preload, prefetch, or preconnect hints. Consider adding hints for critical resources.${withPages('Pages', pagesWithoutHintsUrls)}`,
        severity: SEVERITY.MEDIUM,
      });
    }

    if (stats.pagesWithMissingLcpPreload > 0) {
      issues.push({
        message: 'LCP images not preloaded across site',
        detail: `${stats.pagesWithMissingLcpPreload} pages have an LCP image that is neither preloaded nor marked fetchpriority="high". Letting the browser fetch it early can improve LCP.${withPages('Pages', missingLcpPreloadUrls)}`,
        severity: SEVERITY.MEDIUM,
        pages: stats.pagesWithMissingLcpPreload,
      });
    }

    // Report commonly missing hints
    const topMissing = Array.from(commonMissingHints.entries())
      .sort((a, b) => (b[1] as number) - (a[1] as number))
      .slice(0, 5);

    if (topMissing.length > 0) {
      warnings.push({
        message: 'Common resources that could be preloaded',
        detail: `Frequently used resources without preload: ${topMissing.map(([name, count]) => `${name} (${count} pages)`).join(', ')}`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, stats };
  }
}

export { ResourceHintsAnalyzer };
