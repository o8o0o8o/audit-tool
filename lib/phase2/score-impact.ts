/**
 * Score-impact figures for the curated report.
 *
 * Each category section header shows its current 0–100 score; the SEO header
 * also shows the score once the section's scored issues are fixed
 * (`current → projected`), and each finding that counts toward SEO or
 * Technical shows the points fixing it is worth (`+N pts`). Both come from
 * re-running the scoring formula without the findings concerned, so they agree
 * with the score itself. Performance, Accessibility and Security are means of
 * per-page measurements (Core Web Vitals, accessibility scans, security
 * headers) that fixing one finding does not change in a way the report can
 * compute, so they carry no projection and no per-finding points.
 *
 * `scoredCategoryOf` is a keyword classifier kept for routing checks; the
 * figures use the scoring catalog's own classification (`scoredFindings` in
 * `lib/scoring/score-calculator.ts`), the one the score is computed with.
 */

/** The five categories the scoring layer actually produces a 0–100 score for. */
export type ScoredCategory = 'seo' | 'performance' | 'accessibility' | 'security' | 'technical';

export interface CategoryStatus {
  current: number;
  /** Score once the section's scored issues are fixed; `current` when it cannot be computed. */
  projected: number;
  /** projected − current. 0 when nothing can be computed or the category is at ceiling. */
  gain: number;
}

export interface ScoreImpact {
  /** Per-category current/projected, only for categories with a finite score. */
  categories: Partial<Record<ScoredCategory, CategoryStatus>>;
  /** report finding → { category, points } — only SEO / Technical findings worth ≥1 point. */
  findingLift: Map<string, { category: ScoredCategory; points: number }>;
}

const LABELS: Record<ScoredCategory, string> = {
  seo: 'SEO',
  performance: 'Performance',
  accessibility: 'Accessibility',
  security: 'Security',
  technical: 'Technical',
};

export function categoryLabel(c: ScoredCategory): string {
  return LABELS[c];
}

// ─── Reliable scored-category classifier ─────────────────────────────────────

/**
 * Ordered keyword rules. First match wins. Order matters:
 *   1. Technical *errors* — before the broad Performance `JavaScript` rule, so
 *      "Critical JavaScript errors" reads as Technical, not Performance.
 *   2. Security — before everything else so headers / SRI / cookies land on the
 *      Security score even though the legacy catalog misroutes them.
 *   3. Accessibility, 4. Performance, 5. SEO, 6. Technical (default).
 */
