/**
 * Third-Party Script Analyzer
 * Quantifies third-party script impact on page load performance
 */

import { SEVERITY, THRESHOLDS } from '../../constants';
import { isFirstPartyHost, formatBytes, getHostname } from '../../utils';
import type { Issue, ChromePage, PageInfo, NetworkRequest, ThirdPartyScript } from '../../types';

interface ThirdPartyCategoryMutable {
  count: number;
  size: number;
  time: number;
  hosts: Set<string>;
}

interface ThirdPartyCategorySerialized {
  count: number;
  size: number;
  time: number;
  hosts: string[];
}

interface BlockingScript {
  src: string;
  host: string;
}

interface NetworkRequestEntry {
  size?: number;
  duration?: number;
  resourceType?: string;
  status?: number;
  [key: string]: unknown;
}

const ANALYTICS_PROVIDERS: [RegExp, string][] = [
  [/(^|\.)(google-analytics\.com|googletagmanager\.com|analytics\.google\.com)$/, 'Google Analytics / GTM'],
  [/(^|\.)clarity\.ms$/, 'Microsoft Clarity'],
  [/(^|\.)hotjar\.(com|io)$/, 'Hotjar'],
  [/(^|\.)gaug\.es$/, 'Gauges'],
  [/(^|\.)ahrefs\.com$/, 'Ahrefs Analytics'],
  [/(^|\.)cloudflareinsights\.com$/, 'Cloudflare Web Analytics'],
];

/** Vendor name for an analytics hostname (the registrable domain when unknown). */
export function analyticsProvider(host: string): string {
  const h = host.toLowerCase();
  for (const [re, name] of ANALYTICS_PROVIDERS) if (re.test(h)) return name;
  return h.split('.').slice(-2).join('.');
}

