/**
 * Runtime tag checks: what Google Analytics / GTM / Meta Pixel actually send
 * during the page load, decoded from the crawler's network log (GA4
 * `/g/collect` hits incl. batched POST bodies, Meta `facebook.com/tr`), plus
 * served-HTML and dataLayer checks:
 *
 * - GTM / gtag.js script failed to load; GA4 hits failing (incl. server-side tagging endpoints)
 * - GA4 installed but no hit sent; hits to a property not referenced on the page;
 *   page views to several properties; duplicate page_view on load
 * - GA4 debug mode in production; personal data (emails, credentials) in hits
 * - duplicate Meta Pixel PageView
 * - dataLayer overwritten after GTM loads; GA4 hits sent before the consent default (no gcs/gcd)
 * - internal links carrying utm_ parameters
 * - product pages without a view_item event
 */

import { SEVERITY } from '../../constants';
import type { Issue } from '../../types';
import { escapeHtml } from '../../reports/html-utils';
import { orgDomain } from '../site-checks/site-checks-types';

export interface TagRequest {
  status?: number;
  failed?: boolean;
  postData?: string;
  resourceType?: string;
}

export interface Ga4Event {
  tid: string;
  en: string;
  dl?: string;
  host: string;
  params: Record<string, string>;
}

/** Per-page summary persisted on pageData.tagRuntime for the site-level report table. */
export interface TagRuntimeInfo {
  ga4Ids: string[];
  pageViews: number;
  hits: number;
  metaPixelIds: string[];
  gtmIds: string[];
}

const GA4_PATH = /\/g\/collect\b/;
const GOOGLE_HOSTS =
  /(?:^|\.)(?:google-analytics\.com|analytics\.google\.com|googletagmanager\.com|doubleclick\.net)$/i;

function parseQuery(q: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of q.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? '' : part.slice(i + 1);
    try {
      out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/** Decodes every GA4 event in the request log (URL params merged with each POST body line). */
export function decodeGa4Events(requests: Record<string, TagRequest>): Ga4Event[] {
  const events: Ga4Event[] = [];
  for (const [url, r] of Object.entries(requests)) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    if (!GA4_PATH.test(u.pathname)) continue;
    const base = parseQuery(u.search.slice(1));
    if (!/^G-[A-Z0-9]+$/i.test(base.tid ?? '')) continue;
    const lines = (r.postData ?? '').split(/\r?\n/).filter((l) => l.trim());
    const bodies = lines.length ? lines.map(parseQuery) : [{}];
    for (const body of bodies) {
      const params = { ...base, ...body };
      if (!params.en) continue;
      events.push({ tid: params.tid, en: params.en, dl: params.dl, host: u.hostname, params });
    }
  }
  return events;
}

const EMAIL_G = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** A file extension after "@": hero@2x.png, logo@3x.webp, bundle@1.2.3.js are file names, not addresses. */
const FILE_TLD =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|heic|js|mjs|css|map|json|xml|html?|php|aspx?|pdf|txt|mp4|webm|mov|mp3|wav|woff2?|ttf|otf|eot|zip|gz)$/i;

/** The first email address in `s`, or null. Retina image names (`@2x`) and other file names are not addresses. */
export function findEmail(s: string): string | null {
  for (const m of s.matchAll(EMAIL_G)) {
    const domain = m[0].split('@')[1];
    if (/^\d+(?:\.\d+)?x\b/i.test(domain) || FILE_TLD.test(domain)) continue;
    return m[0];
  }
  return null;
}

function maskEmail(s: string): string {
  return s.replace(EMAIL_G, (m) => (findEmail(m) ? `${m.slice(0, 2)}***@${m.split('@')[1]}` : m));
}

const PII_PARAM = /^(?:e-?mail|password|passwd|pwd|token|access_token|auth|session|ssn|phone|tel)$/i;
const NOT_A_PASSWORD = /^(?:reset|forgot(?:ten)?|change|new|true|false|0|1|yes|no)$/i;

/**
 * True when a URL parameter's value is personal data or a credential: an email address, a phone
 * number, a token-like string, a password, a social security number. `?session=spring` or
 * `?tel=yes` is an ordinary value.
 */
