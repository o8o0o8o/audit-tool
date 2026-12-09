/**
 * Subresource Integrity (SRI) Analyzer
 * Checks that external scripts and stylesheets include integrity attributes.
 *
 * Only tags the server sends count (the served HTML when the crawler has it): a
 * tag manager or consent tool injects its scripts at run time, and the site
 * cannot put an integrity hash on those. Hosts on the site's own registrable
 * domain (cdn.example.com on www.example.com) are first party. Vendor loaders
 * that serve changing code from a fixed address (gtm.js, gtag.js, Stripe.js,
 * pixels, chat widgets, reCAPTCHA…) are left out: SRI would break them, and
 * Stripe forbids it.
 */

import { parse } from 'node-html-parser';
import { SEVERITY } from '../../constants';
import { getFileNameFromUrl } from '../../utils';
import type { Issue, ParsedPage } from '../../types';
import { orgDomain } from '../site-checks/site-checks-types';

/**
 * Third-party loaders whose content changes behind a fixed URL, so an integrity hash cannot
 * work. Matched against `host + path`.
 */
const VERSIONLESS_VENDOR_LOADERS: RegExp[] = [
  /^(?:www\.)?googletagmanager\.com\//,
  /(?:^|\.)google-analytics\.com\//,
  /(?:^|\.)googleadservices\.com\//,
  /(?:^|\.)googlesyndication\.com\//,
  /(?:^|\.)doubleclick\.net\//,
  /^(?:www\.)?google\.com\/recaptcha\//,
  /^(?:www\.)?gstatic\.com\/recaptcha\//,
  /^maps\.googleapis\.com\//,
  /^apis\.google\.com\/js\//,
  /^accounts\.google\.com\/gsi\//,
  /^js\.stripe\.com\//,
  /^(?:www\.)?paypal\.com\/sdk\//,
  /^js\.braintreegateway\.com\//,
  /^connect\.facebook\.net\//,
  /^snap\.licdn\.com\//,
  /^static\.ads-twitter\.com\//,
  /^platform\.twitter\.com\//,
  /^platform\.linkedin\.com\//,
  /^analytics\.tiktok\.com\//,
  /^s\.pinimg\.com\//,
  /(?:^|\.)hotjar\.com\//,
  /(?:^|\.)clarity\.ms\//,
  /^cdn\.segment\.com\//,
  /^js\.(?:hs-scripts|hsforms|hs-analytics|hsadspixel|hscollectedforms|usemessages|hs-banner)\.(?:com|net)\//,
  /^(?:widget\.intercom\.io|js\.intercomcdn\.com)\//,
  /^js\.driftt\.com\//,
  /^embed\.tawk\.to\//,
  /^client\.crisp\.chat\//,
  /^static\.zdassets\.com\//,
  /^challenges\.cloudflare\.com\//,
  /^static\.cloudflareinsights\.com\//,
  /(?:^|\.)hcaptcha\.com\//,
  /^cdn\.cookielaw\.org\//,
  /^consent\.cookiebot\.com\//,
  /^(?:app|web)\.usercentrics\.eu\//,
  /^cdn-cookieyes\.com\//,
  /(?:^|\.)privacy-mgmt\.com\//,
  /^(?:www\.)?youtube\.com\/(?:iframe_api|player_api)/,
  /^player\.vimeo\.com\/api\//,
];

/** True for a vendor loader that cannot carry an integrity hash (see VERSIONLESS_VENDOR_LOADERS). */
export function isVersionlessVendorLoader(src: string): boolean {
  try {
    const u = new URL(src, 'https://page.invalid');
    const key = `${u.hostname.toLowerCase()}${u.pathname}`;
    return VERSIONLESS_VENDOR_LOADERS.some((re) => re.test(key));
  } catch {
    return false;
  }
}

/**
 * True when a script or stylesheet on `pageUrl` loads from another site and is one an integrity
 * hash can protect: not same-site (same registrable domain) and not a versionless vendor loader.
 */
