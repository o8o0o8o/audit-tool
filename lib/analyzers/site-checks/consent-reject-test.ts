/**
 * Consent reject test: opens the homepage in a fresh browser context, clicks
 * the cookie banner's "Reject" button, then visits a second internal page and
 * records network requests and cookies. Tracker hits sent after an explicit
 * reject, and tracking cookies set or rewritten after it, are a GDPR/ePrivacy
 * violation. Cookies already set before the click are not counted (they are
 * the pre-consent finding), and neither are tracker script downloads: only
 * the hits that send data.
 *
 * The Browser is injected through minimal structural interfaces so tests can
 * run offline; a Playwright `Browser` satisfies them.
 *
 * No banner / no reject button found ⇒ the check row is 'skipped' with no
 * finding: CookieConsentAnalyzer already reports missing banners.
 */

import { SEVERITY } from '../../constants';
import type { Issue } from '../../types';
import { escapeHtml } from '../../utils';
import type { SiteProbeResult } from './site-checks-types';

// ─── injected browser surface ───────────────────────────────────────────────

export interface ConsentLocator {
  first(): ConsentLocator;
  isVisible(): Promise<boolean>;
  click(opts?: { timeout?: number }): Promise<void>;
}

export interface ConsentFrame {
  locator(selector: string): ConsentLocator;
  /** Frame address, to recognise a consent tool's own iframe (Playwright frames have it). */
  url?(): string;
}

export interface ConsentRequest {
  url(): string;
  /** Playwright's resource type ('script', 'image', 'fetch'…), when known. */
  resourceType?(): string;
}

export interface ConsentCookie {
  name: string;
  domain: string;
  value?: string;
  expires?: number;
}

export interface ConsentPage extends ConsentFrame {
  goto(
    url: string,
    opts?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number },
  ): Promise<unknown>;
  waitForLoadState(state: 'networkidle', opts?: { timeout?: number }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  on(event: 'request', listener: (req: ConsentRequest) => void): unknown;
  frames(): ConsentFrame[];
  mainFrame(): ConsentFrame;
}

export interface ConsentContext {
  newPage(): Promise<ConsentPage>;
  cookies(): Promise<ConsentCookie[]>;
  close(): Promise<void>;
}

export interface ConsentBrowser {
  newContext(opts?: { userAgent?: string; locale?: string }): Promise<ConsentContext>;
}

// ─── reject-button detection ────────────────────────────────────────────────

/** Known CMP reject buttons, tried before the text fallback. */
export const CMP_REJECT_SELECTORS: { cmp: string; selector: string }[] = [
  { cmp: 'OneTrust', selector: '#onetrust-reject-all-handler' },
  { cmp: 'Cookiebot', selector: '#CybotCookiebotDialogBodyButtonDecline' },
  { cmp: 'Usercentrics', selector: '[data-testid="uc-deny-all-button"]' },
  { cmp: 'Didomi', selector: '#didomi-notice-disagree-button' },
  { cmp: 'Complianz', selector: '.cmplz-deny' },
  { cmp: 'Quantcast', selector: '.qc-cmp2-summary-buttons button[mode="secondary"]' },
  { cmp: 'Termly', selector: '[data-tid="banner-decline"]' },
  { cmp: 'Iubenda', selector: '.iubenda-cs-reject-btn' },
  { cmp: 'CookieYes', selector: '.cky-btn-reject' },
  { cmp: 'Borlabs', selector: '#BorlabsCookieBox [data-cookie-refuse], a._brlbs-refuse-btn, ._brlbs-refuse' },
];

