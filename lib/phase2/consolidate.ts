/**
 * Report-layer consolidation of analyzer findings.
 *
 * Different analyzers sometimes report the same underlying problem under
 * different wordings (e.g. three separate "privacy policy link missing"
 * findings). `mergeNumericVariants` only merges messages differing by a
 * trailing number, so these survive as duplicates and inflate the report.
 *
 * This pass runs after `mergeNumericVariants` and before section bucketing:
 *   1. Drops low-value findings that are confirmed false-positive-prone.
 *   2. Folds semantically-equivalent findings into a single canonical entry.
 *
 * The Phase 2 report, the HTML report's Issues table and the audit model all
 * run it, so the three list the same findings. It runs after scoring: the
 * scores keep counting every raw finding.
 *
 * It is deliberately conservative — only the explicitly-listed groups are
 * touched; everything else passes through unchanged.
 */

import { normalizeMessageForLookup } from '../utils/finding-id';

/** Severity rank for escalation (lower = more severe). */
const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function moreSevere(a: string, b: string): string {
  return (SEV_RANK[a?.toLowerCase()] ?? 9) <= (SEV_RANK[b?.toLowerCase()] ?? 9) ? a : b;
}

/**
 * Findings dropped entirely. The bare Shadow DOM diagnostics fire on any page
 * with a single shadow root regardless of whether real content sits inside —
 * the content-bearing variants ("…content in Shadow DOM") are kept and carry
 * the genuine SEO signal.
 */
const SUPPRESS: RegExp[] = [
  /^no declarative shadow dom fallback/i,
  /^heavy shadow dom usage/i,
  // The per-page LOW "Low semantic HTML usage" (one row per page, hundreds of
  // them) restates the site-wide MEDIUM "Site-wide low semantic HTML usage for
  // AI readiness" headline. Drop the per-page enumeration; keep the headline.
  /^low semantic html usage$/i,
];

interface DedupGroup {
  /** The kept ("primary") finding — its message + examples win. */
  primary: RegExp;
  /** Equivalent findings folded into the primary and then removed. When the
   *  primary is absent, the first member present (in this order) is kept. */
  members: RegExp[];
  /** When the members flag DISTINCT page sets (not just the same finding
   *  worded differently), union the examples by the page they name and count
   *  that union instead of taking Math.max — otherwise the folded total is
   *  under-reported. Examples naming no page are only kept when the kept entry
   *  has none of its own (a site-wide restatement is prose, not a page). */
  distinctSets?: boolean;
  /** Highest severity a folded member may raise the kept entry to. */
  escalateTo?: 'high' | 'medium';
}

/**
 * Groups of equivalent findings. Within a group the primary's message and
 * per-page examples are kept; members only escalate severity / contribute
 * examples when the primary has none.
 *
 * Each member is matched on its own, so a group keeps working when an
 * analyzer stops emitting one of its titles.
 */
