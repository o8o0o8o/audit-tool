/**
 * Issue catalog — maps known issue titles to {tier, category}.
 *
 * Tier follows the industry-standard 3-tier model (Ahrefs / Semrush / GSC /
 * Screaming Frog): Error / Warning / Notice. Only Error-tier issues move the
 * SEO and Best-Practices scores; Warnings + Notices are surfaced as
 * diagnostic information.
 *
 * Tier assignments reflect cross-tool consensus where it exists. For issues
 * not in the catalog, classifyIssue() falls back to the analyzer-reported
 * severity (critical/high → error, medium → warning, low → notice) and infers
 * category from keywords.
 */

import type { SeverityLevel } from '../types';
import { isFindingKind } from '../constants';
import { isAgenticFinding } from '../analyzers/agentic/agentic-checks';
import { isVisualFinding } from '../phase2/categorize';

export type IssueTier = 'error' | 'warning' | 'notice';
/**
 * `agentic` (the agentic browsing checks, scored by their own agentic score) and `ux` (the opt-in
 * visual checks) are never counted in the SEO or Technical score.
 */
export type IssueCategory = 'seo' | 'performance' | 'accessibility' | 'security' | 'technical' | 'agentic' | 'ux';

export interface IssueDescriptor {
  tier: IssueTier;
  category: IssueCategory;
}

/** Severity → tier when the issue isn't in the catalog. */
export function severityToTier(severity: SeverityLevel | string | undefined): IssueTier {
  if (severity === 'critical' || severity === 'high') return 'error';
  if (severity === 'medium') return 'warning';
  return 'notice';
}

/**
 * Canonical catalog of issue titles → metadata. Add entries here when the
 * default severity-based classification is wrong for a given check.
 *
 * Title format mirrors what analyzers emit to `analysisData.details` (the
 * "general error" string passed to saveError()).
 */
