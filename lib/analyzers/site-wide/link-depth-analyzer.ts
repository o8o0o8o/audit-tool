/**
 * Link Depth Analyzer
 * Analyzes link depth, orphan pages, and site architecture
 */

import { SEVERITY } from '../../constants';
import { shortenUrl, getIncomingLinkCount, normalizeUrlForComparison } from '../../utils';
import type { Issue, PageInfo } from '../../types';

class LinkDepthAnalyzer {
  /**
   * Analyze link depth and site architecture
   * @param {Object} pages - All pages data
   * @param {Object} incomingLinks - Map of incoming links { targetUrl: [sourceUrls] }
   * @param {string} origin - Site origin URL
   * @param options.sampledCrawl - only part of the site was crawled (a quick scan, or a page cap /
   *   `--limit` that left sitemap URLs out). A page's linkers may simply not have been crawled, so
   *   "no internal links point here" / "unreachable from the homepage" cannot be claimed.
   * @returns {Object} Analysis results with issues and metrics
   */
  static analyze(
    pages: Record<string, PageInfo>,
    incomingLinks: Record<string, string[] | unknown>,
    origin: string,
    options: { sampledCrawl?: boolean } = {},
  ) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    const pageUrls = Object.keys(pages);
    const totalPages = pageUrls.length;
    // A link to `/old-team` that redirects to `/team` is a link to `/team`.
    const incoming = this.carryLinksThroughRedirects(pages, incomingLinks);
    const originNorm = normalizeUrlForComparison(origin);
    const isHomepage = (url: string) => normalizeUrlForComparison(url) === originNorm;

    // Build link graph for depth calculation. Seeded from both per-page link
    // arrays and the authoritative incomingLinks map (inverted) so reachability
    // survives the link-stripping that the memory optimizer applies to
    // page.links — without it, almost every page looks "unreachable".
    const linkGraph = this.buildLinkGraph(pages, origin, incoming);

    // Calculate link depth from homepage
    const depths = this.calculateLinkDepths(linkGraph, origin);

    // Identify orphan pages (no incoming internal links)
    const orphanPages = [];
    const deadEndPages = [];
    const deepPages = [];

    for (const url of pageUrls) {
      const page = pages[url];
      // Redirect stubs, files and error pages have no links of their own to judge.
      if (page.redirectOnly || page.nonHtml || (page.status !== undefined && page.status !== 200)) continue;
      const incomingCount = getIncomingLinkCount(incoming, url);

      // Orphan page detection
      if (incomingCount === 0 && !isHomepage(url)) {
        orphanPages.push(url);
      }

      // Dead-end page detection (no outgoing internal links)
      // After data stripping, page.links may only contain problematic links
      // Use linksCount/internalLinksCount if available (set by stripping), otherwise count from array
      const hasInternalLinks =
        (page.internalLinksCount ?? 0) > 0 ||
        (Array.isArray(page.links) &&
          page.links.some((link: { href: string }) => {
            try {
              const linkUrl = new URL(link.href, origin);
              return linkUrl.origin === new URL(origin).origin;
            } catch {
              return false;
            }
          }));

      if (!hasInternalLinks && !isHomepage(url)) {
        deadEndPages.push(url);
      }

      // Deep page detection
      const depth = depths.get(normalizeUrlForComparison(url));
      if (depth !== undefined && depth > 4) {
        deepPages.push({ url, depth });
      }

      // Store depth in page data
      if (page && depth !== undefined) {
        page.linkDepth = depth;
      }
    }

    // Report orphan pages. Name the crawled parent listing so the reader has a
    // page to open and check (e.g. a news index whose "Load more" is JS-only).
    // When many pages are orphaned it is one listing/navigation pattern, not
    // per-page neglect, so it is reported at MEDIUM.
    const orphanSeverity = orphanPages.length > Math.max(10, totalPages * 0.25) ? SEVERITY.MEDIUM : SEVERITY.HIGH;
    for (const url of options.sampledCrawl ? [] : orphanPages) {
      const parent = LinkDepthAnalyzer.crawledParent(url, pages);
      const parentNote = parent
        ? ` Its parent listing <a href="${parent}">${shortenUrl(parent)}</a> does not link to it in the HTML (check for a JS-only "Load more" or filter).`
        : '';
      issues.push({
        message: 'Orphan page (no internal links point to it)',
        detail: `<a href="${url}">${shortenUrl(url)}</a> — no internal links point here; reachable only via sitemap or external links.${parentNote}`,
        severity: orphanSeverity,
      });
    }

