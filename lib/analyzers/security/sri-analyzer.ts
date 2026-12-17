/**
 * Subresource Integrity (SRI) Analyzer
 * Checks that external scripts and stylesheets include integrity attributes.
 *
 * Only tags the server sends count (the served HTML when the crawler has it): a
 * tag manager or consent tool injects its scripts at run time, and the site
 * cannot put an integrity hash on those. Hosts on the site's own registrable
 * domain (cdn.example.com on www.example.com) are first party. Only files whose
 * URL names one fixed version (an exact version or a content hash) are asked for
 * SRI: a loader that serves changing code from a fixed address (gtm.js,
 * Stripe.js, pixels, chat widgets…) would break with an integrity hash, and
 * Stripe forbids it.
 */

import { parse } from 'node-html-parser';
import { SEVERITY } from '../../constants';
import { getFileNameFromUrl } from '../../utils';
import type { Issue, ParsedPage } from '../../types';
import { orgDomain } from '../site-checks/site-checks-types';

const VERSION = String.raw`v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?`;
/** An exact version: `lodash@4.17.21`, `jquery-3.6.0.min.js`. */
const PINNED_VERSION = new RegExp(String.raw`(?:^|[@\-_.])${VERSION}(?=$|[\-_.])`, 'i');
/** A version directory, as cdnjs and unpkg use: `/ajax/libs/jquery/3.6.0/`, `/x/1.0/`. */
const VERSION_SEGMENT = /^v?\d+(?:\.\d+)+$/i;
/** A content hash in a file name: `app.3f9a1c2b.js`, `main-AB12cd34.css`. */
const HASHED_NAME = /[.\-_~]([a-zA-Z0-9]{8,})\.(?:min\.)?(?:m?js|css)$/;
/**
 * A hex content hash as a path segment: `/a1b2c3d4e5f6a7b8/app.js`. Only the last segment, or the
 * one before a file name, counts: an account ID before a loader path (`/5f1a…0d1e/default`) is not.
 */
const HEX_SEGMENT = /^(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{16,}$/i;

/**
 * True when the URL path names one fixed version of the file: an exact version (semver, or a version
 * directory) or a content hash (a hashed file name, or a hex segment last or just before the file
 * name). Only such a file always has the same bytes, so only it can carry an
 * integrity hash; a loader whose code changes behind a fixed address (gtm.js, Stripe's `/v3/`, a
 * chat widget) would break with one. The query is not read: WordPress appends its own version
 * (`?ver=6.4.2`) to every script, vendor loaders included, and IDs (`?company_id=12345678`) are not
 * hashes.
 */
export function isPinnedUrl(src: string): boolean {
  let u: URL;
  try {
    u = new URL(src, 'https://page.invalid');
  } catch {
    return false;
  }
  const segments = u.pathname.split('/').filter(Boolean);
  return hasPinnedVersion(segments) || hasContentHash(segments);
}

function hasPinnedVersion(segments: string[]): boolean {
  return segments.some((s) => VERSION_SEGMENT.test(s) || PINNED_VERSION.test(safeDecode(s)));
}

function hasContentHash(segments: string[]): boolean {
  const last = segments.at(-1) ?? '';
  if (HEX_SEGMENT.test(last)) return true;
  if (/\.[a-z0-9]+$/i.test(last) && HEX_SEGMENT.test(segments.at(-2) ?? '')) return true;
  const hash = HASHED_NAME.exec(last)?.[1];
  return !!hash && /\d/.test(hash) && /[a-z]/i.test(hash);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * True when a script or stylesheet on `pageUrl` loads from another site (not the same registrable
 * domain) and names one fixed version of the file (`isPinnedUrl`), so an integrity hash can
 * protect it.
 */
export function needsSri(src: string, pageUrl: string): boolean {
  if (!src || /^(?:data|blob):/i.test(src)) return false;
  try {
    const page = new URL(pageUrl);
    const u = new URL(src, page);
    if (!/^https?:$/.test(u.protocol)) return false;
    if (orgDomain(u.hostname) === orgDomain(page.hostname)) return false;
    return isPinnedUrl(u.href);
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
        detail: `${info.externalScripts - info.scriptsWithSRI} of ${info.externalScripts} external scripts from other sites lack an integrity attribute, so a compromised CDN could change their code. Examples: ${examples}. Only files whose address names one fixed version (an exact version number or a content hash) are counted: a loader that changes behind a fixed address cannot use SRI.`,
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