export const ISSUE_CATALOG: Record<string, IssueDescriptor> = {
  // ─── Visual ───────────────────────────────────────────────────────────────
  // The opt-in visual checks (--visual) are reported in the UX section and never scored: a run
  // with them must not score lower than the same site without them.
  'Broken images detected': { tier: 'error', category: 'ux' },
  'Failed image or media requests': { tier: 'warning', category: 'ux' },
  'Images upscaled beyond natural resolution': { tier: 'notice', category: 'performance' },
  'CSS background images upscaled beyond natural resolution': { tier: 'notice', category: 'performance' },
  'Unrendered template tokens in page text': { tier: 'error', category: 'ux' },
  'Raw HTML or JSX code shown as page text': { tier: 'error', category: 'ux' },
  'Placeholder text (lorem ipsum) on page': { tier: 'warning', category: 'ux' },
  'Garbled characters (mojibake) in page text': { tier: 'warning', category: 'ux' },
  'Text clipped by its container': { tier: 'notice', category: 'ux' },
  'Text overlaps other text': { tier: 'warning', category: 'ux' },
  'Image stretched out of proportion': { tier: 'warning', category: 'ux' },
  'In-page link points to a missing section': { tier: 'notice', category: 'ux' },
  'Duplicate entries in a list': { tier: 'notice', category: 'ux' },
  'Large empty area on page': { tier: 'notice', category: 'ux' },
  'Page scrolls sideways on desktop': { tier: 'warning', category: 'ux' },
  'Menu button does not open a menu': { tier: 'error', category: 'ux' },
  'Control does not respond to a click': { tier: 'warning', category: 'ux' },
  'JavaScript error when a control is clicked': { tier: 'error', category: 'ux' },
  'Site search does not work': { tier: 'error', category: 'ux' },
  // ─── Browser-reported issues (Chrome Issues panel) ──────────────────────
  'Requests blocked by the browser (CORS)': { tier: 'warning', category: 'technical' },
  "Resources blocked by the site's own Content Security Policy": { tier: 'warning', category: 'technical' },
  'Stylesheet failed to load': { tier: 'warning', category: 'technical' },
  'Page renders in quirks mode': { tier: 'warning', category: 'technical' },
  'Page uses browser features that are deprecated': { tier: 'notice', category: 'technical' },
  // ─── Favicon / Web manifest ─────────────────────────────────────────────
  'Favicon missing': { tier: 'warning', category: 'technical' },
  'Favicon returns error status': { tier: 'warning', category: 'technical' },
  'Favicon is not an image': { tier: 'warning', category: 'technical' },
  'Favicon smaller than 48px': { tier: 'notice', category: 'technical' },
  'Web manifest failed to load': { tier: 'warning', category: 'technical' },
  'Invalid manifest JSON': { tier: 'warning', category: 'technical' },
  'Manifest icon returns 404': { tier: 'warning', category: 'technical' },
  // ─── SEO: On-page ─────────────────────────────────────────────────────────
  'Some pages have missing or empty title': { tier: 'error', category: 'seo' },
  'Some pages have missing or empty meta description': { tier: 'warning', category: 'seo' },
  'Some pages have duplicate title': { tier: 'error', category: 'seo' },
  'Some pages have duplicate description': { tier: 'warning', category: 'seo' },
  'Some pages have identical titles': { tier: 'error', category: 'seo' },
  'Some pages have identical descriptions': { tier: 'warning', category: 'seo' },
  'Duplicate page titles found': { tier: 'error', category: 'seo' },
  'Duplicate meta descriptions found': { tier: 'warning', category: 'seo' },
  'Parameterized URLs share a title': { tier: 'error', category: 'seo' },
  'Parameterized URLs share a description': { tier: 'warning', category: 'seo' },
  'Some pages have more than one h1 tag': { tier: 'warning', category: 'seo' },
  'Some pages have skipped heading levels': { tier: 'notice', category: 'seo' },
  'Some pages are missing alt attribute on images': { tier: 'warning', category: 'seo' },

  // ─── SEO: Crawl & Indexability ────────────────────────────────────────────
  'Some pages are missing canonical URL': { tier: 'error', category: 'seo' },
  "Some loc and canonical don't match": { tier: 'error', category: 'seo' },
  'Some pages are not listed in sitemap': { tier: 'warning', category: 'seo' },
  'Incorrect origin in sitemap': { tier: 'error', category: 'seo' },
  // A sitemap-index <loc> that isn't absolute risks the whole index (and every
  // nested sitemap under it) being rejected by search engines — error tier.
  'Sitemap index contains non-absolute <loc> URLs': { tier: 'error', category: 'seo' },
  // Same spec violation on a single <url><loc> — narrower blast radius (one
  // sitemap's worth of URLs, not a whole index tree) — warning tier.
  'Sitemap contains non-absolute <loc> URLs': { tier: 'warning', category: 'seo' },
  // Sitemap image/video/news extensions: offline checks in the parser, load probe in the main audit.
  'Sitemap image entries missing <image:loc>': { tier: 'warning', category: 'seo' },
  'Sitemap URLs exceed 1000 images': { tier: 'warning', category: 'seo' },
  'Sitemap video entries missing <video:thumbnail_loc>': { tier: 'warning', category: 'seo' },
  'Sitemap video entries missing <video:title>': { tier: 'warning', category: 'seo' },
  'Sitemap video entries missing <video:description>': { tier: 'warning', category: 'seo' },
  'Sitemap video entries missing <video:content_loc> and <video:player_loc>': { tier: 'warning', category: 'seo' },
  'Sitemap video entries have an invalid <video:duration>': { tier: 'notice', category: 'seo' },
  'Sitemap news entries missing <news:name>': { tier: 'warning', category: 'seo' },
  'Sitemap news entries missing <news:language>': { tier: 'warning', category: 'seo' },
  'Sitemap news entries missing <news:publication_date>': { tier: 'warning', category: 'seo' },
  'Sitemap news entries missing <news:title>': { tier: 'warning', category: 'seo' },
  'Sitemap media URLs are not absolute': { tier: 'warning', category: 'seo' },
  'Sitemap uses image/video/news tags without declaring the namespace': { tier: 'notice', category: 'seo' },
  'Sitemap image URLs fail to load': { tier: 'warning', category: 'seo' },
  'Sitemap video URLs fail to load': { tier: 'warning', category: 'seo' },
  'Some pages have redirect chains or loops': { tier: 'error', category: 'seo' },
  'Homepage redirects to another domain': { tier: 'notice', category: 'seo' },
  'Soft 404 detected': { tier: 'error', category: 'seo' },
  'Pages blocked via X-Robots-Tag header': { tier: 'error', category: 'seo' },
  'Alternates are not set for some pages': { tier: 'warning', category: 'seo' },

  // ─── SEO: Structured data ─────────────────────────────────────────────────
  'Invalid JSON-LD schema': { tier: 'error', category: 'seo' },
  'Missing structured data': { tier: 'notice', category: 'seo' },

  // ─── SEO: International ───────────────────────────────────────────────────
  'Hreflang conflicts': { tier: 'error', category: 'seo' },
  'Detected content language does not match declared language': { tier: 'warning', category: 'seo' },
  'Content-Language header mismatches html lang attribute': { tier: 'warning', category: 'seo' },

  // ─── SEO: Content ─────────────────────────────────────────────────────────
  'Some pages have very thin content': { tier: 'warning', category: 'seo' },

  // ─── Performance ──────────────────────────────────────────────────────────
  // (These reach the catalog only as a fallback signal; the perf score is
  //  computed from per-page metrics via log-normal CDF, not from issue counts.)
  'Some pages have TTFB more than 800ms': { tier: 'warning', category: 'performance' },
  'Some pages have LCP more than 2500ms': { tier: 'warning', category: 'performance' },
  'High percentage of unused JavaScript': { tier: 'warning', category: 'performance' },
  'High percentage of unused CSS': { tier: 'warning', category: 'performance' },
  'Large amount of unused code': { tier: 'warning', category: 'performance' },
  'Pages have image files larger than recommended': { tier: 'warning', category: 'performance' },
  'LCP image not preloaded': { tier: 'notice', category: 'performance' },
  'Excessive DOM size': { tier: 'warning', category: 'performance' },
  'Some pages have excessive third-party payload': { tier: 'warning', category: 'performance' },
  'Some pages have render-blocking third-party scripts': { tier: 'warning', category: 'performance' },
  'Large HTML document': { tier: 'warning', category: 'performance' },

  // ─── Security ─────────────────────────────────────────────────────────────
  'External scripts missing Subresource Integrity (SRI)': { tier: 'warning', category: 'security' },
  'Missing Permissions-Policy header': { tier: 'notice', category: 'security' },
  'Weak Content-Security-Policy directives': { tier: 'warning', category: 'security' },
  'Mixed content detected': { tier: 'error', category: 'security' },

  // ─── Accessibility ────────────────────────────────────────────────────────
  'Color contrast fails WCAG AA': { tier: 'warning', category: 'accessibility' },
  'Form inputs missing labels': { tier: 'warning', category: 'accessibility' },
  'No prefers-reduced-motion CSS support': { tier: 'notice', category: 'accessibility' },

  // ─── Best Practices (technical) ───────────────────────────────────────────
  'Critical JavaScript errors detected': { tier: 'error', category: 'technical' },
  'Intrusive interstitial/popup detected': { tier: 'warning', category: 'technical' },
  'Deprecated HTML elements found': { tier: 'notice', category: 'technical' },
  'Session ID detected in URL': { tier: 'warning', category: 'technical' },
  'Suspicious external link without nofollow': { tier: 'notice', category: 'technical' },
};

