/**
 * Cookie Consent / GDPR Analyzer
 * Checks for cookie consent implementation and basic compliance patterns
 */

import { SEVERITY, THRESHOLDS } from '../../constants';
import { detectImportantPageLinks } from '../../utils';
import type { Issue, ChromePage, ParsedPage, PageInfo, ConsentData, NetworkRequest } from '../../types';
import { withPages } from '../../utils/page-links';
import { orgDomain } from '../site-checks/site-checks-types';

interface CookieInfo {
  name: string;
  domain: string;
  isThirdParty: boolean;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  expires: number;
}

interface ConsentBannerDetection {
  detected: boolean;
  platform: string | null;
  method: string | null;
}

/** Consent-action phrases a genuine cookie banner exposes. */
const CONSENT_ACTION_RE =
  /\b(accept|agree|reject|decline|consent|allow all|manage (cookies|preferences)|cookie settings|privacy (settings|preferences))\b/i;

/**
 * Container tags a real banner uses (never a link/script/style/meta). Excludes
 * semantic landmarks `footer`/`header`/`nav` on purpose: those legitimately hold
 * policy links (a `<footer class="…gdpr…">Privacy Settings</footer>`), and
 * counting them re-introduces the very footer-link false positive this heuristic
 * was tightened to remove. A genuine consent banner is a div/aside/section/dialog.
 */
const BANNER_CONTAINER_TAGS = new Set(['div', 'aside', 'section', 'dialog', 'form']);

/**
 * Cookies that need no consent: CDN / bot-protection and load-balancer cookies (Cloudflare,
 * AWS, Akamai, Imperva, Azure, DataDome) and the consent tools' own records of the visitor's
 * choice. ePrivacy exempts what is strictly necessary to deliver the page or to remember a choice.
 */
const STRICTLY_NECESSARY_COOKIE =
  /^(?:__cf_bm|cf_clearance|__cfruid|_cfuvid|__cflb|cf_chl_.*|cf_ob_info|cf_use_ob|awsalb|awsalbcors|awsalbtg|awsalbtgcors|awselb|awselbcors|ak_bmsc|bm_sz|bm_sv|bm_mi|_abck|incap_ses_.*|visid_incap_.*|nlbi_.*|arraffinity|arraffinitysamesite|datadome|__ddg\d*_?|optanonconsent|optanonalertboxclosed|cookieconsent|cookieconsent_status|cookieyes-consent|cookiescriptconsent|cmplz_.*|didomi_token|euconsent(?:-v2)?|uc_settings|usercentrics.*|_sp_v1_.*|consentuuid|borlabs-cookie|moove_gdpr_popup|cookielawinfo-.*|viewed_cookie_policy|cky-consent)$/i;

/** True for a cookie that is strictly necessary and needs no consent (see STRICTLY_NECESSARY_COOKIE). */
export function isStrictlyNecessaryCookie(name: string): boolean {
  return STRICTLY_NECESSARY_COOKIE.test(name);
}

/** Lower-cased script/link URLs plus element ids and classes, newline-joined, for CMP fingerprinting. */
export function consentMarkupIdentifiers(parsedPage: ParsedPage): string {
  const parts: string[] = [];
  for (const el of parsedPage.querySelectorAll('script[src], link[href], [id], [class]')) {
    for (const attr of ['src', 'href', 'id', 'class']) {
      const v = el.getAttribute(attr);
      if (v) parts.push(v.toLowerCase());
    }
  }
  return parts.join('\n');
}

/**
 * Static "generic banner" heuristic (detection Method 3), extracted + hardened
 * for unit testing.
 *
 * A genuine cookie banner is a CONTAINER element that both looks banner-ish by
 * class/id AND actually exposes a consent action (Accept / Reject / Manage …).
 * The previous version matched any element whose id merely CONTAINED
 * "cookie"/"consent" (`[id*="cookie"]`, `[id*="consent"]`), so a footer
 * "Cookie Policy" LINK (`<a id="cookie-policy">`) false-positived as a banner —
 * which then mislabeled banner-less sites as "Multiple tracking cookies set
 * before consent" (a real audit FP: a site with NO banner at all). Genuine
 * visible / JS-injected banners are still caught by the Playwright visual pass
 * (Method 4), so tightening this static heuristic improves precision without
 * losing real banners.
 */