export function needsSri(src: string, pageUrl: string): boolean {
  if (!src || /^(?:data|blob):/i.test(src)) return false;
  try {
    const page = new URL(pageUrl);
    const u = new URL(src, page);
    if (!/^https?:$/.test(u.protocol)) return false;
    if (orgDomain(u.hostname) === orgDomain(page.hostname)) return false;
    return !isVersionlessVendorLoader(u.href);
  } catch {
    return false;
  }
}

class SRIAnalyzer {
  /**
   * @param servedHtml The HTML as the server sent it; when given, it is checked instead of the
   *   rendered DOM, so scripts injected at run time (by GTM, a consent tool…) are not counted.
   */
  static analyze(parsedPage: ParsedPage, url: string, servedHtml?: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const info: {
      externalScripts: number;
      externalStyles: number;
      scriptsWithSRI: number;
      stylesWithSRI: number;
      missingIntegrity: { tag: string; src: string }[];
    } = {
      externalScripts: 0,
      externalStyles: 0,
      scriptsWithSRI: 0,
      stylesWithSRI: 0,
      missingIntegrity: [],
    };

    try {
      new URL(url);
    } catch {
      return { issues, warnings, info };
    }

    let doc: ParsedPage = parsedPage;
    if (servedHtml?.trim()) {
      try {
        doc = parse(servedHtml) as unknown as ParsedPage;
      } catch {
        doc = parsedPage;
      }
    }

    // Check external scripts
    const scripts = doc.querySelectorAll('script[src]');
    for (const script of scripts) {
      const src = script.getAttribute('src') ?? '';
      if (!needsSri(src, url)) continue;

      info.externalScripts++;
      if (script.getAttribute('integrity')) {
        info.scriptsWithSRI++;
      } else {
        info.missingIntegrity.push({ tag: 'script', src: this.truncateUrl(src) });
      }
    }

    // Check external stylesheets
    const styles = doc.querySelectorAll('link[rel="stylesheet"][href]');
    for (const style of styles) {
      const href = style.getAttribute('href') ?? '';
      if (!needsSri(href, url)) continue;

      info.externalStyles++;
      if (style.getAttribute('integrity')) {
        info.stylesWithSRI++;
      } else {
        info.missingIntegrity.push({ tag: 'stylesheet', src: this.truncateUrl(href) });
      }
    }

    const totalExternal = info.externalScripts + info.externalStyles;
    const totalWithSRI = info.scriptsWithSRI + info.stylesWithSRI;
    const totalMissing = info.missingIntegrity.length;

    if (totalMissing > 0 && info.externalScripts > info.scriptsWithSRI) {
      const examples = info.missingIntegrity
        .filter((m) => m.tag === 'script')
        .slice(0, 3)
        .map((m) => m.src)
        .join(', ');

      issues.push({
        message: 'External scripts missing Subresource Integrity (SRI)',
        detail: `${info.externalScripts - info.scriptsWithSRI} of ${info.externalScripts} external scripts from other sites lack an integrity attribute, so a compromised CDN could change their code. Examples: ${examples}. Vendor loaders that change behind a fixed address (tag managers, payment and chat widgets) cannot use SRI and are not counted.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    if (totalMissing > 0 && info.externalStyles > info.stylesWithSRI) {
      const examples = info.missingIntegrity
        .filter((m) => m.tag === 'stylesheet')
        .slice(0, 3)
        .map((m) => m.src)
        .join(', ');

      warnings.push({
        message: 'External stylesheets missing Subresource Integrity (SRI)',
        detail: `${info.externalStyles - info.stylesWithSRI} of ${info.externalStyles} external stylesheets lack integrity attribute. Examples: ${examples}`,
        severity: SEVERITY.LOW,
      });
    }

    if (totalExternal > 0 && totalWithSRI === totalExternal) {
      // All external resources have SRI — no issue
    }

    return { issues, warnings, info };
  }

  private static truncateUrl(url: string): string {
    try {
      const parsed = new URL(url, 'https://example.com');
      return `${parsed.hostname}/${getFileNameFromUrl(url)}`;
    } catch {
      return url.substring(0, 60);
    }
  }
}

export { SRIAnalyzer };