/**
 * Pattern-based overrides for findings whose titles are dynamic (embed a
 * keyword, count, or URL) and so can't be exact-matched in ISSUE_CATALOG.
 * Checked after the exact catalog, before the severity fallback. Without
 * these, a high-severity per-page variant inflates the Error tier and
 * collapses the category's URL-pass score for issues that are really
 * diagnostics (keyword overlap) or belong to another category (autoplay).
 */
const TITLE_PATTERN_OVERRIDES: Array<{ rx: RegExp; descriptor: IssueDescriptor }> = [
  // Keyword cannibalisation is a diagnostic, not a hard error (Ahrefs/Semrush
  // treat it as a warning). It also fragments into one finding per n-gram.
  { rx: /^multiple pages targeting keyword/i, descriptor: { tier: 'warning', category: 'seo' } },
  { rx: /multiple pages target the same keyword/i, descriptor: { tier: 'warning', category: 'seo' } },
  { rx: /multiple pages with similar h1 keyword/i, descriptor: { tier: 'warning', category: 'seo' } },
  { rx: /keyword cannibal/i, descriptor: { tier: 'warning', category: 'seo' } },
  // Thin content (per-page and percentage variants) — warning, mirroring the
  // catalogued "Some pages have very thin content".
  { rx: /\bvery thin content\b/i, descriptor: { tier: 'warning', category: 'seo' } },
  // Autoplay/missing media controls is an accessibility/UX concern, not an SEO error.
  { rx: /autoplay (video|media)|without pause controls/i, descriptor: { tier: 'notice', category: 'accessibility' } },
];

