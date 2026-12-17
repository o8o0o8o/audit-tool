/**
 * Small per-page facts captured at crawl time for the post-crawl site checks.
 * The full `requests` map and anchor texts are slimmed away when pages are
 * checkpointed, so the probes (secrets scan, buckets, CORS, abandoned script
 * domains, WordPress plugins, session replay, CTA targets) read these capped
 * lists instead. Also runs the per-page structured-data phone check, which
 * needs JSON-LD and visible text that are not kept.
 */

import type { Issue, PageInfo, ParsedPage } from '../../types';
import {
  checkPhoneConsistency,
  extractSchemaPhones,
  isCtaText,
  type LinkPosition,
  type PageLink,
} from '../site-wide/crawl-graph-checks';
import {
  detectReplayVendors,
  extractSensitiveFields,
  type EvaluatablePage,
  type SensitiveFields,
} from './session-replay-sensitive';
import { orgDomain } from './site-checks-types';
import { bareHost } from '../../utils';

export interface SiteHints {
  scripts: string[];
  assets: string[];
  api: Array<{ url: string; resourceType?: string; method?: string }>;
  thirdPartyHosts: string[];
  ctaLinks: PageLink[];
  /**
   * Links in the header, navigation and footer, in document order. Captured only when asked for
   * (lead scans), so a full audit's checkpoints do not grow.
   */
  navLinks?: PageLink[];
  replayVendors: string[];
  sensitive?: SensitiveFields;
  /**
   * Render-blocking scripts and stylesheets the page itself (not an iframe) loaded from its own host
   * (`www.` and the apex count as one), matched against robots.txt after the crawl ("CSS/JS files may
   * be blocked"). Absent when the page could not be read and on pages crawled before it was captured.
   */
  renderAssets?: string[];
  /**
   * The other scripts the page itself loaded from its own host (async, deferred, modules, injected):
   * judged against robots.txt only on pages whose main content is built by JavaScript.
   */
  ownScripts?: string[];
}

const CAP = { scripts: 30, assets: 60, api: 10, hosts: 40, cta: 20, nav: 80, render: 30 };

interface RequestLike {
  resourceType?: string;
  method?: string;
  subframeOnly?: boolean;
}

type PageLike = EvaluatablePage & {
  evaluate<T>(fn: () => T): Promise<T>;
};

