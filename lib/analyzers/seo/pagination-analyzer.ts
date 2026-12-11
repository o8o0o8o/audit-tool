/**
 * Pagination SEO Analyzer
 * Analyzes pagination implementation for SEO best practices
 */

import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'node-html-parser';
import { CRAWL_SETTINGS, SEVERITY } from '../../constants';
import {
  removeTrailingSlash,
  hasRobotsDirective,
  getPaginationSeriesKey,
  shortenUrl,
  createSafeFilename,
} from '../../utils';
import { blockedResponseReason } from '../../utils/blocked-fetch';
import type { ChromePage, ParsedPage, Issue, PageInfo, PaginationProbeResult } from '../../types';

/** Query parameters (lowercased) that carry the page number or offset of a paginated list. */
const PAGE_PARAMS = new Set(['page', 'p', 'pg', 'paged', 'pagenum', 'start', 'offset']);

/**
 * Verdict for the active "next"-control probe. The finding's premise is that a
 * crawler follows "next" indefinitely INTO NEW URLS, wasting crawl budget — so
 * `urlAdvanced` is a hard precondition: a control that only changes the hash
 * (in-page anchor like "Where to go next") or never produces a new crawlable
 * URL cannot waste crawl budget and is never flagged, no matter how the content
 * behaves. Only once "next" is producing new URLs do the empty/duplicate/
 * never-changed signals indicate broken (infinite) pagination.
 */
/**
 * Check if the canonical names this page. `currentPage` is the page number the
 * analyzer detected; a dropped parameter holding it means the canonical is another page.
 */
export function canonicalNamesPage(canonical: string | null, url: string, currentPage: number | null = null): boolean {
  if (!canonical) return false;

  try {
    const canonicalUrl = new URL(canonical, url);
    const currentUrl = new URL(url);

    if (canonicalUrl.origin !== currentUrl.origin) return false;
    if (removeTrailingSlash(canonicalUrl.pathname) !== removeTrailingSlash(currentUrl.pathname)) return false;
    return canonicalQueryNamesPage(canonicalUrl, currentUrl, currentPage);
  } catch {
    return false;
  }
}

/**
 * The canonical may drop parameters that do not change the content
 * (`/blog/?i=0&page=3` → `/blog/?page=3`): it still names this page as
 * long as every parameter it keeps has this URL's value and no parameter
 * it drops is a page or offset parameter (any case). When the canonical
 * shows no page number of its own (in its path or a kept page parameter),
 * a dropped parameter holding the page number (`?pageNumber=3`) is one too.
 */
function canonicalQueryNamesPage(canonicalUrl: URL, currentUrl: URL, currentPage: number | null): boolean {
  for (const [key, value] of canonicalUrl.searchParams) {
    if (currentUrl.searchParams.get(key) !== value) return false;
  }
  const canonicalShowsPage =
    currentPage === null ||
    [...canonicalUrl.searchParams.keys()].some((key) => PAGE_PARAMS.has(key.toLowerCase())) ||
    PaginationAnalyzer.analyzeUrlPagination(canonicalUrl.href).currentPage === currentPage;
  for (const [key, value] of currentUrl.searchParams) {
    if (canonicalUrl.searchParams.get(key) === value) continue;
    if (PAGE_PARAMS.has(key.toLowerCase())) return false;
    if (!canonicalShowsPage && value === String(currentPage)) return false;
  }
  return true;
}

export function isSuspectedInfinitePagination(p: {
  clicks: number;
  controlPersists: boolean;
  urlAdvanced: boolean;
  emptyAfterClick: boolean;
  contentChanged: boolean;
  duplicateStreak: number;
}): boolean {
  if (p.clicks <= 0 || !p.controlPersists || !p.urlAdvanced) return false;
  return p.emptyAfterClick || !p.contentChanged || p.duplicateStreak >= 2;
}

/** True when every link a load-more button would reveal is already present in the served HTML. */
export function isRevealOnly(hiddenHrefs: string[], servedHtml: string): boolean {
  if (hiddenHrefs.length === 0) return false;
  const served = new Set(
    parse(servedHtml)
      .querySelectorAll('a[href]')
      .map((a) => a.getAttribute('href') ?? ''),
  );
  return hiddenHrefs.every((h) => served.has(h));
}

/** What the page says about one "Load more"-like control. */
export interface LoadMoreCandidate {
  visible: boolean;
  /** A link to a different URL (a listing page, page 2): navigation that crawlers can follow. */
  navigatesAway: boolean;
  /** aria-expanded, inside details/summary, or in an accordion/FAQ/collapse block. */
  disclosure: boolean;
  /** Largest number of repeated sibling items (same tag and first class) near the control. */
  listItems: number;
  hiddenHrefs: string[];
}

/** Repeated items a list needs next to the control before it counts as load-more. */
export const LOAD_MORE_MIN_LIST_ITEMS = 3;

