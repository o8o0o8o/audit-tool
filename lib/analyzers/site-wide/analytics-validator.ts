import { SEVERITY } from '../../constants';
import { calcPercent, escapeHtml, incrementCounter } from '../../utils';
import type { Issue, PageInfo } from '../../types';
import { pageLinks, withPages } from '../../utils/page-links';
import { isPlaceholderTagId } from '../analytics/analytics-tracking-analyzer';

type IdKind = 'ga4' | 'gtm' | 'ua';

/**
 * Pages grouped by the set of IDs of one kind they carry (pages with none are left out: that is
 * coverage, not inconsistency). Largest group first.
 */
export function groupPagesByIdSet(
  allPages: Record<string, PageInfo>,
  kind: IdKind,
): { ids: string[]; urls: string[] }[] {
  const groups = new Map<string, { ids: string[]; urls: string[] }>();
  for (const [url, page] of Object.entries(allPages)) {
    const raw = (page.analytics?.trackingIds?.[kind] ?? []) as string[];
    const ids = [...new Set(raw.map((i) => i.toUpperCase()).filter((i) => !isPlaceholderTagId(i)))].sort();
    if (!ids.length) continue;
    const key = ids.join(',');
    const g = groups.get(key) ?? { ids, urls: [] };
    g.urls.push(url);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.urls.length - a.urls.length || a.ids.join().localeCompare(b.ids.join()));
}

/** One "Inconsistent … IDs across pages" finding when pages carry different ID sets, else null. */
function inconsistentIdsIssue(
  allPages: Record<string, PageInfo>,
  kind: IdKind,
  message: string,
  what: string,
): Issue | null {
  const groups = groupPagesByIdSet(allPages, kind);
  if (groups.length < 2) return null;
  const list = groups
    .slice(0, 6)
    .map((g) => `<li>${g.ids.join(' + ')}: ${g.urls.length} page(s), e.g. ${pageLinks(g.urls, 3)}</li>`)
    .join('');
  const more = groups.length > 6 ? `<li>and ${groups.length - 6} more combination(s)</li>` : '';
  const outside = groups.slice(1).reduce((n, g) => n + g.urls.length, 0);
  return {
    message,
    detail: `Pages carry different ${what}: ${outside} page(s) differ from the most common set. If this is not intended (a second property for one section, a leftover test ID), data is split or missing in your reports:<ul>${list}${more}</ul>`,
    severity: SEVERITY.MEDIUM,
    pages: outside,
  };
}

/** Upper-cased real (non-placeholder) IDs of one kind on a page. */
function pageIds(page: PageInfo, kind: IdKind): string[] {
  const raw = (page.analytics?.trackingIds?.[kind] ?? []) as string[];
  return raw.map((i) => i.toUpperCase()).filter((i) => !isPlaceholderTagId(i));
}

/**
 * URLs of the pages that run GA4. A GA4 ID is read from the page after load, and a tag manager can
 * add it later than that, so a page also counts when it sent a GA4 hit (network log) or loads a GTM
 * container that runs GA4 on another page of the site.
 */
export function ga4CoveredPages(allPages: Record<string, PageInfo>): Set<string> {
  const covered = new Set<string>();
  const ga4Containers = new Set<string>();
  for (const [url, page] of Object.entries(allPages)) {
    if (!page.analytics) continue;
    if (page.analytics.hasGA4 || (page.tagRuntime?.ga4Ids?.length ?? 0) > 0) {
      covered.add(url);
      for (const id of pageIds(page, 'gtm')) ga4Containers.add(id);
    }
  }
  for (const [url, page] of Object.entries(allPages)) {
    if (!page.analytics || covered.has(url)) continue;
    if (pageIds(page, 'gtm').some((id) => ga4Containers.has(id))) covered.add(url);
  }
  return covered;
}

/**
 * Site-wide Analytics Validator
 * Analyzes analytics and tracking implementation across all pages.
 */