const DEDUP_GROUPS: DedupGroup[] = [
  // Three analyzers all report "no visible privacy policy link".
  {
    primary: /^no privacy policy link found/i,
    members: [/privacy policy link missing on many pages/i, /many pages lack privacy policy link/i],
  },
  // "Inconsistent consent" with 0% coverage is the same as "tracking without
  // a consent banner" — keep the per-page finding. The primary matches the
  // analyzer's actual wording ("Multiple tracking cookies set before consent");
  // the without-consent variant is a member so whichever is present becomes the
  // kept entry. The site-wide restatement is CRITICAL; folded in, it raises the
  // per-page warning at most to HIGH.
  {
    primary: /tracking cookies set before consent/i,
    members: [/inconsistent cookie consent implementation/i, /^tracking cookies without consent/i],
    escalateTo: 'high',
  },
  // Orphan pages (no inbound internal links) and pages unreachable from the
  // homepage via internal links are the same internal-linking discoverability
  // problem reported by one analyzer two ways — in practice the same page set.
  // Keep the orphan finding (the more specific signal); fold the unreachable one
  // in. NOT distinctSets: the two phrasings describe the SAME pages, so unioning
  // example strings would list each page twice (once per wording).
  {
    // Match both the per-page wording the analyzer actually emits ("Orphan page
    // (no internal links point to it)" / "Page unreachable from homepage via
    // internal links") and any aggregate "N orphan pages detected" / "N pages
    // are unreachable…" restatement. The previous, narrower patterns matched
    // ONLY a never-emitted aggregate form, so the two findings never merged.
    primary: /orphan page/i,
    // "Page unreachable from homepage" is NOT folded: the link-depth analyzer
    // reports there only pages that do have links (from other unreachable
    // pages), so folding raised the orphan count past its own page list. The
    // orchestrator's sitemap-only restatement is the same page set.
    members: [/^some pages have no incoming links from other pages/i],
  },
  // Missing <main>: an AEO/semantic finding and an a11y-landmark finding.
  {
    primary: /^missing <main> element/i,
    members: [/many pages missing <main> landmark/i],
  },
  // Duplicate titles — several analyzers report exact-duplicate titles under
  // different wordings. Keep the clustered "Duplicate page titles found" (it
  // lists which pages share each title); fold the rest in. "Near-duplicate" is
  // intentionally NOT merged — similar-but-not-identical is a distinct finding.
  {
    primary: /^duplicate page titles found/i,
    members: [/^some pages have identical titles/i, /^duplicate titles detected/i],
  },
  // Duplicate meta descriptions — same story.
  {
    primary: /^duplicate meta descriptions found/i,
    members: [/^some pages have identical descriptions/i, /^duplicate descriptions detected/i],
  },
  // Infinite scroll — the per-page analyzer finding and the site-wide validator
  // restatement ("N pages use infinite scroll without pagination fallback") are
  // the same crawl-budget issue. Keep the per-page finding; fold the aggregate.
  {
    primary: /^infinite scroll without pagination fallback/i,
    members: [/pages use infinite scroll without pagination fallback/i],
  },
  // Form inputs without a label, reported by several checks: the agentic check
  // (kept when it ran, so the problem is listed once, under Agentic Browsing),
  // the per-page form check, axe's `label` rule, the site-wide restatement
  // ("Form inputs across the site are missing labels") and the per-page
  // "Page has form accessibility issues" list. Each check names its own pages.
  {
    primary: /^form inputs without a label/i,
    members: [
      /^form inputs missing labels/i,
      /^accessibility \(axe\): form elements must have labels/i,
      // Also any "N form inputs across site missing labels" restatement.
      /form inputs across (the )?site.*missing labels/i,
      /^page has form accessibility issues/i,
    ],
    distinctSets: true,
  },
  // Thin content — per-page finding vs site-wide aggregate ("N% of pages have
  // very thin content").
  {
    primary: /^page has very thin content/i,
    members: [/% of pages have very thin content/i],
  },
  // Links and buttons with no accessible name: the agentic check (kept when it
  // ran), the SEO empty-anchor finding (which carries the visual overlay
  // evidence), axe's `link-name` / `button-name` rules, the anchor-text
  // analyzer's per-page and site-wide restatements and the per-link
  // enumeration ("Some pages have links without any text").
  {
    primary: /^interactive elements without an accessible name/i,
    members: [
      /^empty anchor text/i,
      /^links with empty anchor text/i,
      /^accessibility \(axe\): links must have discernible text/i,
      /^accessibility \(axe\): buttons must have discernible text/i,
      /^some pages have links without any text/i,
      /^link without text content/i,
      /^many links with empty anchor text/i,
    ],
    distinctSets: true,
  },
  // Soft 404 — the per-page detection ("Potential soft 404 detected") and the
  // site-wide restatement ("Potential soft 404 page needs review") are the same
  // pages. Keep the per-page finding; fold the restatement.
  {
    primary: /^potential soft 404 detected/i,
    members: [/^potential soft 404 page needs review/i],
  },
  // Confirmed soft 404 — same story: the per-page detection ("Soft 404 detected
  // - page returns 200 but shows error content") and the site-wide restatement
  // ("Soft 404 page") are the same pages. Keep the per-page finding; fold the
  // restatement.
  {
    primary: /^soft 404 detected/i,
    members: [/^soft 404 page$/i],
  },
  // Author attribution — the EEAT analyzer ("Most content pages lack author
  // attribution") and the AEO analyzer ("Most pages lack author attribution")
  // report the same site-wide gap.
  {
    primary: /^most content pages lack author attribution/i,
    members: [/^most pages lack author attribution/i],
  },
  // Unused code: the combined JS+CSS finding and the per-type percentages are
  // one fix (split bundles, drop unused rules) on largely the same pages.
  {
    primary: /^large amount of unused code/i,
    members: [/^high percentage of unused javascript/i, /^high percentage of unused css/i],
    distinctSets: true,
  },
  // Text in Shadow DOM: links/headings inside it and most of the page text
  // inside it are one problem (crawlers may not read it) on the same pages.
  {
    // The per-page findings are one problem: most of the text, its headings and its links
    // sit in shadow roots. Kept under the headings finding (search engines read headings
    // first). The site-wide "Important content rendered in Shadow DOM" is matched for older runs.
    primary: /^heading content in shadow dom/i,
    members: [
      /^most content in shadow dom/i,
      /^links inside shadow dom/i,
      /^important content rendered in shadow dom/i,
    ],
    distinctSets: true,
  },
];

/**
 * Group-aware de-dup identity for a finding message.
 *
 * `consolidateFindings` only folds equivalents inside the `details` map. But
 * the scoring layer's `quickWins` list is built independently and may name the
 * same problem differently (e.g. a quick win "Some pages have identical titles"
 * vs the details entry "Duplicate page titles found"). When de-duplicating the
 * summary's Top Priority / Quick Wins / Long-term lists against each other we
 * need those two to share an identity — otherwise the same issue is highlighted
 * twice. This returns a stable group tag when the message matches a DEDUP_GROUP
 * (primary OR member), and the normalized-for-lookup form otherwise.
 */