export const REJECT_TEXTS = [
  'Reject all',
  'Reject',
  'Decline',
  'Decline all',
  'Only necessary',
  'Necessary only',
  'Ablehnen',
  'Alle ablehnen',
  'Refuser',
  'Tout refuser',
  'Rechazar',
  'Rechazar todo',
];

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A button whose whole text is a reject phrase, anywhere in a frame (used inside a consent tool's iframe). */
export const REJECT_BUTTON_SELECTOR = `:is(button, a, [role="button"]):text-matches("^\\\\s*(?:${REJECT_TEXTS.map(escRe).join('|')})\\\\s*$", "i")`;

/**
 * Elements a consent prompt lives in, by id, class or label. "Decline" or "Reject" elsewhere on
 * the page (a newsletter pop-up, a job application, a meeting invite) is not a consent choice.
 */
export const CONSENT_CONTAINER_SELECTOR = [
  'cookie',
  'consent',
  'gdpr',
  // Not a bare "cmp": Adobe AEM names every component `cmp-…`. The consent tools' own names.
  'cmpbox',
  'cmp-banner',
  'cmp-consent',
  'cmpwrapper',
  'privacy-banner',
  'onetrust',
  'cookiebot',
  'didomi',
  'usercentrics',
  'truste',
  'osano',
  'iubenda',
  'termly',
  'cky-',
  'qc-cmp',
  'sp_message',
]
  .flatMap((k) => [`[id*="${k}" i]`, `[class*="${k}" i]`])
  // A whole `cmp` class or id token (consentmanager's `#cmpbox` aside, some tools use `class="cmp"`).
  .concat(['[class~="cmp" i]', '[id="cmp" i]'])
  .concat(['[aria-label*="cookie" i]', '[aria-label*="consent" i]'])
  .join(', ');
/** The text fallback on the site's own pages: a reject button inside a cookie or consent container. */
export const REJECT_TEXT_SELECTOR = `:is(${CONSENT_CONTAINER_SELECTOR}) ${REJECT_BUTTON_SELECTOR}`;
/** Hosts that serve a consent tool's prompt in an iframe (Sourcepoint, TrustArc, consentmanager, …). */
const CMP_FRAME_HOST =
  /(?:^|\.)(?:privacy-mgmt\.com|trustarc\.com|truste\.com|consentmanager\.net|consensu\.org|cookiebot\.com|usercentrics\.eu|onetrust\.com|cookielaw\.org)$/i;

/** True for an iframe served by a consent tool: the whole frame is the prompt. */
export function isCmpFrame(frame: ConsentFrame): boolean {
  try {
    const u = frame.url?.();
    return !!u && CMP_FRAME_HOST.test(new URL(u).hostname);
  } catch {
    return false;
  }
}

async function visible(frame: ConsentFrame, selector: string): Promise<ConsentLocator | null> {
  try {
    const loc = frame.locator(selector).first();
    return (await loc.isVisible()) ? loc : null;
  } catch {
    return null;
  }
}

/** Searches the main frame, then first-level iframes (`frames()` includes them). */
export async function findRejectButton(page: ConsentPage): Promise<{ locator: ConsentLocator; via: string } | null> {
  const main = page.mainFrame();
  const frames = [main, ...page.frames().filter((f) => f !== main)];
  for (const frame of frames) {
    for (const { cmp, selector } of CMP_REJECT_SELECTORS) {
      const loc = await visible(frame, selector);
      if (loc) return { locator: loc, via: cmp };
    }
  }
  for (const frame of frames) {
    // Inside a consent tool's own iframe the whole frame is the prompt; elsewhere the button
    // must sit in a cookie / consent container.
    const loc = await visible(frame, isCmpFrame(frame) ? REJECT_BUTTON_SELECTOR : REJECT_TEXT_SELECTOR);
    if (loc) return { locator: loc, via: 'button text' };
  }
  return null;
}

// ─── tracker classification ─────────────────────────────────────────────────
// CookieConsentAnalyzer does not export its tracker lists, so a compact list
// of the common ad/analytics endpoints lives here. Only hits count: the
// request that sends data. Downloading a tag's script (fbevents.js, insight.min.js,
// the Clarity loader) sends nothing about the visitor by itself.

export const TRACKER_RULES: { vendor: string; test: (u: URL) => boolean }[] = [
  {
    vendor: 'Google Analytics',
    test: (u) =>
      /(^|\.)(google-analytics\.com|googletagmanager\.com|analytics\.google\.com)$/.test(u.hostname) &&
      /\/(?:[gjr]\/|mp\/)?collect\b/.test(u.pathname),
  },
  {
    vendor: 'Google Ads / DoubleClick',
    test: (u) => /(^|\.)(doubleclick\.net|googleadservices\.com)$/.test(u.hostname),
  },
  {
    vendor: 'Meta Pixel',
    test: (u) => /(^|\.)facebook\.com$/.test(u.hostname) && /^\/tr\/?$/.test(u.pathname),
  },
  { vendor: 'TikTok Pixel', test: (u) => /(^|\.)analytics\.tiktok\.com$/.test(u.hostname) },
  { vendor: 'LinkedIn Insight', test: (u) => /(^|\.)px\.ads\.linkedin\.com$/.test(u.hostname) },
  { vendor: 'Microsoft Ads (UET)', test: (u) => /(^|\.)bat\.bing\.com$/.test(u.hostname) },
  { vendor: 'Hotjar', test: (u) => /(^|\.)hotjar\.(com|io)$/.test(u.hostname) },
  {
    vendor: 'Microsoft Clarity',
    test: (u) => /(^|\.)clarity\.ms$/.test(u.hostname) && /\/collect\b/.test(u.pathname),
  },
  { vendor: 'Segment', test: (u) => /(^|\.)(segment\.io|segment\.com)$/.test(u.hostname) },
  { vendor: 'Mixpanel', test: (u) => /(^|\.)mixpanel\.com$/.test(u.hostname) },
  { vendor: 'Amplitude', test: (u) => /(^|\.)amplitude\.com$/.test(u.hostname) },
  { vendor: 'Criteo', test: (u) => /(^|\.)criteo\.(com|net)$/.test(u.hostname) },
  { vendor: 'Taboola', test: (u) => /(^|\.)taboola\.com$/.test(u.hostname) },
  { vendor: 'Outbrain', test: (u) => /(^|\.)outbrain\.com$/.test(u.hostname) },
  { vendor: 'Pinterest Tag', test: (u) => /(^|\.)ct\.pinterest\.com$/.test(u.hostname) },
];

/**
 * Google Consent Mode "cookieless pings": with consent denied, gtag still sends
 * collect hits but marks them with `gcs=G1x0` (3rd char = analytics_storage, 0 =
 * denied) and sets no cookies. Google documents this as consent-respecting, so
 * these requests are not counted as violations.
 */
export function isConsentModeDeniedPing(u: URL): boolean {
  const gcs = u.searchParams.get('gcs');
  return !!gcs && /^G1[01]0$/.test(gcs);
}

/** A tag library download (a .js file, or a loader path that serves one), not a hit. */
export function isTagScriptUrl(u: URL): boolean {
  return /\.m?js$/i.test(u.pathname) || /^\/(?:tag\/|signals\/config\/|gtag\/js|gtm\.js)/.test(u.pathname);
}

/** Vendor name when the URL is a tracking hit that counts as a violation. */
export function trackerVendor(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (isTagScriptUrl(u)) return null;
  const rule = TRACKER_RULES.find((r) => r.test(u));
  if (!rule) return null;
  if (isConsentModeDeniedPing(u)) return null;
  return rule.vendor;
}

const TRACKING_COOKIES: { vendor: string; re: RegExp }[] = [
  { vendor: 'Google Analytics', re: /^(_ga|_ga_.+|_gid|_gat.*)$/ },
  { vendor: 'Google Ads / DoubleClick', re: /^(_gcl_au|_gcl_aw|IDE|test_cookie)$/ },
  { vendor: 'Meta Pixel', re: /^(_fbp|_fbc|fr)$/ },
  { vendor: 'Hotjar', re: /^_hj/ },
  { vendor: 'Microsoft Clarity', re: /^(_clck|_clsk|CLID)$/ },
  { vendor: 'Microsoft Ads (UET)', re: /^(_uetsid|_uetvid)$/ },
  { vendor: 'TikTok Pixel', re: /^(_ttp|ttp)$/ },
  { vendor: 'LinkedIn Insight', re: /^(li_.+|bcookie|lidc|UserMatchHistory)$/ },
];

export function trackingCookieVendor(name: string): string | null {
  return TRACKING_COOKIES.find((c) => c.re.test(name))?.vendor ?? null;
}

// ─── verdict ────────────────────────────────────────────────────────────────

export interface RejectObservation {
  /** Requests sent after the reject click (tag script downloads may be included; they are skipped). */
  requests: string[];
  /** Cookies that are new, or whose value changed, after the reject click. */
  cookies: ConsentCookie[];
}

const cookieKey = (c: ConsentCookie) => `${c.name}@${c.domain}`;

/** Cookies set or rewritten after `before` was taken: new names, or the same cookie with a new value. */
export function cookiesSetAfter(before: ConsentCookie[], after: ConsentCookie[]): ConsentCookie[] {
  const earlier = new Map(before.map((c) => [cookieKey(c), c]));
  return after.filter((c) => {
    const prev = earlier.get(cookieKey(c));
    return !prev || (c.value !== undefined && prev.value !== c.value);
  });
}

export function consentRejectVerdict(obs: RejectObservation, cmp: string): Issue | null {
  const vendors = new Map<string, Set<string>>();
  const add = (vendor: string, evidence: string) => {
    const s = vendors.get(vendor) ?? new Set<string>();
    if (s.size < 3) s.add(evidence);
    vendors.set(vendor, s);
  };
  for (const r of obs.requests) {
    const v = trackerVendor(r);
    if (v) add(v, `request ${r.length > 120 ? `${r.slice(0, 120)}…` : r}`);
  }
  for (const c of obs.cookies) {
    const v = trackingCookieVendor(c.name);
    if (v) add(v, `cookie ${c.name} (${c.domain})`);
  }
  if (!vendors.size) return null;
  const list = [...vendors]
    .map(([v, ev]) => `<strong>${escapeHtml(v)}</strong>: ${escapeHtml([...ev].join(', '))}`)
    .join(' | ');
  return {
    message: 'Trackers still run after consent is rejected',
    detail: `After clicking reject in the cookie banner (${escapeHtml(cmp)}) and opening another page, these trackers still sent data or set cookies: ${list}. Under GDPR/ePrivacy, non-essential tracking must not run once consent is refused. Make sure tags are gated by the CMP (or Google Consent Mode in advanced mode with denied defaults). Only tracking hits and cookies set or changed after the click are counted; cookies from before the click, tag script downloads and cookieless Consent Mode pings (gcs=G100/G110) are not.`,
    severity: SEVERITY.HIGH,
  };
}

// ─── runner ─────────────────────────────────────────────────────────────────

export interface ConsentRejectOptions {
  /** Second internal URL visited after rejecting. Defaults to the homepage again. */
  secondUrl?: string;
  userAgent?: string;
  /** Wait for the CMP to render after load (ms). */
  cmpWaitMs?: number;
}

const skipped = (note: string): SiteProbeResult => ({
  issues: [],
  checks: [{ id: 'consent-reject', label: 'Trackers after consent reject', status: 'skipped', note }],
});

export class ConsentRejectTest {
  static async probe(
    browser: ConsentBrowser,
    homeUrl: string,
    opts: ConsentRejectOptions = {},
  ): Promise<SiteProbeResult> {
    let context: ConsentContext | null = null;
    try {
      context = await browser.newContext({ userAgent: opts.userAgent, locale: 'en-US' });
      const page = await context.newPage();
      const requests: string[] = [];
      let recording = false;
      page.on('request', (req) => {
        if (!recording) return;
        // Stylesheets and fonts carry no visitor data. Scripts are kept: some trackers send
        // their hit as a script request (Google Ads viewthroughconversion, JSONP
        // collectors); `trackerVendor` drops plain tag library downloads by URL.
        let type: string | undefined;
        try {
          type = req.resourceType?.();
        } catch {
          type = undefined;
        }
        if (type === 'stylesheet' || type === 'font') return;
        requests.push(req.url());
      });

      await page.goto(homeUrl, { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(opts.cmpWaitMs ?? 2500);
      const button = await findRejectButton(page);
      if (!button) return skipped('no cookie banner reject button found');

      // Cookies set before the click are the pre-consent finding, not this one.
      const before = await context.cookies();
      recording = true;
      await button.locator.click({ timeout: 5000 });
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
      await page.goto(opts.secondUrl ?? homeUrl, { waitUntil: 'load', timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
      const cookies = cookiesSetAfter(before, await context.cookies());

      const issue = consentRejectVerdict({ requests, cookies }, button.via);
      return {
        issues: issue ? [issue] : [],
        checks: [
          {
            id: 'consent-reject',
            label: 'Trackers after consent reject',
            status: issue ? 'fail' : 'pass',
            note: issue ? `trackers active after reject (${button.via})` : `no trackers after reject (${button.via})`,
          },
        ],
      };
    } catch (e) {
      // Navigation / browser failure: never a finding.
      return skipped(`test failed: ${e instanceof Error ? e.message.split('\n')[0] : 'error'}`);
    } finally {
      await context?.close().catch(() => undefined);
    }
  }
}