    // Report dead-end pages (only when more than 10% of the site dead-ends)
    if (deadEndPages.length > totalPages * 0.1) {
      for (const url of deadEndPages) {
        issues.push({
          message: 'Dead-end page (no outgoing internal links)',
          detail: `<a href="${url}">${shortenUrl(url)}</a> — has no outgoing internal links, so it passes no link equity onward.`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    // Report deep pages
    if (deepPages.length > 0) {
      const deepPagesSorted = deepPages.sort((a, b) => b.depth - a.depth);

      for (const p of deepPagesSorted) {
        warnings.push({
          message: 'Page is more than 4 clicks from homepage',
          detail: `<a href="${p.url}">${shortenUrl(p.url)}</a> — ${p.depth} clicks from the homepage; deep pages are crawled less frequently.`,
          severity: SEVERITY.LOW,
        });
      }
    }

    // Check for unreachable pages. Compare on normalized URLs so a trailing
    // slash difference between the page key and a graph node isn't mistaken
    // for unreachability.
    const allUnreachable = pageUrls.filter(
      (url) => !depths.has(normalizeUrlForComparison(url)) && normalizeUrlForComparison(url) !== originNorm,
    );
    // Orphans are already reported above. What is left is a page that IS linked,
    // but only from pages the homepage cannot reach either — a different finding,
    // and folding it into the orphan count claimed it had no links at all.
    const orphanSet = new Set(orphanPages.map(normalizeUrlForComparison));
    const unreachablePages = allUnreachable.filter((url) => !orphanSet.has(normalizeUrlForComparison(url)));
    if (!options.sampledCrawl && allUnreachable.length > 0) {
      // Guard against a degraded link graph: if the homepage's outgoing links
      // weren't captured (SPA / client-rendered nav), BFS reaches almost
      // nothing and the whole site looks orphaned. When the unreachable share
      // is implausibly high we can't trust the signal, so we report it as a
      // low-severity caveat rather than a high-severity site defect.
      const unreachableFraction = totalPages > 0 ? allUnreachable.length / totalPages : 0;
      const likelyDegraded = unreachableFraction > 0.5;
      if (likelyDegraded) {
        warnings.push({
          message: `Internal link graph could not be fully resolved`,
          detail: `${allUnreachable.length} of ${totalPages} pages were not reachable from the homepage in the captured link graph. This usually means client-rendered navigation wasn't captured rather than a genuine orphan problem — verify internal linking manually.`,
          severity: SEVERITY.LOW,
        });
      } else {
        for (const url of unreachablePages) {
          issues.push({
            message: 'Page unreachable from homepage via internal links',
            detail: `<a href="${url}">${shortenUrl(url)}</a> — linked only from pages that the homepage cannot reach either, so internal navigation never leads here.`,
            severity: SEVERITY.HIGH,
          });
        }
      }
    }

    // Calculate metrics
    const depthValues = Array.from(depths.values());
    const avgDepth = depthValues.length > 0 ? depthValues.reduce((a, b) => a + b, 0) / depthValues.length : 0;

    const depthDistribution: Record<string, number> = {};
    for (const depth of depthValues) {
      depthDistribution[depth] = (depthDistribution[depth] || 0) + 1;
    }

    return {
      issues,
      warnings,
      metrics: {
        totalPages,
        orphanPages: orphanPages.length,
        deadEndPages: deadEndPages.length,
        deepPages: deepPages.length,
        unreachablePages: allUnreachable.length,
        averageDepth: Math.round(avgDepth * 10) / 10,
        maxDepth: depthValues.length > 0 ? Math.max(...depthValues) : 0,
        depthDistribution,
      },
      orphanPagesList: orphanPages,
      deadEndPagesList: deadEndPages,
    };
  }

  /**
   * The incoming-links record with each redirect's links also counted for its
   * target: the crawler keys links by the URL as linked, so `/team` linked only
   * through a redirecting `/old-team` had no entry of its own. A redirect is a
   * page record with `redirectOnly`/`hasRedirects` and a different final URL.
   * The input is not changed.
   */
  static carryLinksThroughRedirects(
    pages: Record<string, PageInfo>,
    incomingLinks: Record<string, string[] | unknown>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = { ...incomingLinks };
    for (const [url, page] of Object.entries(pages)) {
      if (!page.redirectOnly && !page.hasRedirects) continue;
      const target = page.finalUrl ?? page.redirectChain?.[page.redirectChain.length - 1]?.url;
      if (!target) continue;
      const targetNorm = normalizeUrlForComparison(target);
      if (targetNorm === normalizeUrlForComparison(url)) continue;
      const carried = new Set<string>();
      for (const key of [url, `${normalizeUrlForComparison(url)}/`, normalizeUrlForComparison(url)]) {
        const sources = incomingLinks[key];
        if (!Array.isArray(sources)) continue;
        for (const source of sources) {
          if (typeof source === 'string' && normalizeUrlForComparison(source) !== targetNorm) carried.add(source);
        }
      }
      if (carried.size === 0) continue;
      const existing = out[target];
      if (typeof existing === 'number') {
        out[target] = existing + carried.size; // count-only record (older checkpoints)
        continue;
      }
      const merged = new Set<string>(Array.isArray(existing) ? (existing as string[]) : []);
      for (const source of carried) merged.add(source);
      out[target] = [...merged];
    }
    return out;
  }

  /** Nearest ancestor path of `url` that was crawled and loaded (200). */
  static crawledParent(url: string, pages: Record<string, PageInfo>): string | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    for (let i = segs.length - 1; i >= 1; i--) {
      const base = `${parsed.origin}/${segs.slice(0, i).join('/')}`;
      for (const cand of [base, `${base}/`]) {
        const p = pages[cand];
        if (p && (p.status === undefined || p.status === 200)) return cand;
      }
    }
    return null;
  }

  /**
   * Build a link graph from page data
   * @param {Object} pages - Pages data
   * @param {string} origin - Site origin
   * @returns {Map} Link graph (url -> Set of linked urls)
   */
  static buildLinkGraph(
    pages: Record<string, PageInfo>,
    origin: string,
    incomingLinks: Record<string, string[] | unknown> = {},
  ) {
    const graph = new Map<string, Set<string>>();
    const originHost = new URL(origin).host;

    // All graph nodes/edges are keyed on the normalized form (hash + trailing
    // slash stripped) so the page key, link target, and incomingLinks entries
    // line up regardless of trailing-slash inconsistencies.
    const edge = (from: string, to: string) => {
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from)!.add(to);
    };
    const internalNorm = (href: string, base: string): string | null => {
      try {
        const u = new URL(href, base);
        if (u.host !== originHost) return null;
        return normalizeUrlForComparison(u.origin + u.pathname + u.search);
      } catch {
        return null;
      }
    };

    for (const [url, page] of Object.entries(pages)) {
      const fromNorm = normalizeUrlForComparison(url);
      if (!graph.has(fromNorm)) graph.set(fromNorm, new Set());

      // After data stripping, page.links may only contain problematic links;
      // the incomingLinks pass below backfills the missing edges.
      if (Array.isArray(page.links)) {
        for (const link of page.links) {
          const to = internalNorm(link.href, url);
          if (to) edge(fromNorm, to);
        }
      }
    }

    // Second pass: invert the authoritative incomingLinks map. An entry
    // { target: [source, …] } means each source links to target, i.e. an
    // edge source → target. This is the reliable graph source after stripping.
    for (const [target, sources] of Object.entries(incomingLinks)) {
      if (!Array.isArray(sources)) continue;
      const toNorm = normalizeUrlForComparison(target);
      if (!graph.has(toNorm)) graph.set(toNorm, new Set());
      for (const source of sources as string[]) {
        if (typeof source !== 'string') continue;
        edge(normalizeUrlForComparison(source), toNorm);
      }
    }

    return graph;
  }

  /**
   * Calculate link depth from homepage using BFS
   * @param {Map} graph - Link graph
   * @param {string} origin - Site origin (homepage)
   * @returns {Map} URL to depth mapping
   */
  static calculateLinkDepths(graph: Map<string, Set<string>>, origin: string) {
    const depths = new Map();
    const visited = new Set();
    const queue: Array<{ url: string; depth: number }> = [];

    // Graph nodes are normalized; seed BFS from the normalized homepage.
    const homepage = normalizeUrlForComparison(origin);
    if (graph.has(homepage)) {
      queue.push({ url: homepage, depth: 0 });
      visited.add(homepage);
      depths.set(homepage, 0);
    }

    while (queue.length > 0) {
      const { url, depth } = queue.shift()!;
      const links: Set<string> = graph.get(url) ?? new Set();

      for (const linkedUrl of links) {
        if (!visited.has(linkedUrl)) {
          visited.add(linkedUrl);
          depths.set(linkedUrl, depth + 1);
          queue.push({ url: linkedUrl, depth: depth + 1 });
        }
      }
    }

    return depths;
  }
}

export { LinkDepthAnalyzer };