/**
 * The first candidate that is a real load-more control: shown on the page, not
 * a link to another URL, not a disclosure toggle ("Show more" in an accordion or
 * a text expander), and next to a list of repeated items. Null when none is.
 */
export function pickLoadMoreControl(candidates: LoadMoreCandidate[]): LoadMoreCandidate | null {
  return (
    candidates.find((c) => c.visible && !c.navigatesAway && !c.disclosure && c.listItems >= LOAD_MORE_MIN_LIST_ITEMS) ??
    null
  );
}

/** Only small numbers, to avoid false positives on product/article IDs. */
const BARE_NUMBER = /\/(\d{1,4})\/?$/;

class PaginationAnalyzer {
  /**
   * Analyze pagination implementation
   * @param {Object} chromePage - Playwright page object
   * @param {Object} parsedPage - Parsed HTML page
   * @param {string} url - Page URL
   * @param {string} [servedHtml] - Served HTML (pre-JS response body), used to tell
   *   server-rendered (crawlable) list content apart from client-injected content.
   * @returns {Object} Analysis results
   */
  static async analyze(chromePage: ChromePage, parsedPage: ParsedPage, url: string, servedHtml?: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    const paginationData = {
      hasPagination: false,
      type: null as string | null, // 'numbered', 'load-more', 'infinite-scroll', 'prev-next'
      hasRelPrevNext: false,
      relPrev: null as string | null,
      relNext: null as string | null,
      hasCanonical: false,
      canonicalPointsToSelf: false,
      paginationLinks: [] as { page: number; href: string }[],
      currentPage: null as number | null,
      totalPages: null as number | null,
      infiniteScrollDetected: false,
      infiniteScrollContentCrawlable: true,
      loadMoreDetected: false,
      issues: [] as Issue[],
      nextUrl: null as string | null,
      nextIsJsControl: false,
      nextProbe: null as PaginationProbeResult | null,
    };

    // 1. Check for rel="prev" and rel="next" (deprecated but still used)
    const relLinks = this.#checkRelPrevNext(parsedPage);
    paginationData.hasRelPrevNext = relLinks.hasPrevNext;
    paginationData.relPrev = relLinks.prev;
    paginationData.relNext = relLinks.next;

    // 2. Detect pagination patterns in URL
    const urlPagination = this.analyzeUrlPagination(url);
    if (urlPagination.isPaginated) {
      paginationData.hasPagination = true;
      paginationData.currentPage = urlPagination.currentPage;
      paginationData.type = 'url-based';
    }

    // 3. Detect pagination UI elements
    const uiPagination = await this.#detectPaginationUI(chromePage);
    if (uiPagination.detected) {
      paginationData.hasPagination = true;
      paginationData.type = uiPagination.type;
      paginationData.paginationLinks = uiPagination.links;
      paginationData.currentPage = paginationData.currentPage ?? uiPagination.currentPage;
      paginationData.totalPages = uiPagination.totalPages;
    }

    // 4. Detect infinite scroll. A sentinel/trigger element only signals a
    //    *mechanism*; whether it's an SEO problem depends on whether the list
    //    content is already in the served HTML (crawlable) and whether a static
    //    fallback exists. We resolve that below.
    const infiniteScroll = await this.#detectInfiniteScroll(chromePage);
    if (infiniteScroll.mechanismPresent) {
      paginationData.hasPagination = true;
      paginationData.infiniteScrollDetected = true;
      paginationData.type = 'infinite-scroll';
    }

    // 5. Detect "Load More" buttons
    const loadMore = await this.#detectLoadMore(chromePage);
    // A "Show more" that only reveals items already in the served HTML hides nothing from crawlers.
    const revealOnly = !!servedHtml && isRevealOnly(loadMore.hiddenHrefs ?? [], servedHtml);
    if (loadMore.detected && !revealOnly) {
      paginationData.hasPagination = true;
      paginationData.loadMoreDetected = true;
      paginationData.type = paginationData.type ?? 'load-more';
    }

    // 6. Check canonical behavior on paginated pages
    const canonical = parsedPage.querySelector('link[rel="canonical"]');
    if (canonical) {
      paginationData.hasCanonical = true;
      const canonicalHref = canonical.getAttribute('href');
      paginationData.canonicalPointsToSelf = canonicalNamesPage(canonicalHref ?? null, url, paginationData.currentPage);
    }

    // 7. Detect the "next" control and whether it is JS-driven (no static href).
    //    Cheap DOM read only — the active probe (clicking) runs as a separate
    //    decoupled step so it never eats the per-page analyzer time budget.
    const nextControl = await this.#detectNextControl(chromePage);
    paginationData.nextUrl = relLinks.next ?? nextControl.href;
    // JS-driven only when a control exists but neither rel=next nor a usable
    // static href is present (so crawlers can't enumerate the series via URLs).
    paginationData.nextIsJsControl = nextControl.found && !relLinks.next && !nextControl.href;

    // Resolve whether the infinite-scroll mechanism is actually a discoverability
    // problem. Count how many of the rendered list items are already present in
    // the served HTML (what every crawler sees without executing JS).
    const hasStaticLinks = paginationData.paginationLinks.length > 0 || paginationData.hasRelPrevNext;
    const servedItemCount =
      infiniteScroll.mechanismPresent && infiniteScroll.listSignature
        ? this.#countServedItems(servedHtml, infiniteScroll.listSignature)
        : 0;
    const isInfiniteScrollProblem = this.decideInfiniteScrollProblem({
      mechanismPresent: infiniteScroll.mechanismPresent,
      renderedItemCount: infiniteScroll.renderedItemCount,
      servedItemCount,
      hasPaginationLinks: paginationData.paginationLinks.length > 0,
      hasRelPrevNext: paginationData.hasRelPrevNext,
    });
    paginationData.infiniteScrollContentCrawlable = !isInfiniteScrollProblem;

    // Generate issues

    // Infinite scroll without SEO fallback — only when the content is genuinely
    // undiscoverable (a real scrolled list, not in the served HTML, no fallback).
    if (paginationData.infiniteScrollDetected) {
      if (isInfiniteScrollProblem) {
        issues.push({
          message: 'Infinite scroll without pagination fallback',
          detail: `<a href="${url}">${url}</a> loads list content via infinite scroll that is not present in the server-rendered HTML and has no static pagination links. Search engines may not discover all content. Add paginated links or ensure all items are server-rendered or covered by the sitemap.`,
          severity: SEVERITY.HIGH,
        });
      } else if (hasStaticLinks) {
        warnings.push({
          message: 'Infinite scroll detected - verify SEO implementation',
          detail: `<a href="${url}">${url}</a> uses infinite scroll. Ensure all content is accessible via static URLs.`,
          severity: SEVERITY.LOW,
        });
      }
    }

    // Load more without proper pagination
    if (paginationData.loadMoreDetected && paginationData.paginationLinks.length === 0) {
      warnings.push({
        message: '"Load More" pattern without pagination links',
        detail: `<a href="${url}">${url}</a> has a "Load More" button but no numbered pagination. Ensure all content has static URLs for indexing.`,
        severity: SEVERITY.MEDIUM,
      });
    }

    // Paginated page with canonical to first page (bad practice)
    if (paginationData.hasPagination && paginationData.currentPage! > 1) {
      if (paginationData.hasCanonical && !paginationData.canonicalPointsToSelf) {
        issues.push({
          message: 'Paginated page canonicals to different URL',
          detail: `<a href="${url}">${url}</a> is page ${paginationData.currentPage} but canonical points elsewhere. Each page should self-canonicalize or content may not be indexed.`,
          severity: SEVERITY.HIGH,
        });
      }
    }

    // Missing rel="next" on pages with clear pagination
    if (paginationData.hasPagination && paginationData.paginationLinks.length > 0 && !paginationData.hasRelPrevNext) {
      warnings.push({
        message: 'Paginated content without rel="prev/next"',
        detail: `<a href="${url}">${url}</a> has pagination but no rel="prev/next" links. While Google deprecated these, they can still help other search engines.`,
        severity: SEVERITY.LOW,
      });
    }

    // Check for pagination-specific noindex (sometimes intentional)
    const metaRobots = parsedPage.querySelector('meta[name="robots"]');
    if (metaRobots && paginationData.hasPagination && paginationData.currentPage! > 1) {
      const robotsContent = metaRobots.getAttribute('content') ?? '';
      if (hasRobotsDirective(robotsContent, 'noindex')) {
        warnings.push({
          message: 'Paginated page is noindexed',
          detail: `<a href="${url}">${url}</a> (page ${paginationData.currentPage}) has noindex. Ensure this is intentional and content is accessible elsewhere.`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }

    return { issues, warnings, paginationData };
  }

  /**
   * Check for rel="prev" and rel="next"
   * @private
   */
  static #checkRelPrevNext(parsedPage: ParsedPage) {
    const prevLink = parsedPage.querySelector('link[rel="prev"]');
    const nextLink = parsedPage.querySelector('link[rel="next"]');

    return {
      hasPrevNext: !!(prevLink ?? nextLink),
      prev: prevLink?.getAttribute('href') ?? null,
      next: nextLink?.getAttribute('href') ?? null,
    };
  }

  /**
   * Analyze URL for pagination patterns. A bare trailing number that reads as a year (/draft/2026,
   * /archive/1999) is a dated page, not page 2026 of a series.
   */
  static analyzeUrlPagination(url: string) {
    const patterns = [
      /[?&]page=(\d+)/i,
      /[?&]p=(\d+)/i,
      /\/page\/(\d+)/i,
      /\/p\/(\d+)/i,
      BARE_NUMBER,
      /-page-(\d+)/i,
      /_page_(\d+)/i,
    ];

    for (const pattern of patterns) {
      const match = url.match(pattern);
      if (match && pattern === BARE_NUMBER && /^(19|20)\d\d$/.test(match[1])) continue;
      if (match) {
        return {
          isPaginated: true,
          currentPage: parseInt(match[1], 10),
        };
      }
    }

    return { isPaginated: false, currentPage: null };
  }

  /**
   * Detect pagination UI elements
   * @private
   */
  static async #detectPaginationUI(chromePage: ChromePage) {
    try {
      return await chromePage.evaluate(() => {
        const result = {
          detected: false,
          type: null as string | null,
          links: [] as { page: number; href: string }[],
          currentPage: null as number | null,
          totalPages: null as number | null,
        };

        // Common pagination selectors
        const selectors = [
          '.pagination',
          '.pager',
          '.page-numbers',
          '[class*="pagination"]',
          '[class*="pager"]',
          'nav[aria-label*="pagination"]',
          'ul.pages',
          '.wp-pagenavi',
        ];

        let paginationContainer = null;
        for (const selector of selectors) {
          paginationContainer = document.querySelector(selector);
          if (paginationContainer) break;
        }

        if (!paginationContainer) {
          return result;
        }

        result.detected = true;
        result.type = 'numbered';

        // Find pagination links
        const links = paginationContainer.querySelectorAll('a[href]');
        const pageNumbers = [];

        for (const link of links) {
          const text = link.textContent.trim();
          const href = (link as HTMLAnchorElement).href;
          const pageNum = parseInt(text, 10);

          if (!isNaN(pageNum)) {
            pageNumbers.push(pageNum);
            result.links.push({ page: pageNum, href });
          }
        }

        // Find current page
        const currentIndicators = paginationContainer.querySelectorAll(
          '.current, .active, [aria-current="page"], span.page-numbers:not(a)',
        );
        for (const indicator of currentIndicators) {
          const pageNum = parseInt(indicator.textContent.trim(), 10);
          if (!isNaN(pageNum)) {
            result.currentPage = pageNum;
            break;
          }
        }

        // Estimate total pages
        if (pageNumbers.length > 0) {
          result.totalPages = Math.max(...pageNumbers);
        }

        return result;
      });
    } catch {
      return {
        detected: false,
        type: null,
        links: [] as { page: number; href: string }[],
        currentPage: null,
        totalPages: null,
      };
    }
  }

  /**
   * Detect an infinite-scroll *mechanism* and measure the repeated content list
   * around it. This deliberately does NOT decide whether there's an SEO problem —
   * it returns raw signals so the decision (which also needs the served HTML and
   * static-fallback state) is made in the pure {@link decideInfiniteScrollProblem}.
   *
   * Returns:
   *   • mechanismPresent — an explicit infinite-scroll container or sentinel/trigger
   *     element exists (decorative "infinite" class names are intentionally NOT
   *     matched — they previously caused false positives).
   *   • listSignature — `tag` or `tag.class` of the dominant repeated item group
   *     sitting in the container / beside a sentinel (the list being scrolled), or
   *     null when no repeated group exists (e.g. a sentinel on a page with no list).
   *   • renderedItemCount — size of that dominant group in the rendered DOM.
   * @private
   */
  static async #detectInfiniteScroll(chromePage: ChromePage): Promise<{
    mechanismPresent: boolean;
    listSignature: string | null;
    renderedItemCount: number;
  }> {
    try {
      return await chromePage.evaluate(() => {
        const container = document.querySelector('[data-infinite-scroll]');
        const sentinels = Array.from(
          document.querySelectorAll('.load-more-sentinel, .scroll-sentinel, [data-sentinel], .infinite-scroll-trigger'),
        );
        const mechanismPresent = container !== null || sentinels.length > 0;
        if (!mechanismPresent) {
          return { mechanismPresent: false, listSignature: null, renderedItemCount: 0 };
        }

        // The list being scrolled lives inside the container, or as siblings of a
        // sentinel. Group those candidate elements by tag + first class token and
        // take the largest group — that's the repeated content list. A decorative
        // sentinel (e.g. a homepage hero) has no such repeated neighbour group.
        // NOTE: a sentinel whose parent is <body>/a generic wrapper will group its
        // layout children; MIN_LIST_ITEMS + the served-HTML check keep that from
        // flagging non-list pages.
        const scopes: Element[] = [];
        if (container) scopes.push(container);
        for (const s of sentinels) if (s.parentElement) scopes.push(s.parentElement);

        // The signature is later used as a `tag.class` selector against the served
        // HTML, so the class must be a plain CSS identifier. Tailwind/utility classes
        // (`md:flex`, `w-1/2`) and other non-identifier tokens would make that
        // selector throw/misparse — fall back to a tag-only signature for those.
        const isSafeClass = (c: string) => /^[A-Za-z_-][\w-]*$/.test(c);

        let bestSignature: string | null = null;
        let bestCount = 0;
        for (const scope of scopes) {
          const groups = new Map<string, number>();
          for (const el of Array.from(scope.children)) {
            const tag = el.tagName.toLowerCase();
            const firstClass = el.classList && el.classList.length > 0 ? el.classList[0] : '';
            const sig = firstClass && isSafeClass(firstClass) ? `${tag}.${firstClass}` : tag;
            groups.set(sig, (groups.get(sig) ?? 0) + 1);
          }
          for (const [sig, count] of groups) {
            if (count > bestCount) {
              bestCount = count;
              bestSignature = sig;
            }
          }
        }

        return { mechanismPresent: true, listSignature: bestSignature, renderedItemCount: bestCount };
      });
    } catch {
      return { mechanismPresent: false, listSignature: null, renderedItemCount: 0 };
    }
  }