function hostOf(u: string): string | null {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export interface RenderBlockingEntry {
  url: string;
  kind: 'script' | 'style' | 'other';
}

/**
 * Runs in the page: the scripts and stylesheets that held up the first render. Chromium's
 * `renderBlockingStatus` when it is there; else parser-inserted classic head scripts without
 * async/defer and head stylesheets (not `media="print"`).
 */
export function renderBlockingUrls(): RenderBlockingEntry[] {
  const timings = performance.getEntriesByType('resource') as (PerformanceResourceTiming & {
    renderBlockingStatus?: string;
  })[];
  if (timings.some((e) => typeof e.renderBlockingStatus === 'string'))
    return timings
      .filter((e) => e.renderBlockingStatus === 'blocking')
      .map((e) => ({
        url: e.name,
        kind:
          e.initiatorType === 'script'
            ? 'script'
            : e.initiatorType === 'link' || e.initiatorType === 'css'
              ? 'style'
              : 'other',
      }));
  const scripts = (Array.from(document.querySelectorAll('head script[src]')) as HTMLScriptElement[])
    .filter((s) => !s.async && !s.defer && s.type !== 'module' && !s.noModule)
    .map((s): RenderBlockingEntry => ({ url: s.src, kind: 'script' }));
  const styles = (Array.from(document.querySelectorAll('head link[rel~="stylesheet" i]')) as HTMLLinkElement[])
    .filter((l) => l.media !== 'print')
    .map((l): RenderBlockingEntry => ({ url: l.href, kind: 'style' }));
  return [...scripts, ...styles];
}

/** Pure part: classify request URLs and anchors. */
export function buildSiteHints(
  url: string,
  requests: Record<string, RequestLike>,
  anchors: PageLink[],
  opts: { navLinks?: boolean; renderBlocking?: ReadonlySet<string> } = {},
): Omit<SiteHints, 'sensitive'> {
  const pageHost = hostOf(url) ?? '';
  const site = orgDomain(pageHost);
  const hints: Omit<SiteHints, 'sensitive'> = {
    scripts: [],
    assets: [],
    api: [],
    thirdPartyHosts: [],
    ctaLinks: [],
    replayVendors: [],
  };
  const renderAssets: string[] = [];
  const ownScripts: string[] = [];
  const hosts = new Set<string>();
  for (const [reqUrl, r] of Object.entries(requests)) {
    if (!/^https?:/i.test(reqUrl)) continue;
    const host = hostOf(reqUrl);
    if (!host) continue;
    const type = r.resourceType ?? '';
    const sameSite = orgDomain(host) === site;
    if (type === 'script' && hints.scripts.length < CAP.scripts) hints.scripts.push(reqUrl);
    const ownMainFrame = !r.subframeOnly && bareHost(host) === bareHost(pageHost);
    if (opts.renderBlocking && ownMainFrame && (type === 'script' || type === 'stylesheet')) {
      if (opts.renderBlocking.has(reqUrl)) {
        if (renderAssets.length < CAP.render) renderAssets.push(reqUrl);
      } else if (type === 'script' && ownScripts.length < CAP.render) ownScripts.push(reqUrl);
    }
    if (['image', 'media', 'font', 'script', 'stylesheet'].includes(type) && hints.assets.length < CAP.assets)
      hints.assets.push(reqUrl);
    if (sameSite && (type === 'fetch' || type === 'xhr') && hints.api.length < CAP.api)
      hints.api.push({ url: reqUrl, resourceType: type, method: r.method });
    if (!sameSite && (type === 'script' || type === 'document') && reqUrl !== url) hosts.add(host);
  }
  hints.thirdPartyHosts = [...hosts].slice(0, CAP.hosts);
  if (opts.renderBlocking) {
    hints.renderAssets = renderAssets;
    hints.ownScripts = ownScripts;
  }
  hints.replayVendors = detectReplayVendors(Object.keys(requests));
  for (const a of anchors) {
    if (hints.ctaLinks.length >= CAP.cta) break;
    if (a.href && isCtaText(a.text)) hints.ctaLinks.push(a);
  }
  if (opts.navLinks) {
    // Links in the site chrome, in document order and without repeats: the navigation a visitor uses.
    const navLinks: PageLink[] = [];
    const seenNav = new Set<string>();
    for (const a of anchors) {
      if (navLinks.length >= CAP.nav) break;
      if (!a.href || !a.position || a.position === 'main' || !/^https?:/i.test(a.href) || seenNav.has(a.href)) continue;
      seenNav.add(a.href);
      navLinks.push(a);
    }
    hints.navLinks = navLinks;
  }
  return hints;
}

const closest = (el: unknown, selector: string): boolean => {
  try {
    return Boolean((el as { closest?: (s: string) => unknown }).closest?.(selector));
  } catch {
    return false;
  }
};

/** Footer wins over header and navigation: a `<nav>` inside the footer is footer navigation. */
export function linkPosition(anchor: unknown): LinkPosition {
  if (closest(anchor, 'footer, [role="contentinfo"]')) return 'footer';
  if (closest(anchor, 'header, [role="banner"]')) return 'header';
  if (closest(anchor, 'nav, [role="navigation"]')) return 'nav';
  return 'main';
}

export function anchorsOf(parsedPage: ParsedPage, url: string): PageLink[] {
  const out: PageLink[] = [];
  for (const a of parsedPage.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    try {
      out.push({
        href: new URL(href, url).toString(),
        text: (a.text ?? '').replace(/\s+/g, ' ').trim(),
        position: linkPosition(a),
      });
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Captures hints onto `pageData.siteHints` and returns per-page phone findings. */
export async function capturePageHints(
  page: PageLike,
  parsedPage: ParsedPage,
  url: string,
  pageData: PageInfo,
  requests: Record<string, RequestLike>,
  opts: { navLinks?: boolean } = {},
): Promise<Issue[]> {
  let renderBlocking: Set<string> | undefined;
  try {
    renderBlocking = new Set((await page.evaluate(renderBlockingUrls)).map((e) => e.url));
  } catch {
    // not judged on this page
  }
  const hints: SiteHints = buildSiteHints(url, requests, anchorsOf(parsedPage, url), { ...opts, renderBlocking });
  if (hints.replayVendors.length) hints.sensitive = await extractSensitiveFields(page);
  pageData.siteHints = hints;

  const schemaPhones = parsedPage.querySelectorAll('script[type="application/ld+json"]').flatMap((s) => {
    try {
      return extractSchemaPhones(JSON.parse(s.text));
    } catch {
      return [];
    }
  });
  if (!schemaPhones.length) return [];
  let visibleText: string;
  try {
    visibleText = await page.evaluate(() => document.body?.innerText ?? '');
  } catch {
    return [];
  }
  const telLinks = parsedPage.querySelectorAll('a[href^="tel:"]').map((a) => a.getAttribute('href') ?? '');
  return checkPhoneConsistency([{ url, schemaPhones, visibleText, telLinks }]);
}

/** Union of hints across pages, deduped and capped, for the post-crawl probes. */
export function mergeSiteHints(pages: Record<string, PageInfo>) {
  const scripts = new Set<string>();
  const assets = new Set<string>();
  const api = new Map<string, { url: string; resourceType?: string; method?: string }>();
  const hosts = new Set<string>();
  const linksByPage: Record<string, PageLink[]> = {};
  const replayPages: Array<{ url: string; replayVendors: string[] } & SensitiveFields> = [];
  for (const [url, p] of Object.entries(pages)) {
    const h = p.siteHints;
    if (!h) continue;
    h.scripts.forEach((s) => scripts.add(s));
    h.assets.forEach((s) => assets.add(s));
    h.api.forEach((a) => api.set(a.url, a));
    h.thirdPartyHosts.forEach((s) => hosts.add(s));
    if (h.ctaLinks.length) linksByPage[url] = h.ctaLinks;
    if (h.replayVendors.length && h.sensitive)
      replayPages.push({ url, replayVendors: h.replayVendors, ...h.sensitive });
  }
  return {
    scripts: [...scripts],
    assets: [...assets],
    api: [...api.values()],
    thirdPartyHosts: [...hosts],
    linksByPage,
    replayPages,
  };
}