const RULES: Array<{ category: ScoredCategory; patterns: RegExp[] }> = [
  { category: 'security', patterns: [/^Personal data sent to Google Analytics/i, /^Consent Mode default set after/i] },
  {
    category: 'technical',
    patterns: [
      /^(?:Google tag script failed to load|Server-side tagging endpoint returns errors|Google Analytics hits fail to send|Analytics installed but no GA4 hits sent|GA4 hits sent to a property not referenced|Page views sent to multiple GA4 properties|Duplicate GA4 page_view|GA4 debug mode enabled|Meta Pixel fires duplicate PageView|dataLayer is overwritten after GTM loads|Internal links with UTM parameters|Product page sends no view_item event|Cross-domain links lack GA4 linker|Client-side navigation sends no page_view|GTM container|Many Custom HTML tags in GTM container|Low GA4 coverage across site)/i,
    ],
  },
  {
    category: 'performance',
    patterns: [
      /^(?:Cookie banner causes layout shift|Assets are served through redirects|Long-cached assets without cache-busting|Same JavaScript library loaded more than once|CDN does not cache HTML pages)/i,
    ],
  },
  {
    category: 'seo',
    patterns: [
      /^Invalid element in HTML head/i,
      /^Missing pages (?:return|redirect)/i,
      /^(?:Server and rendered HTML disagree|Most page text is hidden|Content loads only after scrolling|Product schema price not shown)/i,
      /^(?:Googlebot is served different|Requests with a Googlebot user agent|AI crawlers blocked by firewall|Homepage redirects by browser language)/i,
      /^(?:Canonical loop|Canonical chain \(|Canonical points to|Hreflang alternate points to|Faceted navigation creates|Calendar URL space|Large date-archive URL series|Sitemap lastmod|CTA link (?:points|redirects)|Structured data telephone)/i,
    ],
  },
  {
    category: 'technical',
    patterns: [
      /\b(console|JS|JavaScript)\s+errors?\b/i,
      /\bcritical\s+(JavaScript|JS|error)/i,
      /uncaught\s+(exception|error)/i,
      /runtime\s+error/i,
      /unhandled\s+(promise\s+)?rejection/i,
      /\b(?:app-)?ads\.txt/i,
    ],
  },
  {
    category: 'security',
    patterns: [
      /security\.txt/i,
      /^(?:SPF |No SPF record|Multiple SPF records|DMARC |No DMARC record|Multiple DMARC records|No DKIM key|MTA-STS |No MTA-STS|No TLS-RPT|No CAA record)/i,
      /^(?:Git repository exposed|Subversion metadata exposed|\.env file exposed|\.DS_Store file exposed|\.htpasswd file exposed|Backup or database dump|phpinfo\(\) page exposed|Directory listing enabled|Dangling CNAME)/i,
      /^Outdated JavaScript library with known vulnerabilities/i,
      /^(?:Form submits (?:over insecure HTTP|data to a third-party domain))/i,
      /(?: leaked in public JavaScript|^Google API key in public JavaScript|^Firebase Realtime Database|^Cloud storage bucket allows|^CORS reflects|^Script loaded from a domain that no longer resolves|^WordPress plugin with known|^Staging or development host)/i,
      /^(?:Trackers still run after consent|Session replay runs on pages)/i,
      /security header|Content-Security-Policy|\bCSP\b|X-Frame|X-XSS|X-Content-Type/i,
      /\bHSTS\b|Strict-Transport|Permissions-Policy|Referrer-Policy/i,
      /cross-origin (isolation|opener|embedder)|\bCOOP\b|\bCOEP\b/i,
      /Subresource Integrity|\bSRI\b/i,
      /mixed content/i,
      /\bHTTPS\b|\bTLS\b|\bSSL\b|certificate/i,
      /source maps? (exposed|in production)/i,
      /cookie/i,
      /consent/i,
      /tracking/i,
      /privacy|GDPR|CCPA/i,
    ],
  },
  {
    category: 'accessibility',
    patterns: [
      /accessibility|a11y/i,
      /\bWCAG\b/i,
      /\bARIA\b/i,
      /\balt\b|alt text|alt attribute/i,
      /color contrast/i,
      /focus state|focusable|focus order/i,
      /\blabels?\b|label for|for\/id/i,
      /form inputs?.*(label|autocomplete)/i,
      /screen reader|assistive/i,
      /keyboard|tabindex/i,
      /landmark|semantic HTML|<main>|<article>|<section>/i,
      /touch target/i,
      /captions?|transcripts?/i,
      /prefers-reduced-motion/i,
      /fieldset/i,
      /\blang attribute\b/i,
    ],
  },
  {
    category: 'performance',
    patterns: [
      /\b(LCP|CLS|INP|FCP|TTFB|TBT|TTI)\b/i,
      /core web vitals/i,
      /\bimages?\b|\bsrcset\b/i,
      /font|woff|font-display/i,
      /\bCSS\b/i,
      /\bJS\b|JavaScript/i,
      /cach(e|ing)/i,
      /render-?blocking/i,
      /preload|preconnect|prefetch|resource hints?/i,
      /bundle|payload|too many requests/i,
      /coverage|unused/i,
      /third-party (scripts?|payload|origins?|requests?|connections?)/i,
      /advertising scripts?/i,
      /compression|gzip|brotli/i,
      /page.*size is too big|excessive total image size/i,
    ],
  },
  {
    category: 'seo',
    patterns: [
      /meta tag|meta description|meta title/i,
      /\btitles?\b|\bdescriptions?\b/i,
      /heading|\bh[1-6]\b/i,
      /sitemap/i,
      /canonical/i,
      /robots\.txt|robots tag|X-Robots/i,
      /schema|structured data|JSON-LD|FAQPage|Article|Organization|Person missing/i,
      /hreflang|alternate/i,
      /\bURL\b|trailing slash/i,
      /redirect/i,
      /soft 404|status code|broken (links?|outbound)|\b404\b|\b500\b/i,
      /internal link|anchor text|PageRank|orphan|link equity|crawl budget|pagination/i,
      /open graph|og:|twitter:?card|social media tags?/i,
      /AI (?:bot|crawler)|llms\.txt|AEO/i,
      /freshness|lastmod|author|byline|YMYL|E-E-A-T/i,
      /thin content|low content|word count|text-to-HTML|duplicate|near-duplicate|similar content|keyword|topic/i,
      /indexab|noindex/i,
    ],
  },
];

export function scoredCategoryOf(message: string): ScoredCategory {
  // Strip embedded URLs first: a finding message often ends with a cited example
  // URL ("… — https://site/page"), and the `https://` scheme would otherwise
  // match the Security rule's `/\bHTTPS\b/` (or `/\bSSL\b/` etc.), misrouting an
  // SEO/crawl finding onto the Security score.
  const text = message.replace(/https?:\/\/\S+/gi, ' ');
  for (const rule of RULES) {
    if (rule.patterns.some((p) => p.test(text))) return rule.category;
  }
  return 'technical';
}

// ─── Formula re-run ───────────────────────────────────────────────────────────

/** One raw finding the SEO or Technical score is built from (`scoredFindings`). */
export interface ScoredInput {
  title: string;
  category: 'seo' | 'technical';
  /** What it multiplies its category's 0–1 score by. */
  factor: number;
}

export interface ScoreImpactInput {
  /** The category scores the report shows. */
  categoryScores: Record<string, number> | undefined;
  /** The formula's inputs: every Error-tier SEO / Technical raw finding the report's score counts. */
  scored: ScoredInput[];
  /** Report finding → the raw finding titles it stands for (merged variants, folded duplicates). */
  sources: Record<string, string[]>;
  /** Report findings listed in the section that shows each category's projection. */
  sectionFindings?: Partial<Record<ScoredCategory, string[]>>;
}

/** Product of the factors of `category`'s scored findings, leaving out `without`. */
function product(scored: ScoredInput[], category: string, without: ReadonlySet<string>): number {
  let p = 1;
  for (const f of scored) if (f.category === category && !without.has(f.title)) p *= f.factor;
  return p;
}

/**
 * Build the score-impact model by re-running the scoring formula.
 *
 * SEO and Technical are `100 × Π factor` over their Error-tier findings, so
 * what fixing a finding is worth is exact: the score with that finding's raw
 * findings left out, minus the score with them. A finding with no scored raw
 * finding (a warning, a notice, another category) gets no chip. A section's
 * projection is the score with every scored finding listed in it left out.
 *
 * Performance, Accessibility and Security are means of per-page measurements;
 * removing a finding does not change them, so they show their current score
 * only: no projection, no per-finding points.
 *
 * The change the formula measures is added to the score the report shows, so a
 * run scored by older code still gets consistent figures.
 */
export function buildScoreImpact(input: ScoreImpactInput): ScoreImpact {
  const out: ScoreImpact = { categories: {}, findingLift: new Map() };
  const { categoryScores, scored, sources } = input;
  if (!categoryScores) return out;
  const none = new Set<string>();

  for (const cat of Object.keys(LABELS) as ScoredCategory[]) {
    const current = categoryScores[cat];
    if (typeof current !== 'number' || !Number.isFinite(current)) continue;
    const shown = Math.round(current);
    let projected = shown;
    if (cat === 'seo' || cat === 'technical') {
      const fixed = new Set((input.sectionFindings?.[cat] ?? []).flatMap((m) => sources[m] ?? [m]));
      const delta = 100 * (product(scored, cat, fixed) - product(scored, cat, none));
      projected = Math.min(100, Math.max(shown, Math.round(current + delta)));
    }
    out.categories[cat] = { current: shown, projected, gain: projected - shown };
  }

  for (const [message, raw] of Object.entries(sources)) {
    const without = new Set(raw);
    let best: { category: ScoredCategory; points: number } | null = null;
    for (const cat of ['seo', 'technical'] as const) {
      if (!out.categories[cat] || !scored.some((f) => f.category === cat && without.has(f.title))) continue;
      const points = Math.round(100 * (product(scored, cat, without) - product(scored, cat, none)));
      if (points >= 1 && (!best || points > best.points)) best = { category: cat, points };
    }
    if (best) out.findingLift.set(message, best);
  }

  return out;
}

// ─── Rendering helpers ────────────────────────────────────────────────────────

/**
 * The ` — SEO 60/100 → 80 · Security 44/100` suffix for a section header,
 * built from the distinct scored categories present in that section.
 * Categories are ordered by improvement headroom (biggest gain first) so the
 * actionable score leads. Returns '' when no category has a known score.
 */
export function sectionScoreSuffix(categories: ScoredCategory[], impact: ScoreImpact): string {
  const seen = new Set<ScoredCategory>();
  const ordered: Array<{ cat: ScoredCategory; status: CategoryStatus }> = [];
  for (const cat of categories) {
    if (seen.has(cat)) continue;
    seen.add(cat);
    const status = impact.categories[cat];
    if (!status) continue;
    ordered.push({ cat, status });
  }
  if (ordered.length === 0) return '';
  ordered.sort((a, b) => b.status.gain - a.status.gain || a.status.current - b.status.current);

  const parts = ordered.map(({ cat, status }) => {
    const base = `${categoryLabel(cat)} ${status.current}/100`;
    return status.gain >= 1 ? `${base} → ${status.projected}` : base;
  });
  return `  —  ${parts.join(' · ')}`;
}

/** Inline header chip for a single finding, e.g. `+8 pts to SEO`. */
export function findingLiftChip(message: string, impact: ScoreImpact): string | null {
  const lift = impact.findingLift.get(message);
  if (!lift) return null;
  return `+${lift.points} ${lift.points === 1 ? 'pt' : 'pts'} to ${categoryLabel(lift.category)}`;
}