export function isPiiParam(key: string, value: string): boolean {
  const k = key.toLowerCase();
  const v = value.trim();
  if (!v) return false;
  if (/^e-?mail$/.test(k)) return !!findEmail(v);
  if (k === 'phone' || k === 'tel') return /^\+?[\d\s().-]+$/.test(v) && v.replace(/\D/g, '').length >= 7;
  if (k === 'ssn') return /^\d{3}-?\d{2}-?\d{4}$/.test(v);
  if (/^(?:password|passwd|pwd)$/.test(k)) return !NOT_A_PASSWORD.test(v);
  // token / access_token / auth / session: a long opaque string (or a JWT), not a word.
  return /^eyJ[\w-]+\.[\w-]+/.test(v) || (/^[\w.~+/=-]{16,}$/.test(v) && /\d/.test(v) && /[a-z]/i.test(v));
}

/** The first personal-data parameter in a URL-like value, e.g. `token`, or null. */
function piiParamIn(value: string): string | null {
  let query = value;
  const at = value.search(/[?#]/);
  if (at >= 0) query = value.slice(at + 1);
  for (const part of query.split(/[&#;?]/)) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i);
    if (!PII_PARAM.test(key)) continue;
    let v = part.slice(i + 1);
    try {
      v = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      /* keep raw */
    }
    if (isPiiParam(key, v)) return key;
  }
  return null;
}

/** GA4 parameters that carry the page title. */
const TITLE_PARAMS = new Set(['dt', 'ep.page_title']);

export interface PiiHit {
  field: string;
  sample: string;
  /** Only an email address in the page title (often the business's own contact address). */
  titleOnly: boolean;
}

/** Returns the most serious personal-data hit in an event, or null. */
export function findPii(e: Ga4Event): PiiHit | null {
  let titleHit: PiiHit | null = null;
  for (const [k, v] of Object.entries(e.params)) {
    if (!v || k === 'tid' || k === 'cid' || k === 'sid') continue;
    const email = findEmail(v);
    if (email) {
      const hit = { field: k, sample: maskEmail(v).slice(0, 120), titleOnly: TITLE_PARAMS.has(k) };
      if (!hit.titleOnly) return hit;
      titleHit ??= hit;
      continue;
    }
    if (k === 'dl' || k === 'dr' || k === 'dp' || k.startsWith('ep.page')) {
      const key = piiParamIn(v);
      if (key) return { field: k, sample: `${key}=…`, titleOnly: false };
    }
  }
  return titleHit;
}

export interface TagPageInput {
  url: string;
  requests: Record<string, TagRequest>;
  /** GA4 / GTM IDs found in the page HTML (analytics-tracking-analyzer). */
  htmlGa4Ids: string[];
  htmlGtmIds: string[];
  servedHtml?: string;
  /** Internal anchors on the page (absolute URLs). */
  anchors: string[];
  hasProductSchema: boolean;
  consentToolDetected: boolean;
  /** dataLayer snapshot facts read in the browser. */
  dataLayer?: DataLayerFacts;
}

export interface DataLayerFacts {
  consentDefaultIndex: number;
  firstTagIndex: number;
  hasViewItem: boolean;
}

/** Runs in the browser: positions of consent default vs first config / gtm.js event, and ecommerce events. */
export function readDataLayerFacts(): DataLayerFacts {
  const w = window as unknown as { dataLayer?: unknown[] };
  const dl = Array.isArray(w.dataLayer) ? w.dataLayer : [];
  let consentDefaultIndex = -1;
  let firstTagIndex = -1;
  let hasViewItem = false;
  dl.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') return;
    const args = Array.isArray(entry)
      ? entry
      : 'length' in (entry as object) && typeof (entry as { length: unknown }).length === 'number'
        ? Array.from(entry as ArrayLike<unknown>)
        : null;
    if (args) {
      if (args[0] === 'consent' && args[1] === 'default' && consentDefaultIndex < 0) consentDefaultIndex = i;
      if ((args[0] === 'config' || args[0] === 'event') && firstTagIndex < 0) firstTagIndex = i;
      if (args[0] === 'event' && args[1] === 'view_item') hasViewItem = true;
      return;
    }
    const ev = (entry as { event?: unknown }).event;
    if (ev === 'gtm.js' && firstTagIndex < 0) firstTagIndex = i;
    if (
      ev === 'view_item' ||
      ev === 'productDetail' ||
      (entry as { ecommerce?: { detail?: unknown } }).ecommerce?.detail
    )
      hasViewItem = true;
  });
  return { consentDefaultIndex, firstTagIndex, hasViewItem };
}

const link = (u: string) => `<a href="${escapeHtml(u)}">${escapeHtml(u)}</a>`;

export interface DuplicatePageView {
  tid: string;
  /** The page location both hits report (empty when the hits carry none). */
  dl: string;
  count: number;
}

/** Page location without its fragment, for comparing page_view hits. */
function pageLocationKey(dl: string | undefined): string {
  if (!dl) return '';
  try {
    const u = new URL(dl);
    u.hash = '';
    return u.href;
  } catch {
    return dl.split('#')[0];
  }
}

/**
 * page_view hits sent more than once to one property for one page location. Two page_views for
 * different locations (a client-side redirect from / to /en/) are two page views, not a duplicate.
 */
export function duplicatePageViews(events: Ga4Event[]): DuplicatePageView[] {
  const counts = new Map<string, DuplicatePageView>();
  for (const e of events) {
    if (e.en !== 'page_view') continue;
    const tid = e.tid.toUpperCase();
    const dl = pageLocationKey(e.dl);
    const key = `${tid} ${dl}`;
    const entry = counts.get(key) ?? { tid, dl, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }
  return [...counts.values()].filter((d) => d.count > 1);
}

export const describeDuplicate = (d: DuplicatePageView) =>
  `${escapeHtml(d.tid)} received ${d.count} page_view hits${d.dl ? ` for ${escapeHtml(d.dl)}` : ''}`;

/** `dataLayer = [...]` (not `|| []`) written after the GTM snippet in the served HTML. */
export function dataLayerOverwrittenAfterGtm(html: string): boolean {
  const gtm = html.search(/googletagmanager\.com\/gtm\.js|gtm\.start/);
  if (gtm < 0) return false;
  const after = html.slice(gtm);
  return /(?:^|[\s;{(,>])(?:window\.)?dataLayer\s*=\s*\[/m.test(after);
}

export function tagRuntimeIssues(input: TagPageInput): { issues: Issue[]; info: TagRuntimeInfo } {
  const issues: Issue[] = [];
  const events = decodeGa4Events(input.requests);
  const ga4Ids = [...new Set(events.map((e) => e.tid.toUpperCase()))];
  const pageViews = events.filter((e) => e.en === 'page_view');
  const pageHost = (() => {
    try {
      return new URL(input.url).hostname;
    } catch {
      return '';
    }
  })();

  // Script / hit delivery
  const failedScripts: string[] = [];
  const failedHits: string[] = [];
  const metaHits: Record<string, number> = {};
  for (const [url, r] of Object.entries(input.requests)) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    // Beacon/keepalive hits often report ERR_ABORTED after a 2xx response: only
    // count a failure when no response status arrived.
    const bad = (r.failed === true && !r.status) || (r.status ?? 0) >= 400;
    if (/googletagmanager\.com$/i.test(u.hostname) && /\/(?:gtm\.js|gtag\/js)$/.test(u.pathname) && bad)
      failedScripts.push(url);
    if (GA4_PATH.test(u.pathname) && bad) failedHits.push(u.origin + u.pathname);
    if (
      /(?:^|\.)facebook\.com$/i.test(u.hostname) &&
      /^\/tr\/?$/.test(u.pathname) &&
      /(?:^|&)ev=PageView(?:&|$)/.test(u.search.slice(1))
    ) {
      const id = u.searchParams.get('id') ?? '?';
      metaHits[id] = (metaHits[id] ?? 0) + 1;
    }
  }
  if (failedScripts.length) {
    issues.push({
      message: 'Google tag script failed to load',
      detail: `${failedScripts.map(link).join(', ')} failed or returned an error, so no tags in it run on this page. Check that the container/tag ID is published and not blocked by the Content-Security-Policy.`,
      severity: SEVERITY.HIGH,
    });
  }
  if (failedHits.length) {
    const firstParty = failedHits.filter((h) => {
      try {
        return !GOOGLE_HOSTS.test(new URL(h).hostname);
      } catch {
        return false;
      }
    });
    issues.push({
      message: firstParty.length ? 'Server-side tagging endpoint returns errors' : 'Google Analytics hits fail to send',
      detail: `${[...new Set(failedHits)].slice(0, 3).map(escapeHtml).join(', ')} failed or returned an error; these events never reach Google Analytics.`,
      severity: SEVERITY.HIGH,
    });
  }

  // Installed but silent
  const installed = input.htmlGa4Ids.length > 0 || input.htmlGtmIds.length > 0;
  if (installed && events.length === 0 && failedScripts.length === 0 && failedHits.length === 0) {
    issues.push({
      message: 'Analytics installed but no GA4 hits sent',
      detail: `The page references ${[...input.htmlGa4Ids, ...input.htmlGtmIds].map(escapeHtml).join(', ')} but sent no GA4 hit during load.${input.consentToolDetected ? ' A consent tool is present: if tags wait for consent (basic Consent Mode), this is expected; with advanced Consent Mode cookieless pings should still be sent.' : ' Check that a GA4 tag fires on page view.'}`,
      severity: input.consentToolDetected ? SEVERITY.LOW : SEVERITY.MEDIUM,
    });
  }

  // Property mismatches
  const htmlIds = new Set(input.htmlGa4Ids.map((i) => i.toUpperCase()));
  if (htmlIds.size) {
    const unknown = ga4Ids.filter((id) => !htmlIds.has(id));
    if (unknown.length) {
      issues.push({
        message: 'GA4 hits sent to a property not referenced on the page',
        detail: `Hits go to ${unknown.map(escapeHtml).join(', ')}, but the page HTML references ${[...htmlIds].map(escapeHtml).join(', ')}. Often a GTM tag left over from another site or environment; verify the property.`,
        severity: SEVERITY.LOW,
      });
    }
  }
  const pvByTid: Record<string, number> = {};
  pageViews.forEach((e) => (pvByTid[e.tid.toUpperCase()] = (pvByTid[e.tid.toUpperCase()] ?? 0) + 1));
  const pvTids = Object.keys(pvByTid);
  if (pvTids.length > 1) {
    issues.push({
      message: 'Page views sent to multiple GA4 properties',
      detail: `This page sends page_view to ${pvTids.map(escapeHtml).join(', ')}. Fine for a deliberate roll-up property; otherwise one of them is a stray tag.`,
      severity: SEVERITY.LOW,
    });
  }
  const dupes = duplicatePageViews(events);
  if (dupes.length) {
    issues.push({
      message: 'Duplicate GA4 page_view on page load',
      detail: `${dupes.map(describeDuplicate).join('; ')} for one page load, usually a hard-coded gtag.js plus a GA4 tag in GTM. Sessions and page views are inflated and engagement metrics skewed.`,
      severity: SEVERITY.HIGH,
    });
  }

  // Debug + PII
  const debug = events.find(
    (e) => e.params._dbg === '1' || e.params['ep.debug_mode'] === 'true' || e.params['epn.debug_mode'] === '1',
  );
  if (debug) {
    issues.push({
      message: 'GA4 debug mode enabled in production',
      detail: `Hits to ${escapeHtml(debug.tid)} carry debug_mode. Debug traffic is excluded from standard reports in GA4, so these visits may be missing from reports.`,
      severity: SEVERITY.MEDIUM,
    });
  }
  // The most serious hit on the page: personal data in a URL or event beats an email address
  // in the page title (usually the business's own contact address, shown on a contact page).
  let piiHit: { e: Ga4Event; pii: PiiHit } | null = null;
  for (const e of events) {
    const pii = findPii(e);
    if (pii && (!piiHit || (piiHit.pii.titleOnly && !pii.titleOnly))) piiHit = { e, pii };
    if (piiHit && !piiHit.pii.titleOnly) break;
  }
  if (piiHit) {
    const { e, pii } = piiHit;
    issues.push(
      pii.titleOnly
        ? {
            message: 'Personal data sent to Google Analytics',
            detail: `A ${escapeHtml(e.en)} hit to ${escapeHtml(e.tid)} has an email address in the page title (<code>${escapeHtml(pii.field)}</code>: ${escapeHtml(pii.sample)}). If it is a person's address, Google Analytics terms forbid sending it; a shared business address is less sensitive, but keep email addresses out of page titles.`,
            severity: SEVERITY.MEDIUM,
          }
        : {
            message: 'Personal data sent to Google Analytics',
            detail: `A ${escapeHtml(e.en)} hit to ${escapeHtml(e.tid)} contains personal data in <code>${escapeHtml(pii.field)}</code> (${escapeHtml(pii.sample)}). Google Analytics terms forbid sending PII; strip it from URLs, titles and event parameters.`,
            severity: SEVERITY.HIGH,
          },
    );
  }

  // Meta Pixel
  const metaDupes = Object.entries(metaHits).filter(([, n]) => n > 1);
  if (metaDupes.length) {
    issues.push({
      message: 'Meta Pixel fires duplicate PageView',
      detail: `${metaDupes.map(([id, n]) => `Pixel ${escapeHtml(id)} sent PageView ${n} times`).join('; ')} on one load, usually the pixel installed both directly and through GTM.`,
      severity: SEVERITY.MEDIUM,
    });
  }

  // dataLayer
  if (input.servedHtml && dataLayerOverwrittenAfterGtm(input.servedHtml)) {
    issues.push({
      message: 'dataLayer is overwritten after GTM loads',
      detail:
        'The served HTML assigns <code>dataLayer = [...]</code> after the GTM snippet. This replaces the array GTM listens to, so earlier pushes (consent defaults, events) are lost. Use <code>window.dataLayer = window.dataLayer || []</code> and push.',
      severity: SEVERITY.MEDIUM,
    });
  }
  // Decided from the hits: a GA4 hit sent once a consent default is in place carries the consent
  // state (gcs / gcd). The dataLayer order alone says nothing: GTM's Consent Initialization trigger
  // sets the default after the gtm.js event, before any tag fires.
  const dl = input.dataLayer;
  const hitsWithoutConsent = events.filter((e) => !e.params.gcs && !e.params.gcd);
  if (dl && dl.consentDefaultIndex >= 0 && hitsWithoutConsent.length > 0) {
    const names = [...new Set(hitsWithoutConsent.map((e) => e.en))].slice(0, 3).map(escapeHtml).join(', ');
    issues.push({
      message: 'Consent Mode default set after tags start',
      detail: `The page sets a Consent Mode default, but ${hitsWithoutConsent.length} GA4 hit(s) (${names}) were sent without consent state (no gcs / gcd parameter), so they went out before the default was set. Set the consent default before loading GTM / gtag config.`,
      severity: SEVERITY.MEDIUM,
    });
  }

  // Internal UTM links
  const utmLinks = input.anchors.filter((a) => {
    try {
      const u = new URL(a);
      return orgDomain(u.hostname) === orgDomain(pageHost) && [...u.searchParams.keys()].some((k) => /^utm_/i.test(k));
    } catch {
      return false;
    }
  });
  if (utmLinks.length) {
    issues.push({
      message: 'Internal links with UTM parameters',
      detail: `${utmLinks.length} internal link(s) carry utm_ parameters (e.g. ${link(utmLinks[0])}). Clicking them starts a new campaign attribution and overwrites the visitor's real source. Use event tracking instead.`,
      severity: SEVERITY.MEDIUM,
    });
  }

  // E-commerce
  if (input.hasProductSchema && events.length > 0 && !events.some((e) => e.en === 'view_item') && !dl?.hasViewItem) {
    issues.push({
      message: 'Product page sends no view_item event',
      detail:
        'This page has Product structured data and GA4 is active, but no view_item event was sent or pushed to the dataLayer. GA4 e-commerce reports (product views, funnels) stay empty without it.',
      severity: SEVERITY.LOW,
    });
  }

  return {
    issues,
    info: {
      ga4Ids,
      pageViews: pageViews.length,
      hits: events.length,
      metaPixelIds: Object.keys(metaHits),
      gtmIds: input.htmlGtmIds,
    },
  };
}

interface PageLike {
  evaluate<T>(fn: () => T): Promise<T>;
}

export class TagRuntimeAnalyzer {
  static async analyze(page: PageLike | null, input: Omit<TagPageInput, 'dataLayer'>) {
    let dataLayer: DataLayerFacts | undefined;
    if (page) {
      try {
        dataLayer = await page.evaluate(readDataLayerFacts);
      } catch {
        dataLayer = undefined;
      }
    }
    const { issues, info } = tagRuntimeIssues({ ...input, dataLayer });
    return { issues, warnings: [] as Issue[], info };
  }
}