  /**
   * Count how many elements matching `listSignature` (a `tag` or `tag.class`
   * selector) appear in the served HTML — i.e. content a crawler sees without
   * executing JavaScript. Returns 0 when the served HTML is unavailable.
   * @private
   */
  static #countServedItems(servedHtml: string | undefined, listSignature: string): number {
    if (!servedHtml) return 0;
    try {
      return parse(servedHtml).querySelectorAll(listSignature).length;
    } catch {
      return 0;
    }
  }

  /**
   * Decide whether an infinite-scroll mechanism is a genuine SEO discoverability
   * problem. Pure and deterministic so it can be unit-tested without a browser.
   *
   * It is a problem only when ALL hold:
   *   • a mechanism is present, and
   *   • there is a real scrolled list (≥ INFINITE_SCROLL_MIN_LIST_ITEMS rendered items), and
   *   • that list is NOT adequately present in the served HTML (JS-injected), and
   *   • there is no static fallback (numbered pagination links or rel=prev/next).
   *
   * Server-rendered lists that are merely revealed on scroll, decorative sentinels
   * on pages with no list, and infinite scroll backed by crawlable links are all
   * correctly treated as non-problems.
   */
  static decideInfiniteScrollProblem({
    mechanismPresent,
    renderedItemCount,
    servedItemCount,
    hasPaginationLinks,
    hasRelPrevNext,
  }: {
    mechanismPresent: boolean;
    renderedItemCount: number;
    servedItemCount: number;
    hasPaginationLinks: boolean;
    hasRelPrevNext: boolean;
  }): boolean {
    if (!mechanismPresent) return false;
    // No real scrolled list (e.g. a decorative sentinel on a home/product page).
    if (renderedItemCount < CRAWL_SETTINGS.INFINITE_SCROLL_MIN_LIST_ITEMS) return false;
    // List already in the served HTML → crawlable → not a problem.
    const servedThreshold = Math.max(1, Math.ceil(renderedItemCount * CRAWL_SETTINGS.INFINITE_SCROLL_SERVED_FRACTION));
    if (servedItemCount >= servedThreshold) return false;
    // Static fallback lets crawlers enumerate the content regardless of scroll.
    if (hasPaginationLinks || hasRelPrevNext) return false;
    return true;
  }

  /**
   * Detect a "Load More" control: collects facts about each candidate in the
   * page, then `pickLoadMoreControl` decides.
   * @private
   */
  static async #detectLoadMore(chromePage: ChromePage): Promise<{ detected: boolean; hiddenHrefs: string[] }> {
    try {
      const candidates = await chromePage.evaluate(() => {
        const TEXT = /\b(load|show|view|see)\s+more\b/i;
        const CLASS = /(^|[-_ ])(load|show)[-_]?more($|[-_ ])/i;
        const pageUrl = location.href.split('#')[0];
        const nodes = Array.from(
          document.querySelectorAll(
            'button, a, [role="button"], [data-load-more], [class*="load-more"], [class*="show-more"]',
          ),
        ).filter((el) => {
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
          return (
            (text.length <= 40 && TEXT.test(text)) ||
            el.hasAttribute('data-load-more') ||
            CLASS.test(typeof el.className === 'string' ? el.className : '')
          );
        });

        return nodes.slice(0, 20).map((el) => {
          const html = el as HTMLElement;
          const style = getComputedStyle(html);
          const rect = html.getBoundingClientRect();
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none' &&
            style.opacity !== '0';

          // A link to another URL (a listing page, the next page) is navigation, not load-more.
          let navigatesAway = false;
          const anchor = el.closest('a[href]');
          if (anchor) {
            const raw = (anchor.getAttribute('href') ?? '').trim();
            if (raw && !raw.startsWith('#') && !/^javascript:/i.test(raw)) {
              try {
                navigatesAway = new URL(raw, pageUrl).href.split('#')[0] !== pageUrl;
              } catch {
                navigatesAway = false;
              }
            }
          }

          // aria-expanded marks a disclosure; aria-controls alone does not: an accessible
          // "Load more" points at the list it adds to (`aria-controls="results"`).
          // A toggle that switches to "Show less" (`data-shrink-label="Show less"`) reveals and
          // hides items already on the page.
          const showLessLabel = Array.from(el.attributes).some((a) =>
            /^\s*(?:show|see|view)\s+less\s*$/i.test(a.value),
          );
          const disclosure =
            showLessLabel ||
            el.hasAttribute('aria-expanded') ||
            !!el.closest('details, summary') ||
            !!el.closest(
              '[class*="accordion" i], [class*="faq" i], [class*="collapse" i], [class*="read-more" i], [class*="readmore" i]',
            );

          // Repeated sibling items near the control: a list of cards or posts.
          let listItems = 0;
          let node: Element | null = el;
          for (let depth = 0; depth < 4 && node?.parentElement; depth++) {
            const parent: Element = node.parentElement;
            for (const box of [parent, ...Array.from(parent.children)]) {
              if (box === node) continue;
              const counts = new Map<string, number>();
              for (const child of Array.from(box.children)) {
                const cls = typeof child.className === 'string' ? child.className.trim().split(/\s+/)[0] : '';
                // Layout wrappers without a class are not list items; list items and articles are.
                if (!cls && child.tagName !== 'LI' && child.tagName !== 'ARTICLE') continue;
                const key = `${child.tagName}.${cls}`;
                counts.set(key, (counts.get(key) ?? 0) + 1);
              }
              for (const n of counts.values()) listItems = Math.max(listItems, n);
            }
            if (listItems >= 3) break;
            node = parent;
          }

          // Links in the control's section that are in the DOM but not shown yet (a "reveal" control).
          const section = el.closest('section, main, [class*="list"], [class*="grid"]') ?? el.parentElement;
          const hiddenHrefs = section
            ? Array.from(section.querySelectorAll('a[href]'))
                .filter((x) => (x as HTMLElement).offsetParent === null && x.getAttribute('href') !== '#')
                .map((x) => x.getAttribute('href') ?? '')
                .filter(Boolean)
            : [];

          return { visible, navigatesAway, disclosure, listItems, hiddenHrefs };
        });
      });
      const picked = pickLoadMoreControl(candidates);
      return picked ? { detected: true, hiddenHrefs: picked.hiddenHrefs } : { detected: false, hiddenHrefs: [] };
    } catch {
      return { detected: false, hiddenHrefs: [] as string[] };
    }
  }

  /**
   * Detect a "next" pagination control and resolve its target href.
   * Returns `found` (a next control exists) and `href` (a usable, navigable
   * static URL, or null for JS-driven controls like buttons / `href="#"`).
   * @private
   */
  static async #detectNextControl(chromePage: ChromePage): Promise<{ found: boolean; href: string | null }> {
    try {
      return await chromePage.evaluate(() => {
        // Ordered by specificity. rel=next is handled separately by the caller.
        const selectors = [
          'a[rel="next"]',
          '[class*="pagination"] a.next',
          '[class*="pagination"] .next a',
          'a.next',
          'a[aria-label*="next" i]',
          'button[aria-label*="next" i]',
          'a[rel="nofollow"][class*="next"]',
        ];

        const isNextText = (t: string) => {
          const s = t.trim().toLowerCase();
          return (
            s === 'next' ||
            s === 'next page' ||
            s === 'older' ||
            s === 'older posts' ||
            s === '›' ||
            s === '»' ||
            s === '→'
          );
        };

        let el: Element | null = null;
        for (const sel of selectors) {
          try {
            const found = document.querySelector(sel);
            if (found) {
              el = found;
              break;
            }
          } catch {
            // invalid selector — skip
          }
        }

        // Fall back to text-based matching on anchors / buttons.
        if (!el) {
          const candidates = document.querySelectorAll('a, button');
          for (const c of candidates) {
            if (isNextText(c.textContent || '') || isNextText(c.getAttribute('aria-label') || '')) {
              el = c;
              break;
            }
          }
        }

        if (!el) return { found: false, href: null };

        // Disabled controls don't waste crawl budget.
        const ariaDisabled = el.getAttribute('aria-disabled') === 'true';
        const isDisabled = (el as HTMLButtonElement).disabled === true || ariaDisabled;
        if (isDisabled) return { found: false, href: null };

        const rawHref = el.getAttribute('href');
        const resolved = (el as HTMLAnchorElement).href || '';
        const usable =
          !!rawHref &&
          rawHref.trim() !== '' &&
          !rawHref.startsWith('#') &&
          !rawHref.toLowerCase().startsWith('javascript:');

        return { found: true, href: usable ? resolved : null };
      });
    } catch {
      return { found: false, href: null };
    }
  }

  // Series probed this run, plus a global probe budget — keeps the active
  // probe from running on every listing page of a large site.
  static #probedSeries = new Set<string>();
  static #probeCount = 0;

  /** Reset per-audit probe state (call at the start of a crawl). */
  static resetProbeState(): void {
    this.#probedSeries.clear();
    this.#probeCount = 0;
  }

  /**
   * Whether a JS-"next" probe should run for `url`: only when within the global
   * probe budget and this series (or page, for URL-less JS pagination) has not
   * been probed yet.
   */
  static shouldProbeNext(url: string): boolean {
    if (this.#probeCount >= CRAWL_SETTINGS.BROKEN_PAGINATION_MAX_PROBES) return false;
    // For JS pagination the URL usually doesn't change, so fall back to a
    // path-based key to dedupe near-identical listing pages.
    let key = getPaginationSeriesKey(url);
    if (!key) {
      try {
        key = new URL(url).pathname;
      } catch {
        key = url;
      }
    }
    if (this.#probedSeries.has(key)) return false;
    this.#probedSeries.add(key);
    // Consume budget here (same JS turn as the check) so concurrent crawl
    // batches can't all pass the gate before the probe runs and increments.
    this.#probeCount++;
    return true;
  }

  /**
   * Active probe for JS-driven "next" pagination. Opens an ISOLATED page in the
   * same browser context (never the shared analysis page), clicks "next" up to
   * a bounded number of times, and decides whether it advances into empty /
   * duplicate content forever. Always closes the isolated page.
   *
   * Returns issues to merge plus the structured probe result. Returns an empty
   * result on any failure — best-effort, never throws.
   */
  static async probeJsNext(
    chromePage: ChromePage,
    url: string,
    evidenceDir?: string,
  ): Promise<{
    nextProbe: PaginationProbeResult | null;
    issues: Issue[];
    warnings: Issue[];
    /** The page's HTTP status, when it was not probed because it answered an error. */
    status?: number;
    /** Set when the page answered with a refusal or a bot challenge: nothing was probed. */
    blocked?: string;
  }> {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const maxClicks = CRAWL_SETTINGS.BROKEN_PAGINATION_MAX_PROBE_CLICKS;
    const deadline = Date.now() + CRAWL_SETTINGS.BROKEN_PAGINATION_PROBE_TIMEOUT_MS;

    let probePage: ChromePage | null = null;
    try {
      const context = chromePage.context();
      probePage = await context.newPage();
      const response = await probePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 5000 });
      // A refusal, bot challenge or error page is not the page: probing it would read "no next control".
      if (response) {
        const status = response.status();
        const blocked = blockedResponseReason(status, response.headers(), await response.text().catch(() => ''));
        if (blocked) return { nextProbe: null, issues, warnings, status, blocked };
        if (status >= 400) return { nextProbe: null, issues, warnings, status };
      }

      // Signature = visible listing size. Reused after each click to detect
      // "content stopped changing" (duplicate) and "content emptied out".
      const signature = async () =>
        probePage!.evaluate(() => {
          const main = document.querySelector('main, [role="main"], .content, #content') || document.body;
          const text = (main as HTMLElement)?.innerText || '';
          const items = document.querySelectorAll(
            'article, li, .card, [class*="item"], [class*="result"], [class*="post"]',
          ).length;
          // `key` is the crawlable URL identity — path + query, HASH EXCLUDED:
          // a "next" that only changes the hash (in-page anchor) produces no new
          // crawlable URL, so it can't waste crawl budget.
          return { len: text.replace(/\s+/g, ' ').trim().length, items, key: location.pathname + location.search };
        });

      const nextEnabled = async () =>
        probePage!.evaluate(() => {
          const sels = [
            'a[rel="next"]',
            'a.next',
            '[class*="pagination"] a.next',
            'a[aria-label*="next" i]',
            'button[aria-label*="next" i]',
          ];
          for (const s of sels) {
            try {
              const el = document.querySelector(s) as HTMLElement | null;
              if (el) {
                const disabled = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';
                if (!disabled) return true;
              }
            } catch {
              /* skip */
            }
          }
          // Text fallback
          for (const el of document.querySelectorAll('a, button')) {
            const t = (el.textContent || '').trim().toLowerCase();
            if (t === 'next' || t === '›' || t === '»' || t === '→' || t === 'older') {
              const disabled = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';
              if (!disabled) return true;
            }
          }
          return false;
        });

      const clickNext = async () =>
        probePage!.evaluate(() => {
          const sels = [
            'a[rel="next"]',
            'a.next',
            '[class*="pagination"] a.next',
            'a[aria-label*="next" i]',
            'button[aria-label*="next" i]',
          ];
          let el: HTMLElement | null = null;
          for (const s of sels) {
            try {
              el = document.querySelector(s) as HTMLElement | null;
              if (el) break;
            } catch {
              /* skip */
            }
          }
          if (!el) {
            for (const c of document.querySelectorAll('a, button')) {
              const t = (c.textContent || '').trim().toLowerCase();
              if (t === 'next' || t === '›' || t === '»' || t === '→' || t === 'older') {
                el = c as HTMLElement;
                break;
              }
            }
          }
          if (!el) return false;
          el.click();
          return true;
        });

      // Step screenshots for report evidence: the initial state, the first
      // click, and the final state. Captured to buffers and written only when
      // the probe actually flags broken pagination — no junk for healthy series.
      const stepShots: Array<{ name: string; shot: Buffer }> = [];
      const snap = async (name: string) => {
        if (!evidenceDir) return;
        try {
          stepShots.push({ name, shot: await probePage!.screenshot({ fullPage: false, timeout: 3_000 }) });
        } catch {
          // evidence is best effort
        }
      };
      await snap('step-0-initial');

      let prev = await signature();
      let clicks = 0;
      let contentChanged = false;
      let duplicateStreak = 0;
      let emptyAfterClick = false;
      let urlAdvanced = false;

      for (let i = 0; i < maxClicks; i++) {
        if (Date.now() > deadline) break;
        if (!(await nextEnabled())) break; // terminated cleanly — finite pagination
        if (!(await clickNext())) break;
        clicks++;
        // Give the click time to fetch/render (bounded).
        await probePage.waitForTimeout(800).catch(() => {});
        if (clicks === 1) await snap('step-1-after-first-click');
        const cur = await signature();

        // Did the click produce a NEW crawlable URL (path/query, hash ignored)?
        if (cur.key !== prev.key) urlAdvanced = true;
        // "Emptied out" = the main content text collapsed to near-nothing.
        // Don't key off item-element count: a div-based listing whose item
        // classes don't match our selectors reads items===0 on every page,
        // including healthy ones, which would false-positive.
        if (cur.len < 30) emptyAfterClick = true;
        const changed = Math.abs(cur.len - prev.len) > 20 || cur.items !== prev.items;
        if (changed) {
          contentChanged = true;
          duplicateStreak = 0;
        } else {
          duplicateStreak++;
        }
        prev = cur;
      }

      const controlPersists = await nextEnabled();
      const suspectedInfinite = isSuspectedInfinitePagination({
        clicks,
        controlPersists,
        urlAdvanced,
        emptyAfterClick,
        contentChanged,
        duplicateStreak,
      });

      if (clicks > 1) await snap(`step-2-after-${clicks}-clicks`);

      // Persist the step sequence only when the probe flags the series — the
      // report renders it as "page as loaded / after clicking next" evidence.
      // Stored as its own evidence dir (no screenshot.mobile.png, so it never
      // enters the regular screenshot index); _meta.json keys it back to the URL.
      if (suspectedInfinite && evidenceDir && stepShots.length > 0) {
        try {
          const probeDir = path.join(evidenceDir, `${createSafeFilename(url)}--pagination-probe`);
          fs.mkdirSync(probeDir, { recursive: true });
          fs.writeFileSync(
            path.join(probeDir, '_meta.json'),
            JSON.stringify({ url, capturedAt: new Date().toISOString(), kind: 'pagination-probe', clicks }, null, 2),
          );
          for (const s of stepShots) fs.writeFileSync(path.join(probeDir, `${s.name}.png`), s.shot);
        } catch {
          // evidence is best effort
        }
      }

      const nextProbe: PaginationProbeResult = {
        clicks,
        contentChanged,
        controlPersists,
        emptyAfterClick,
        urlAdvanced,
        suspectedInfinite,
      };

      if (suspectedInfinite) {
        issues.push({
          message: 'Broken "next" pagination wastes crawl budget',
          detail: `<a href="${url}">${url}</a> has a "next" control that stays clickable while loading empty or duplicate content. Crawlers can follow it indefinitely, wasting crawl budget. Disable/remove "next" on the last page of results.`,
          severity: SEVERITY.HIGH,
        });
      }

      return { nextProbe, issues, warnings };
    } catch {
      return { nextProbe: null, issues, warnings };
    } finally {
      if (probePage) await probePage.close().catch(() => {});
    }
  }

  /**
   * Site-wide pagination analysis
   * @param {Object} pages - All pages
   * @returns {Object} Analysis results
   */
  static analyzeSiteWide(pages: Record<string, PageInfo>) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];

    // Count only pages where infinite scroll is an actual discoverability problem.
    // `infiniteScrollContentCrawlable === false` already encodes the full per-page
    // decision (real list, absent from served HTML, no static fallback), so this
    // stays consistent with the per-page finding instead of a bare mechanism count.
    const infiniteScrollUrls: string[] = [];

    for (const [url, page] of Object.entries(pages)) {
      if (page.paginationData?.hasPagination) {
        if (
          page.paginationData.infiniteScrollDetected &&
          page.paginationData.infiniteScrollContentCrawlable === false
        ) {
          infiniteScrollUrls.push(url);
        }
      }
    }

    for (const url of infiniteScrollUrls) {
      issues.push({
        message: 'Infinite scroll without pagination fallback',
        detail: `<a href="${url}">${shortenUrl(url)}</a> — list content loads via infinite scroll absent from server-rendered HTML with no static pagination links; add paginated links or ensure URLs are server-rendered / sitemap-covered.`,
        severity: SEVERITY.HIGH,
      });
    }

    return { issues, warnings };
  }
}

export { PaginationAnalyzer };