/**
 * Classify an issue. An agentic or visual finding is decided by its stable `kind` first (and, for
 * findings stored without one, by its message): its category is `agentic` / `ux`, never SEO or
 * Technical. Otherwise falls back to severity-based tier + keyword-based category when not
 * catalogued.
 */
export function classifyIssue(title: string, severity?: SeverityLevel | string, kind?: unknown): IssueDescriptor {
  const family = findingFamily(title, kind);
  const exact = ISSUE_CATALOG[title];
  if (family) return { tier: exact?.tier ?? severityToTier(severity), category: family };
  if (exact) return exact;
  for (const { rx, descriptor } of TITLE_PATTERN_OVERRIDES) {
    if (rx.test(title)) return descriptor;
  }
  return {
    tier: severityToTier(severity),
    category: inferCategory(title),
  };
}

/**
 * True only when a finding is *vetted* as error-tier by the catalog (an exact
 * entry or a pattern override) — i.e. a known-serious issue, not one that
 * merely inherited error-tier from a high/critical analyzer severity fallback.
 * Used by severity moderation to protect genuine errors from being demoted
 * when their category otherwise scores well.
 */
export function isCataloguedErrorTier(title: string): boolean {
  const exact = ISSUE_CATALOG[title];
  if (exact) return exact.tier === 'error';
  for (const { rx, descriptor } of TITLE_PATTERN_OVERRIDES) {
    if (rx.test(title)) return descriptor.tier === 'error';
  }
  return false;
}

const CATEGORY_PATTERNS: Array<{ category: IssueCategory; rx: RegExp }> = [
  {
    category: 'performance',
    rx: /\b(ttfb|lcp|cls|fcp|inp|tbt|cache|caching|cdn|render[- ]blocking|font|image|lazy|webp|avif|third[- ]?party|preload|prefetch|unused (javascript|css|code)|coverage|dom size|dom complexity|dom depth|dom children|page size|request count|compression|minif|critical path|service worker)\b/i,
  },
  {
    category: 'accessibility',
    rx: /\b(contrast|aria|focus indicator|keyboard|alt (text|attribute)|label|landmark|tabindex|wcag|a11y|accessibility|prefers-reduced-motion|touch target|skip link)\b/i,
  },
  {
    // Privacy and consent findings are not SEO. The security score is measured from headers and
    // cookies on each page, so these are reported but never lower the SEO score.
    category: 'security',
    rx: /\b(cookies?|consent|privacy policy|gdpr|tracking before consent)\b/i,
  },
  {
    category: 'security',
    rx: /\b(csp|content[- ]security[- ]policy|hsts|strict-transport|https|tls|ssl|sri|subresource integrity|cookie|mixed content|x-frame|frame-ancestors|permissions[- ]policy|x-content-type|cors|xss|csrf|insecure|integrity)\b/i,
  },
  {
    category: 'technical',
    rx: /\b(redirect chain|redirect loop|http error|5\d{2}|dns|ipv6|aaaa|iframe|doctype|deprecated|cms|framework|popup|interstitial|overlay|ad density|document\.write|open redirect|nameserver|spelling|misspell)\b/i,
  },
];

/** `agentic` / `ux` for an agentic-browsing or visual finding (kind first, then message), else null. */
function findingFamily(title: string, kind: unknown): 'agentic' | 'ux' | null {
  if (isFindingKind(kind)) return kind.startsWith('agentic:') ? 'agentic' : 'ux';
  const text = title.replace(/<[^>]*>/g, '').trim();
  if (isVisualFinding(text)) return 'ux';
  if (isAgenticFinding(text)) return 'agentic';
  return null;
}

function inferCategory(title: string): IssueCategory {
  for (const { category, rx } of CATEGORY_PATTERNS) {
    if (rx.test(title)) return category;
  }
  return 'seo';
}