export function hasGenericConsentBanner(parsedPage: ParsedPage): boolean {
  const selectors = [
    '[class*="cookie-banner"]',
    '[class*="cookie-consent"]',
    '[class*="privacy-banner"]',
    '[class*="cc-window"]',
    '[class*="cky-consent"]',
    '[class*="gdpr"]',
    '[id*="cookie-banner"]',
    '[id*="cookie-consent"]',
    '[id*="consent-banner"]',
    '[id*="cookie-notice"]',
  ];
  for (const selector of selectors) {
    let els: ParsedPage[];
    try {
      els = parsedPage.querySelectorAll(selector);
    } catch {
      continue; // invalid selector — skip
    }
    for (const el of els) {
      const tag = (el.tagName ?? '').toLowerCase();
      if (!BANNER_CONTAINER_TAGS.has(tag)) continue; // a link/script is not a banner
      const text = (el.textContent ?? '').trim();
      // A banner surfaces a consent action; a bare styled div named "gdpr-badge"
      // with no action text is not one.
      if (text && CONSENT_ACTION_RE.test(text)) return true;
    }
  }
  return false;
}

class CookieConsentAnalyzer {
  // Common cookie consent platforms
  static #consentPlatforms = [
    { name: 'OneTrust', patterns: ['onetrust', 'optanon', 'cookiepro'] },
    { name: 'CookieBot', patterns: ['cookiebot', 'cookieconsent'] },
    { name: 'TrustArc', patterns: ['trustarc', 'truste.com', 'consent.trustarc'] },
    { name: 'Quantcast', patterns: ['quantcast', '__cmpapi'] },
    { name: 'CookieYes', patterns: ['cookieyes', 'cookie-law-info'] },
    { name: 'GDPR Cookie Consent', patterns: ['gdpr-cookie-consent', 'moove_gdpr'] },
    { name: 'Osano', patterns: ['osano'] },
    { name: 'Termly', patterns: ['termly'] },
    { name: 'iubenda', patterns: ['iubenda'] },
    { name: 'Usercentrics', patterns: ['usercentrics'] },
    { name: 'Didomi', patterns: ['didomi'] },
    { name: 'Cookie Notice', patterns: ['cookie-notice', 'cn-notice'] },
    { name: 'EU Cookie Law', patterns: ['eu-cookie-law'] },
  ];

  // Common cookie types that require consent. Names are matched as a prefix
  // (`_ga` covers `_ga_XXXX`); short names in #exactTrackingCookies only match
  // exactly, so `fr` (Facebook) no longer matches a site's own `fr_vid`.
  static #trackingCookiePatterns = [
    '_ga',
    '_gid',
    '_gat', // Google Analytics
    '_fbp', // Facebook
    '__hssc',
    '__hstc',
    'hubspotutk', // HubSpot
    '_hjid',
    '_hjsession', // Hotjar
    '_clck',
    '_clsk', // Microsoft Clarity
    'intercom-', // Intercom
    '_gcl', // Google Ads
  ];

  static #exactTrackingCookies = new Set(['fr', 'fbp', 'nid', 'ide']);

  /**
   * Analyze cookie consent implementation
   * @param {Object} chromePage - Playwright page object
   * @param {Object} parsedPage - Parsed HTML page
   * @param {Object} requests - Network requests
   * @param {string} url - Page URL
   * @returns {Object} Analysis results
   */
  static async analyze(chromePage: ChromePage, parsedPage: ParsedPage, requests: NetworkRequest[], url: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    const consentData: ConsentData & { policyLinks?: { type: string; href: string }[]; cookies?: CookieInfo[] } = {
      hasConsentBanner: false,
      consentPlatform: null,
      hasCookiePolicy: false,
      hasPrivacyPolicy: false,
      cookiesBeforeConsent: [],
      trackingBeforeConsent: [],
      totalCookies: 0,
      thirdPartyCookies: 0,
      bannerDetectionMethod: null,
    };

    // 1. Check for consent banner/platform
    const consentDetection = await this.#detectConsentBanner(chromePage, parsedPage, requests);
    consentData.hasConsentBanner = consentDetection.detected;
    consentData.consentPlatform = consentDetection.platform;
    consentData.bannerDetectionMethod = consentDetection.method;

    // 2. Check for privacy/cookie policy links (uses shared utility)
    const importantLinks = detectImportantPageLinks(parsedPage);
    consentData.hasCookiePolicy = importantLinks.hasCookiePolicy;
    consentData.hasPrivacyPolicy = importantLinks.hasPrivacyPolicy;
    consentData.policyLinks = [];
    if (importantLinks.hasPrivacyPolicy) consentData.policyLinks.push({ type: 'privacy', href: '' });
    if (importantLinks.hasCookiePolicy) consentData.policyLinks.push({ type: 'cookie', href: '' });

    // 3. Analyze cookies set on page load
    const cookieAnalysis = await this.#analyzeCookies(chromePage);
    consentData.totalCookies = cookieAnalysis.total;
    consentData.thirdPartyCookies = cookieAnalysis.thirdParty;
    consentData.cookies = cookieAnalysis.cookies;

    // 4. Check for tracking scripts before consent
    const trackingAnalysis = this.#analyzeTrackingBeforeConsent(requests, consentData.hasConsentBanner);
    consentData.trackingBeforeConsent = trackingAnalysis.trackingScripts;

    // 5. Check for tracking cookies before consent
    const trackingCookies = this.#checkTrackingCookies(cookieAnalysis.cookies);
    consentData.cookiesBeforeConsent = trackingCookies;

    // 6. Detect cookies with excessive lifespan (>365 days). Hygiene-level finding.
    const longLivedCookies = this.#findLongLivedCookies(cookieAnalysis.cookies);
    if (longLivedCookies.length > 0) {
      const examples = longLivedCookies
        .slice(0, 5)
        .map((c) => `${c.name} (${c.days} days, ${c.domain})`)
        .join(', ');
      const more = longLivedCookies.length > 5 ? ` (+${longLivedCookies.length - 5} more)` : '';
      warnings.push({
        message: 'Cookies with excessive lifespan',
        detail: `<a href="${url}">${url}</a> sets ${longLivedCookies.length} cookie(s) lasting more than ${THRESHOLDS.COOKIE_LIFESPAN_WARNING_DAYS} days. Consider shortening their expiry: ${examples}${more}.`,
        severity: SEVERITY.LOW,
      });
    }

    // Generate issues

    // No consent banner but has tracking
    if (!consentData.hasConsentBanner && trackingCookies.length > 0) {
      issues.push({
        message: 'Tracking cookies without consent banner',
        detail: `<a href="${url}">${url}</a> sets tracking cookies (${trackingCookies.slice(0, 3).join(', ')}) without visible consent mechanism. This may violate GDPR/CCPA.`,
        severity: SEVERITY.HIGH,
      });
    }

    // Has consent banner but cookies set before interaction
    if (consentData.hasConsentBanner && trackingCookies.length > 3) {
      warnings.push({
        message: 'Multiple tracking cookies set before consent',
        detail: `<a href="${url}">${url}</a> sets ${trackingCookies.length} tracking cookies before user consents. Verify consent-first implementation.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Missing privacy policy
    if (!consentData.hasPrivacyPolicy) {
      warnings.push({
        message: 'No privacy policy link found',
        detail: `<a href="${url}">${url}</a> has no visible privacy policy link. Required for GDPR/CCPA compliance.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Third-party cookies without consent
    if (consentData.thirdPartyCookies > 0 && !consentData.hasConsentBanner) {
      const names = cookieAnalysis.cookies
        .filter((c) => c.isThirdParty && !isStrictlyNecessaryCookie(c.name))
        .slice(0, 5)
        .map((c) => `${c.name} (${c.domain})`)
        .join(', ');
      warnings.push({
        message: 'Third-party cookies without consent',
        detail: `<a href="${url}">${url}</a> has ${consentData.thirdPartyCookies} third-party cookie(s) without a consent mechanism: ${names}. Strictly necessary cookies (CDN bot checks, load balancers) are not counted.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Consent banner detected but possibly not compliant
    if (consentData.hasConsentBanner && !consentData.consentPlatform) {
      warnings.push({
        message: 'Custom consent implementation detected',
        detail: `<a href="${url}">${url}</a> has a cookie banner but doesn't use a recognized consent platform. Verify it meets compliance requirements (reject option, granular control).`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, consentData };
  }

  /**
   * Detect consent banner
   * @private
   */
  static async #detectConsentBanner(
    chromePage: ChromePage,
    parsedPage: ParsedPage,
    requests: NetworkRequest[],
  ): Promise<ConsentBannerDetection> {
    const result: ConsentBannerDetection = {
      detected: false,
      platform: null,
      method: null,
    };

    // Method 1: Check for known consent platform scripts/styles.
    // `requests` is shaped as Record<url, RequestInfo> by the crawler, despite the
    // NetworkRequest[] type annotation — iterate by URL key.
    for (const reqUrl of Object.keys(requests)) {
      const lowerUrl = reqUrl.toLowerCase();
      for (const platform of this.#consentPlatforms) {
        if (platform.patterns.some((p) => lowerUrl.includes(p))) {
          result.detected = true;
          result.platform = platform.name;
          result.method = 'script-detection';
          return result;
        }
      }
    }

    // Method 2: Check markup identifiers (script/link URLs, ids, classes) — never
    // page text or comments, where words like "trusted" or an article about
    // cookieconsent would otherwise match.
    const markup = consentMarkupIdentifiers(parsedPage);
    for (const platform of this.#consentPlatforms) {
      if (platform.patterns.some((p) => markup.includes(p))) {
        result.detected = true;
        result.platform = platform.name;
        result.method = 'html-detection';
        return result;
      }
    }

    // Method 3: Generic cookie-banner patterns (hardened — see hasGenericConsentBanner).
    // Requires a container element that both looks banner-ish AND exposes a
    // consent action, so a footer "Cookie Policy" link no longer false-positives.
    if (hasGenericConsentBanner(parsedPage)) {
      result.detected = true;
      result.method = 'generic-banner';
      return result;
    }

    // Method 4: Check for visible banner via Playwright
    try {
      const hasBanner = await chromePage.evaluate(() => {
        const keywords = ['cookie', 'consent', 'privacy', 'gdpr', 'accept all', 'reject all'];
        const elements = document.querySelectorAll('div, aside, section');

        // A banner offers a consent choice. Without that, a sticky table of contents in an
        // article about cookie consent matched on its words alone.
        const ACTION =
          /^(accept|accept all|allow|allow all|agree|i agree|ok|got it|reject|reject all|decline|deny|manage|customi[sz]e|preferences|settings)\b/i;
        for (const el of elements) {
          const style = getComputedStyle(el);
          // Check if visible and fixed/sticky (common for banners)
          if (style.position === 'fixed' || style.position === 'sticky') {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || style.visibility === 'hidden') continue;
            const text = el.textContent.toLowerCase();
            if (!keywords.some((k) => text.includes(k)) || text.length >= 2000) continue;
            const hasAction = Array.from(
              el.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]'),
            ).some((b) => ACTION.test(((b as HTMLElement).innerText || (b as HTMLInputElement).value || '').trim()));
            if (hasAction) return true;
          }
        }
        return false;
      });

      if (hasBanner) {
        result.detected = true;
        result.method = 'visual-detection';
      }
    } catch {
      // Evaluation failed
    }

    return result;
  }

  // Policy link detection has been consolidated into detectImportantPageLinks() in lib/utils.ts

  /**
   * Analyze cookies
   * @private
   */
  static async #analyzeCookies(chromePage: ChromePage) {
    try {
      // Only cookies that apply to this page and its frames: the crawl shares one browser context,
      // so the full jar also holds cookies set by embeds on earlier pages (e.g. medium.com's).
      const frameUrls = chromePage
        .frames()
        .map((f) => f.url())
        .filter((u) => /^https?:/.test(u));
      if (frameUrls.length === 0) frameUrls.push(chromePage.url());
      const cookies = await chromePage.context().cookies([...new Set(frameUrls)]);

      let thirdParty = 0;
      const pageHost = new URL(chromePage.url()).hostname;
      const pageSite = orgDomain(pageHost);

      const cookieList = cookies.map((cookie) => {
        // Third party = another registrable domain (cdn.example.com is the site's own on www.example.com).
        const isThirdParty = orgDomain(cookie.domain.replace(/^\./, '')) !== pageSite;
        // Strictly necessary cookies (a CDN's bot check, a load balancer) need no consent.
        if (isThirdParty && !isStrictlyNecessaryCookie(cookie.name)) thirdParty++;

        return {
          name: cookie.name,
          domain: cookie.domain,
          isThirdParty,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          expires: cookie.expires,
        };
      });

      return {
        total: cookies.length,
        thirdParty,
        cookies: cookieList,
      };
    } catch {
      return { total: 0, thirdParty: 0, cookies: [] };
    }
  }

  /**
   * Return cookies whose expiry is more than COOKIE_LIFESPAN_WARNING_DAYS in the future.
   * Session cookies (expires === -1) are excluded.
   * @private
   */
  static #findLongLivedCookies(cookies: CookieInfo[]) {
    const nowSeconds = Date.now() / 1000;
    const thresholdSeconds = THRESHOLDS.COOKIE_LIFESPAN_WARNING_DAYS * 86400;
    const result: Array<{ name: string; domain: string; days: number }> = [];
    for (const c of cookies) {
      if (typeof c.expires !== 'number' || c.expires <= 0) continue; // session or unknown
      const lifeSeconds = c.expires - nowSeconds;
      if (lifeSeconds > thresholdSeconds) {
        result.push({
          name: c.name,
          domain: c.domain,
          days: Math.round(lifeSeconds / 86400),
        });
      }
    }
    // Longest-lived first so example list is more informative
    result.sort((a, b) => b.days - a.days);
    return result;
  }

  /**
   * Check for tracking cookies
   * @private
   */
  static #checkTrackingCookies(cookies: CookieInfo[]) {
    const trackingCookies = [];

    for (const cookie of cookies) {
      for (const pattern of this.#trackingCookiePatterns) {
        if (cookie.name.toLowerCase().startsWith(pattern)) {
          trackingCookies.push(cookie.name);
          break;
        }
      }
      if (this.#exactTrackingCookies.has(cookie.name.toLowerCase()) && !trackingCookies.includes(cookie.name)) {
        trackingCookies.push(cookie.name);
      }
    }

    return trackingCookies;
  }

  /**
   * Analyze tracking before consent
   * @private
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- requests may be NetworkRequest[] or Record<string, unknown>
  static #analyzeTrackingBeforeConsent(requests: Record<string, any>, _hasConsent: boolean) {
    const trackingScripts = [];

    const trackingDomains = [
      'google-analytics.com',
      'googletagmanager.com',
      'facebook.net',
      'hotjar.com',
      'clarity.ms',
      'segment.com',
      'mixpanel.com',
    ];

    for (const [reqUrl] of Object.entries(requests)) {
      for (const domain of trackingDomains) {
        if (reqUrl.includes(domain)) {
          trackingScripts.push(domain);
          break;
        }
      }
    }

    return { trackingScripts: [...new Set(trackingScripts)] };
  }

  /**
   * Site-wide cookie consent analysis
   * @param {Object} pages - All pages
   * @returns {Object} Analysis results
   */
  static analyzeSiteWide(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    let pagesWithConsent = 0;
    let pagesWithoutPrivacyPolicy = 0;
    const platformsUsed = new Set();

    const withoutConsentUrls: string[] = [];
    const withoutPrivacyUrls: string[] = [];
    for (const [url, page] of Object.entries(pages)) {
      if (page.consentData) {
        if (!page.consentData.hasConsentBanner) withoutConsentUrls.push(url);
        if (page.consentData.hasConsentBanner) {
          pagesWithConsent++;
          if (page.consentData.consentPlatform) {
            platformsUsed.add(page.consentData.consentPlatform);
          }
        }

        if (!page.consentData.hasPrivacyPolicy) {
          pagesWithoutPrivacyPolicy++;
          withoutPrivacyUrls.push(url);
        }
      }
    }

    const totalPages = Object.keys(pages).length;

    // Inconsistent consent implementation
    if (pagesWithConsent > 0 && pagesWithConsent < totalPages) {
      warnings.push({
        message: 'Inconsistent cookie consent implementation',
        detail: `Only ${pagesWithConsent} of ${totalPages} pages have a consent banner. Ensure consistent implementation site-wide.${withPages('Pages without it', withoutConsentUrls)}`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Multiple consent platforms (unusual)
    if (platformsUsed.size > 1) {
      warnings.push({
        message: 'Multiple consent platforms detected',
        detail: `Found ${platformsUsed.size} different consent platforms: ${Array.from(platformsUsed).join(', ')}. Consider standardizing.`,
        severity: SEVERITY.LOW,
      });
    }

    // No privacy policy on many pages
    if (pagesWithoutPrivacyPolicy > totalPages * 0.5) {
      warnings.push({
        message: 'Many pages lack privacy policy link',
        detail: `${pagesWithoutPrivacyPolicy} of ${totalPages} pages have no visible privacy policy link.${withPages('Pages', withoutPrivacyUrls)}`,
        severity: SEVERITY.MEDIUM,
      });
    }

    return { issues, warnings };
  }
}

export { CookieConsentAnalyzer };