class ThirdPartyAnalyzer {
  // Known third-party categories
  static #categories = {
    analytics: [
      'google-analytics.com',
      'googletagmanager.com',
      'analytics.google.com',
      'hotjar.com',
      'clarity.ms',
      'mouseflow.com',
      'fullstory.com',
      'segment.com',
      'mixpanel.com',
      'amplitude.com',
      'heap.io',
      'plausible.io',
      'matomo',
      'piwik',
      'gaug.es',
      'analytics.ahrefs.com',
      'cloudflareinsights.com',
    ],
    advertising: [
      'doubleclick.net',
      'googlesyndication.com',
      'googleadservices.com',
      'facebook.net',
      'fbcdn.net',
      'ads-twitter.com',
      'amazon-adsystem.com',
      'criteo.com',
      'outbrain.com',
      'taboola.com',
      'adsrvr.org',
    ],
    social: [
      'facebook.com',
      'twitter.com',
      'linkedin.com',
      'pinterest.com',
      'instagram.com',
      'tiktok.com',
      'addthis.com',
      'sharethis.com',
    ],
    video: ['youtube.com', 'youtu.be', 'vimeo.com', 'wistia.com', 'vidyard.com', 'jwplayer.com', 'brightcove.com'],
    customerService: [
      'intercom.io',
      'zendesk.com',
      'drift.com',
      'crisp.chat',
      'freshdesk.com',
      'livechat.com',
      'tawk.to',
      'olark.com',
    ],
    cdn: [
      'cloudflare.com',
      'jsdelivr.net',
      'unpkg.com',
      'cdnjs.cloudflare.com',
      'bootstrapcdn.com',
      'jquery.com',
      'googleapis.com/ajax',
    ],
    fonts: ['fonts.googleapis.com', 'fonts.gstatic.com', 'use.typekit.net', 'fast.fonts.net'],
    maps: ['maps.googleapis.com', 'maps.google.com', 'mapbox.com', 'openstreetmap.org', 'leafletjs.com'],
    other: [],
  };

  /**
   * Analyze third-party scripts
   * @param {Object} chromePage - Playwright page object
   * @param {Object} requests - Network requests
   * @param {string} url - Page URL
   * @param {string} origin - Site origin
   * @returns {Object} Analysis results
   */
  static async analyze(chromePage: ChromePage, requests: NetworkRequest[], url: string, origin: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    const originHost = getHostname(origin);
    const thirdPartyBuild: {
      scripts: ThirdPartyScript[];
      totalSize: number;
      totalTime: number;
      byCategory: Record<string, ThirdPartyCategoryMutable>;
      blockingScripts: BlockingScript[];
      count: number;
    } = {
      scripts: [],
      totalSize: 0,
      totalTime: 0,
      byCategory: {},
      blockingScripts: [],
      count: 0,
    };

    // Analyze requests
    for (const [reqUrl, req] of Object.entries(requests) as unknown as [string, NetworkRequestEntry][]) {
      const reqHost = getHostname(reqUrl);
      if (!reqHost) continue; // Invalid URL, skip

      // Skip first-party requests
      if (isFirstPartyHost(reqHost, originHost)) {
        continue;
      }

      const category = this.#categorize(reqHost);
      const size = req.size ?? 0;
      const duration = req.duration ?? 0;

      const scriptInfo = {
        url: reqUrl.substring(0, 150),
        host: reqHost,
        category,
        size,
        duration,
        resourceType: (req.resourceType as string) || '',
        status: (req.status as number) || 0,
      };

      thirdPartyBuild.scripts.push(scriptInfo);
      thirdPartyBuild.totalSize += size;
      thirdPartyBuild.totalTime += duration;
      thirdPartyBuild.count++;

      // Track by category
      if (!thirdPartyBuild.byCategory[category]) {
        thirdPartyBuild.byCategory[category] = {
          count: 0,
          size: 0,
          time: 0,
          hosts: new Set(),
        };
      }
      thirdPartyBuild.byCategory[category].count++;
      thirdPartyBuild.byCategory[category].size += size;
      thirdPartyBuild.byCategory[category].time += duration;
      thirdPartyBuild.byCategory[category].hosts.add(reqHost);
    }

    // Check for render-blocking third-party scripts
    thirdPartyBuild.blockingScripts = await this.#findBlockingScripts(chromePage, originHost);

    // Convert Sets to Arrays for serialization
    const serializedByCategory: Record<string, ThirdPartyCategorySerialized> = {};
    for (const cat of Object.keys(thirdPartyBuild.byCategory)) {
      const catData = thirdPartyBuild.byCategory[cat];
      serializedByCategory[cat] = {
        count: catData.count,
        size: catData.size,
        time: catData.time,
        hosts: Array.from(catData.hosts),
      };
    }
    const thirdPartyData = {
      scripts: thirdPartyBuild.scripts,
      totalSize: thirdPartyBuild.totalSize,
      totalTime: thirdPartyBuild.totalTime,
      byCategory: serializedByCategory,
      blockingScripts: thirdPartyBuild.blockingScripts,
      count: thirdPartyBuild.count,
    };

    // Generate issues

    // Too much third-party payload. Tier-twin collapsed to ONE message
    // (report-rules.md §5): a single 'Large third-party payload' finding covers
    // both the >warning and >critical bands. The crossed band + byte size live in
    // the DETAIL, and the severity is FIXED (MEDIUM) so the aggregator's
    // first-seen-severity keying stays deterministic across crawl order.
    if (thirdPartyData.totalSize > THRESHOLDS.THIRD_PARTY_SIZE_CRITICAL) {
      warnings.push({
        message: 'Large third-party payload',
        detail: `<a href="${url}">${url}</a> loads ${formatBytes(thirdPartyData.totalSize)} from third parties (over the ${formatBytes(THRESHOLDS.THIRD_PARTY_SIZE_CRITICAL)} severe band). This significantly impacts load time.`,
        severity: SEVERITY.MEDIUM,
      });
    } else if (thirdPartyData.totalSize > THRESHOLDS.THIRD_PARTY_SIZE_WARNING) {
      warnings.push({
        message: 'Large third-party payload',
        detail: `<a href="${url}">${url}</a> loads ${formatBytes(thirdPartyData.totalSize)} from third parties (over the ${formatBytes(THRESHOLDS.THIRD_PARTY_SIZE_WARNING)} band).`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Too many third-party requests
    if (thirdPartyData.count > 50) {
      issues.push({
        message: 'Too many third-party requests',
        detail: `<a href="${url}">${url}</a> makes ${thirdPartyData.count} third-party requests. Consider reducing or deferring.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Render-blocking third-party scripts
    if (thirdPartyData.blockingScripts.length > 0) {
      issues.push({
        message: 'Render-blocking third-party scripts',
        detail: `<a href="${url}">${url}</a> has ${thirdPartyData.blockingScripts.length} render-blocking third-party script(s): ${thirdPartyData.blockingScripts
          .slice(0, 3)
          .map((s) => s.host)
          .join(', ')}. Add async or defer.`,
        severity: SEVERITY.HIGH,
      });
    }

    // Heavy advertising scripts
    const adCategory = thirdPartyData.byCategory.advertising;
    if (adCategory && adCategory.size > 300000) {
      warnings.push({
        message: 'Heavy advertising scripts',
        detail: `Advertising scripts total ${formatBytes(adCategory.size)}. Consider lazy-loading ads below the fold.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Multiple analytics providers
    // Count vendors, not hostnames: Clarity alone loads from www., scripts. and a rotating x.clarity.ms.
    const analyticsCategory = thirdPartyData.byCategory.analytics;
    const providers = [...new Set((analyticsCategory?.hosts ?? []).map(analyticsProvider))];
    if (providers.length > 3) {
      warnings.push({
        message: 'Multiple analytics providers',
        detail: `${providers.length} analytics providers detected: ${providers.join(', ')}. Consider consolidating.`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, thirdPartyData };
  }


  /**
   * Categorize a third-party host
   * @private
   */
  static #categorize(host: string) {
    for (const [category, domains] of Object.entries(this.#categories)) {
      for (const domain of domains) {
        if (host.includes(domain)) {
          return category;
        }
      }
    }
    return 'other';
  }

  /**
   * Find render-blocking third-party scripts. Chromium marks every resource that held up the first
   * render (`renderBlockingStatus: 'blocking'`, as resource-optimization-analyzer.ts reads it); a
   * script a tag manager or loader injects never blocks, even with `async = false`. Without that
   * field, parser-inserted classic scripts in the <head> without async/defer count (`async` is true
   * on a script built by createElement, so most injected scripts drop out).
   * @private
   */
  static async #findBlockingScripts(chromePage: ChromePage, originHost: string) {
    try {
      return await chromePage.evaluate((origin) => {
        const blocking: { src: string; host: string }[] = [];
        const isThirdParty = (host: string) => !host.includes(origin) && !origin.includes(host);
        const add = (src: string) => {
          try {
            const host = new URL(src).hostname;
            if (isThirdParty(host)) blocking.push({ src: src.substring(0, 100), host });
          } catch {
            // Invalid URL
          }
        };

        const timings = performance.getEntriesByType('resource') as (PerformanceResourceTiming & {
          renderBlockingStatus?: string;
        })[];
        if (timings.some((e) => typeof e.renderBlockingStatus === 'string')) {
          for (const e of timings) {
            if (e.renderBlockingStatus === 'blocking' && e.initiatorType === 'script') add(e.name);
          }
          return blocking;
        }

        for (const script of document.querySelectorAll('head script[src]')) {
          const el = script as HTMLScriptElement;
          // Module scripts are deferred by default; scripts injected after parsing never block it.
          if (!el.src || el.async || el.defer || el.type === 'module' || el.noModule) continue;
          add(el.src);
        }
        return blocking;
      }, originHost);
    } catch {
      return [];
    }
  }

  /**
   * Site-wide third-party analysis
   * @param {Object} pages - All pages
   * @returns {Object} Analysis results
   */
  static analyzeSiteWide(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    let pagesWithBlockingScripts = 0;
    const allHosts = new Set<string>();
    const categoryTotals: Record<string, { size: number; count: number }> = {};

    for (const [_url, page] of Object.entries(pages)) {
      if (page.thirdPartyData) {
        if ((page.thirdPartyData.blockingScripts?.length ?? 0) > 0) {
          pagesWithBlockingScripts++;
        }

        for (const script of page.thirdPartyData.scripts ?? []) {
          allHosts.add(script.host);
        }

        for (const [cat, data] of Object.entries(page.thirdPartyData.byCategory ?? {}) as [
          string,
          { size: number; count: number },
        ][]) {
          if (!categoryTotals[cat]) {
            categoryTotals[cat] = { size: 0, count: 0 };
          }
          categoryTotals[cat].size += data.size;
          categoryTotals[cat].count += data.count;
        }
      }
    }

    const totalPages = Object.keys(pages).length;

    if (pagesWithBlockingScripts > totalPages * 0.3) {
      issues.push({
        message: 'Many pages have render-blocking third-party scripts',
        detail: `${pagesWithBlockingScripts} of ${totalPages} pages have blocking third-party scripts. Add async/defer attributes.`,
        severity: SEVERITY.HIGH,
      });
    }

    if (allHosts.size > 30) {
      warnings.push({
        message: 'Many third-party domains used',
        detail: `Site connects to ${allHosts.size} different third-party domains. Review and reduce unnecessary services.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    return { issues, warnings };
  }
}

export { ThirdPartyAnalyzer };