class AnalyticsValidator {
  /**
   * Validate analytics implementation across all pages.
   *
   * @param {Object} allPages - Object containing all page data { url: pageData }
   * @returns {Object} { issues: [], warnings: [], coverageStats: {}, trackingIds: {} }
   */
  static validateAnalyticsImplementation(allPages: Record<string, PageInfo>) {
    console.log('\nAnalyzing analytics and tracking implementation across pages...');

    const analyticsStats = {
      pagesWithGA4: 0,
      pagesWithUA: 0,
      pagesWithGTM: 0,
      pagesWithFacebookPixel: 0,
      pagesWithLinkedIn: 0,
      pagesWithTwitter: 0,
      pagesWithTikTok: 0,
      pagesWithPinterest: 0,
      pagesWithHotjar: 0,
      pagesWithClarity: 0,
      pagesWithoutAnalytics: 0,
      pagesWithCookieConsent: 0,
      pagesWithPrivacyPolicy: 0,
      ga4Ids: new Map(), // ID -> count
      uaIds: new Map(),
      gtmIds: new Map(),
      consentTools: new Map(), // tool name -> count
      totalIssues: 0,
      totalWarnings: 0,
    };

    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    let pagesAnalyzed = 0;
    const pagesWithoutConsent: string[] = [];
    // Measured on each page by the cookie consent check: tracking cookies present on load.
    const cookiePagesWithoutConsent: string[] = [];
    const trackingCookieNames = new Set<string>();
    const pagesWithPrivacy: string[] = [];
    const pagesWithoutPrivacy: string[] = [];
    const ga4Covered = ga4CoveredPages(allPages);

    // Analyze each page's analytics data
    for (const url in allPages) {
      const page = allPages[url];

      if (!page.analytics) continue;

      pagesAnalyzed++;
      const analytics = page.analytics;

      // Track coverage
      if (ga4Covered.has(url)) analyticsStats.pagesWithGA4++;
      if (analytics.hasUniversalAnalytics) analyticsStats.pagesWithUA++;
      if (analytics.hasGTM) analyticsStats.pagesWithGTM++;
      if (analytics.hasFacebookPixel) analyticsStats.pagesWithFacebookPixel++;
      if (analytics.hasLinkedInTag) analyticsStats.pagesWithLinkedIn++;
      if (analytics.hasTwitterPixel) analyticsStats.pagesWithTwitter++;
      if (analytics.hasTikTokPixel) analyticsStats.pagesWithTikTok++;
      if (analytics.hasPinterestTag) analyticsStats.pagesWithPinterest++;
      if (analytics.hasHotjar) analyticsStats.pagesWithHotjar++;
      if (analytics.hasMicrosoftClarity) analyticsStats.pagesWithClarity++;

      // A consent prompt seen by either check (tool markup here, or the rendered banner).
      const hasConsent = analytics.hasCookieConsent || page.consentData?.hasConsentBanner === true;
      const trackingCookies = page.consentData?.cookiesBeforeConsent ?? [];
      if (!hasConsent) {
        pagesWithoutConsent.push(url);
        if (trackingCookies.length) {
          cookiePagesWithoutConsent.push(url);
          for (const name of trackingCookies) trackingCookieNames.add(name);
        }
      }
      (analytics.hasPrivacyPolicy ? pagesWithPrivacy : pagesWithoutPrivacy).push(url);
      if (hasConsent) {
        analyticsStats.pagesWithCookieConsent++;
        if (analytics.consentTool) {
          incrementCounter(analyticsStats.consentTools, analytics.consentTool);
        }
      }

      if (analytics.hasPrivacyPolicy) analyticsStats.pagesWithPrivacyPolicy++;

      const hasAnyTracking =
        analytics.hasGA4 ||
        analytics.hasUniversalAnalytics ||
        analytics.hasGTM ||
        analytics.hasFacebookPixel ||
        analytics.hasLinkedInTag ||
        analytics.hasTwitterPixel ||
        analytics.hasTikTokPixel ||
        analytics.hasPinterestTag;

      if (!hasAnyTracking) {
        analyticsStats.pagesWithoutAnalytics++;
      }

      // Track unique tracking IDs (handle missing/undefined trackingIds)
      const trackingIds = analytics.trackingIds || {};
      (trackingIds.ga4 || []).forEach((id: string) => {
        incrementCounter(analyticsStats.ga4Ids, id);
      });

      (trackingIds.ua || []).forEach((id: string) => {
        incrementCounter(analyticsStats.uaIds, id);
      });

      (trackingIds.gtm || []).forEach((id: string) => {
        incrementCounter(analyticsStats.gtmIds, id);
      });

      // Count issues and warnings
      analyticsStats.totalIssues += analytics.issues?.length || 0;
      analyticsStats.totalWarnings += analytics.warnings?.length || 0;
    }

    const totalPages = pagesAnalyzed;
    const ga4Coverage = calcPercent(analyticsStats.pagesWithGA4, totalPages);
    const gtmCoverage = calcPercent(analyticsStats.pagesWithGTM, totalPages);
    const consentCoverage = calcPercent(analyticsStats.pagesWithCookieConsent, totalPages);

    console.log(`GA4 coverage: ${analyticsStats.pagesWithGA4}/${totalPages} pages (${ga4Coverage}%)`);
    console.log(`GTM coverage: ${analyticsStats.pagesWithGTM}/${totalPages} pages (${gtmCoverage}%)`);
    console.log(
      `Cookie consent coverage: ${analyticsStats.pagesWithCookieConsent}/${totalPages} pages (${consentCoverage}%)`,
    );

    // Report 1: Pages without any analytics
    if (analyticsStats.pagesWithoutAnalytics > totalPages * 0.1 && totalPages > 10) {
      issues.push({
        message: `Many pages missing analytics`,
        detail: `${analyticsStats.pagesWithoutAnalytics} page(s) (${calcPercent(analyticsStats.pagesWithoutAnalytics, totalPages)}%) have no analytics or tracking tools. Consider adding GA4 for visitor insights.`,
        severity: SEVERITY.MEDIUM,
        pages: analyticsStats.pagesWithoutAnalytics,
      });
    }

    // Reports 2-4: pages carrying different ID sets. Every page carrying the same two IDs (a
    // roll-up property, a second container) is consistent; IDs come only from tag contexts.
    for (const [kind, message, what] of [
      ['ga4', 'Inconsistent GA4 measurement IDs across pages', 'GA4 measurement IDs'],
      ['gtm', 'Inconsistent GTM container IDs across pages', 'Google Tag Manager containers'],
      ['ua', 'Inconsistent Universal Analytics IDs across pages', 'Universal Analytics IDs'],
    ] as const) {
      const issue = inconsistentIdsIssue(allPages, kind, message, what);
      if (issue) issues.push(issue);
    }

    // Report 5: Low GA4 coverage
    // A site with no GA4 at all is not "low coverage" (it may use other analytics). A page runs GA4
    // when it carries the ID, sent a hit, or loads a GTM container that runs GA4 elsewhere.
    if (analyticsStats.pagesWithGA4 > 0 && ga4Coverage < 90 && totalPages > 10) {
      issues.push({
        message: `Low GA4 coverage across site`,
        detail: `Only ${ga4Coverage}% of pages (${analyticsStats.pagesWithGA4}/${totalPages}) run GA4: on the others no GA4 ID, no GA4 hit and no Google Tag Manager container that runs GA4 on other pages was seen. Ensure all pages load your analytics tag.`,
        severity: SEVERITY.HIGH,
        pages: totalPages - analyticsStats.pagesWithGA4,
      });
    }

    // Report 6: Cookie consent coverage issues. Decided from the tracking cookies measured on each
    // page, not from tracking scripts alone: a tag that waits for consent (or sets no cookies) is
    // not a cookie set without consent.
    const hasTracking =
      analyticsStats.pagesWithGA4 > 0 ||
      analyticsStats.pagesWithUA > 0 ||
      analyticsStats.pagesWithGTM > 0 ||
      analyticsStats.pagesWithFacebookPixel > 0;
    const cookieNames = [...trackingCookieNames].sort().slice(0, 5).join(', ');
    const REGION_CAVEAT =
      ' A consent prompt shown only to visitors in some regions (for example only in the EU) may not appear from the location this scan ran from.';

    if (cookiePagesWithoutConsent.length > 0 && analyticsStats.pagesWithCookieConsent === 0) {
      // No page has consent at all: nothing is "inconsistent", the banner is missing.
      issues.push({
        message: 'Tracking cookies without consent banner',
        detail: `Tracking cookies (${cookieNames}) are set on ${cookiePagesWithoutConsent.length} of ${totalPages} page(s) without consent, and none of the pages shows a cookie consent prompt. Under GDPR and the ePrivacy rules, analytics and advertising cookies need the visitor's consent before they are set.${REGION_CAVEAT}${withPages('Pages', cookiePagesWithoutConsent)}`,
        severity: SEVERITY.HIGH,
        // The per-page cookie-consent analyzer counts these pages under the same title too.
        pages: cookiePagesWithoutConsent.length,
        pagesOverlap: true,
      });
    } else if (cookiePagesWithoutConsent.length > 0 && consentCoverage < 80) {
      issues.push({
        message: `Inconsistent cookie consent implementation`,
        detail: `Only ${consentCoverage}% of pages (${analyticsStats.pagesWithCookieConsent}/${totalPages}) show a cookie consent prompt, and on ${cookiePagesWithoutConsent.length} page(s) without one tracking cookies (${cookieNames}) are set. Under GDPR and the ePrivacy rules, consent is needed on every page that sets them.${REGION_CAVEAT}${withPages('Pages without a prompt that set tracking cookies', cookiePagesWithoutConsent)}`,
        severity: SEVERITY.MEDIUM,
        // CookieConsentAnalyzer.analyzeSiteWide reports the same title about the same pages.
        pages: cookiePagesWithoutConsent.length,
        pagesOverlap: true,
      });
    }

    // Report 7: Multiple consent tools detected. Only named tools count: "Custom/Unknown" is a
    // generic text match (it also fires on a page that merely mentions cookies), not a second tool.
    const namedConsentTools = Array.from(analyticsStats.consentTools.entries()).filter(
      ([tool]) => !/custom|unknown/i.test(tool),
    );
    if (namedConsentTools.length > 1) {
      const toolsList = namedConsentTools
        .map(([tool, count]) => `<li>${escapeHtml(tool)}: ${count} page(s)</li>`)
        .join('');

      issues.push({
        message: `Multiple cookie consent tools detected`,
        detail: `Found ${namedConsentTools.length} different consent tools across your site. Use one consistent solution:<ul>${toolsList}</ul>`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Report 8: Both UA and GA4 detected (migration check)
    if (analyticsStats.pagesWithUA > 0 && analyticsStats.pagesWithGA4 > 0) {
      const uaCoverage = calcPercent(analyticsStats.pagesWithUA, totalPages);
      issues.push({
        message: `Both Universal Analytics and GA4 detected`,
        detail: `Your site has both UA (${uaCoverage}% coverage) and GA4 (${ga4Coverage}% coverage). Universal Analytics stopped collecting data in July 2024. Complete migration to GA4 and remove UA code.`,
        severity: SEVERITY.HIGH,
      });
    } else if (analyticsStats.pagesWithUA > 0 && analyticsStats.pagesWithGA4 === 0) {
      issues.push({
        message: `Still using Universal Analytics only`,
        detail: `Your site only uses Universal Analytics, which stopped collecting data in July 2024. Migrate to GA4 immediately to continue tracking visitors.`,
        severity: SEVERITY.CRITICAL,
      });
    }

    // Report 9: Privacy policy coverage
    if (hasTracking) {
      const privacyCoverage = calcPercent(analyticsStats.pagesWithPrivacyPolicy, totalPages);
      if (privacyCoverage < 80) {
        issues.push({
          message: `Privacy policy link missing on many pages`,
          detail: `Your site uses tracking but only ${privacyCoverage}% of pages (${analyticsStats.pagesWithPrivacyPolicy}/${totalPages}) have a privacy policy link. Privacy laws such as GDPR require you to tell visitors how their data is used; a link in the shared footer makes the policy easy to find from every page.${
            pagesWithPrivacy.length > 0 && pagesWithPrivacy.length <= 10
              ? withPages('Only these pages have one', pagesWithPrivacy)
              : ''
          }${withPages('Pages without it', pagesWithoutPrivacy)}`,
          severity: SEVERITY.HIGH,
          pages: pagesWithoutPrivacy.length,
        });
      }
    }

    console.log(`Unique GA4 IDs: ${analyticsStats.ga4Ids.size}`);
    console.log(`Unique GTM containers: ${analyticsStats.gtmIds.size}`);
    console.log(`Total analytics issues: ${analyticsStats.totalIssues}`);

    return {
      issues,
      warnings,
      coverageStats: {
        ga4Coverage,
        gtmCoverage,
        consentCoverage,
        pagesWithGA4: analyticsStats.pagesWithGA4,
        pagesWithUA: analyticsStats.pagesWithUA,
        pagesWithGTM: analyticsStats.pagesWithGTM,
        pagesWithoutAnalytics: analyticsStats.pagesWithoutAnalytics,
        pagesWithCookieConsent: analyticsStats.pagesWithCookieConsent,
        pagesWithPrivacyPolicy: analyticsStats.pagesWithPrivacyPolicy,
        totalPages,
      },
      trackingIds: {
        uniqueGA4Ids: analyticsStats.ga4Ids.size,
        uniqueUAIds: analyticsStats.uaIds.size,
        uniqueGTMIds: analyticsStats.gtmIds.size,
        ga4Ids: Array.from(analyticsStats.ga4Ids.keys()),
        uaIds: Array.from(analyticsStats.uaIds.keys()),
        gtmIds: Array.from(analyticsStats.gtmIds.keys()),
        consentTools: Array.from(analyticsStats.consentTools.keys()),
        trackingTools: {
          ga4: analyticsStats.pagesWithGA4,
          ua: analyticsStats.pagesWithUA,
          gtm: analyticsStats.pagesWithGTM,
          facebook: analyticsStats.pagesWithFacebookPixel,
          linkedin: analyticsStats.pagesWithLinkedIn,
          twitter: analyticsStats.pagesWithTwitter,
          tiktok: analyticsStats.pagesWithTikTok,
          pinterest: analyticsStats.pagesWithPinterest,
          hotjar: analyticsStats.pagesWithHotjar,
          clarity: analyticsStats.pagesWithClarity,
        },
        totalIssues: analyticsStats.totalIssues,
        totalWarnings: analyticsStats.totalWarnings,
      },
    };
  }
}

export { AnalyticsValidator };