export function findingGroupKey(message: string): string {
  for (let i = 0; i < DEDUP_GROUPS.length; i++) {
    const g = DEDUP_GROUPS[i];
    if (g.primary.test(message) || g.members.some((m) => m.test(message))) {
      return `group:${i}`;
    }
  }
  return normalizeMessageForLookup(message).toLowerCase();
}

/** Minimal shape consolidation needs; extra fields are kept. */
interface ConsolidatableDetail {
  severity: string;
  count?: number;
  examples?: string[];
}

/** The page an example names (its first URL), or null for prose. */
function exampleUrl(example: string): string | null {
  const m = /https?:\/\/[^\s<>"'`]+/.exec(example);
  return m ? m[0].replace(/[.,;:)]+$/, '') : null;
}

/** `sev`, lowered to `cap` when it is more severe. */
function capSeverity(sev: string, cap: string | undefined): string {
  if (!cap) return sev;
  return (SEV_RANK[sev?.toLowerCase()] ?? 9) < (SEV_RANK[cap] ?? 9) ? cap : sev;
}

/**
 * Consolidate a details map: drop suppressed findings and collapse equivalent
 * groups into one canonical entry each. Pure — returns a new object.
 */
/** Titles of site-wide restatements of per-page findings (see the distinctSets merge). */
const SITE_RESTATEMENT = /across (?:the )?site|^many links with empty anchor text|% of pages/i;

export function consolidateFindings<T extends ConsolidatableDetail>(details: Record<string, T>): Record<string, T> {
  return consolidateFindingsTraced(details).details;
}

/**
 * {@link consolidateFindings}, also returning which input keys each kept entry
 * stands for (itself first). A report uses it to re-run the scoring formula
 * without everything a kept finding folded in.
 */
export function consolidateFindingsTraced<T extends ConsolidatableDetail>(
  details: Record<string, T>,
): { details: Record<string, T>; sources: Record<string, string[]> } {
  // 1. Drop suppressed findings.
  const out: Record<string, T> = {};
  const sources: Record<string, string[]> = {};
  for (const [message, detail] of Object.entries(details)) {
    if (SUPPRESS.some((rx) => rx.test(message))) continue;
    out[message] = { ...detail, examples: [...(detail.examples ?? [])] };
    sources[message] = [message];
  }

  // 2. Fold dedup groups. Keys are sorted so the kept entry never depends on
  // the order the crawl collected findings in.
  for (const group of DEDUP_GROUPS) {
    const keys = Object.keys(out).sort();
    let primaryKey = keys.find((k) => group.primary.test(k));
    const memberKeys: string[] = [];
    for (const rx of group.members) {
      for (const k of keys) if (k !== primaryKey && rx.test(k) && !memberKeys.includes(k)) memberKeys.push(k);
    }
    // The kept entry: the explicit primary if present, else promote the first
    // matching member so we never lose the finding entirely.
    if (!primaryKey) {
      if (memberKeys.length === 0) continue; // nothing in this group present
      primaryKey = memberKeys.shift()!; // promote first member
    }
    if (memberKeys.length === 0) continue;

    const primary = out[primaryKey];
    const urls = new Set<string>();
    for (const ex of group.distinctSets ? (primary.examples ?? []) : []) {
      const u = exampleUrl(ex);
      if (u) urls.add(u);
    }
    for (const mk of memberKeys) {
      const m = out[mk];
      primary.severity = moreSevere(primary.severity, capSeverity(m.severity, group.escalateTo));
      if (group.distinctSets) {
        // Members flag DISTINCT page sets — union the examples by the page they
        // name, and keep count at least the size of that union, so Math.max of
        // one set's size doesn't under-report the combined total.
        const merged = [...(primary.examples ?? [])];
        // A site-wide restatement ("Form inputs across the site…", "Many links with empty
        // anchor text") is prose about many pages, not one page's example: its first link
        // would stand in for all of them. Per-page examples may name several URLs (the
        // page and a link's href) and are kept.
        const restatement = SITE_RESTATEMENT.test(mk);
        for (const ex of restatement ? [] : (m.examples ?? [])) {
          const u = exampleUrl(ex);
          if (u ? urls.has(u) : merged.length > 0) continue;
          if (u) urls.add(u);
          merged.push(ex);
        }
        primary.examples = merged;
        primary.count = Math.max(primary.count ?? 0, m.count ?? 0, urls.size);
      } else {
        primary.count = Math.max(primary.count ?? 0, m.count ?? 0);
        // Only borrow examples when the primary has none of its own (keeps the
        // primary's per-page URLs rather than appending summary prose).
        if ((primary.examples?.length ?? 0) === 0 && (m.examples?.length ?? 0) > 0) {
          primary.examples = [...(m.examples ?? [])];
        }
      }
      sources[primaryKey].push(...sources[mk]);
      delete out[mk];
      delete sources[mk];
    }
  }

  return { details: out, sources };
}
