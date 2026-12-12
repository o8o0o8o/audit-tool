/**
 * Helpers for diagnosing and surviving a site that blocks the crawler
 * (rate limits, bot protection / JS challenges). Pure apart from the
 * injectable sleep, so they are unit-testable without a browser or network.
 */

import { THRESHOLDS } from '../constants';
import { isBlockedStatus } from '../model/scan-quality';

/** Minimal header accessor shared by fetch `Headers` and Playwright `response.headers()`. */
export type HeaderSource = { get(name: string): string | null } | Record<string, string | undefined>;

function header(headers: HeaderSource | null | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(name: string): string | null }).get(name);
  }
  const rec = headers as Record<string, string | undefined>;
  const key = Object.keys(rec).find((k) => k.toLowerCase() === name.toLowerCase());
  return key !== undefined ? (rec[key] ?? null) : null;
}

const BODY_HEAD_CHARS = 200;
const DIAGNOSTIC_HEADERS = ['server', 'retry-after', 'cf-ray', 'x-vercel-id'] as const;

/** One log line describing a non-200 response: status, the headers that reveal who blocked it, and the body head. */
export function describeBlockedResponse(
  status: number | null | undefined,
  headers: HeaderSource | null | undefined,
  bodyHead = '',
  url?: string,
): string {
  const parts = [`HTTP ${status ?? 'unknown'}${url ? ` for ${url}` : ''}`];
  for (const name of DIAGNOSTIC_HEADERS) {
    parts.push(`${name}=${header(headers, name) ?? '-'}`);
  }
  const body = bodyHead.replace(/\s+/g, ' ').trim().slice(0, BODY_HEAD_CHARS);
  parts.push(`body="${body}"`);
  return parts.join(' ');
}

/** Retry-After (delta-seconds or HTTP-date) → ms, clamped to the max; absent/0/negative/garbage → default. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number {
  const fallback = THRESHOLDS.RETRY_AFTER_DEFAULT_MS;
  if (!value) return fallback;
  const trimmed = value.trim();
  let ms: number;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return fallback;
    ms = at - now;
  }
  if (!Number.isFinite(ms) || ms <= 0) return fallback;
  return Math.min(ms, THRESHOLDS.RETRY_AFTER_MAX_MS);
}

/** True when the response headers show a bot-protection JS challenge rather than a plain error. */
export function isChallengeResponse(status: number | null | undefined, headers: HeaderSource | null | undefined): boolean {
  if (header(headers, 'cf-mitigated')?.toLowerCase() === 'challenge') return true;
  if (header(headers, 'x-vercel-mitigated')) return true;
  const server = header(headers, 'server')?.toLowerCase() ?? '';
  const blockingStatus = status === 403 || status === 429 || status === 503;
  return blockingStatus && (server.includes('cloudflare') || server.includes('vercel'));
}

/**
 * Markers only a bot-protection page itself carries (challenge scripts, challenge titles such as
 * Cloudflare's "Just a moment...", Imperva's "Pardon Our Interruption" or DDoS-Guard's, captcha
 * frames). Safe on a 2xx page: a real page does not ship them. Phrases count here only as the
 * whole page title.
 */
const CHALLENGE_MARKERS =
  /_cf_chl_opt|cf-browser-verification|<title>\s*just a moment\.\.\.\s*<\/title>|<title>\s*client challenge\s*<\/title>|<title>\s*pardon our interruption\s*<\/title>|<title>\s*ddos-guard\s*<\/title>|<title>\s*checking your browser(?:\.{3}| before accessing[^<]{0,80})?\s*<\/title>|\/_fs-ch-[a-z0-9]+\/|px-captcha|captcha-delivery\.com|incapsula incident id/i;
/**
 * Phrases a challenge page shows, but which a real page can also contain (a PerimeterX sensor
 * script, an "Are you a robot?" form field, a "Protected by DDoS-Guard" footer, an article about
 * bot verification). Trusted only on a response that is not 2xx.
 */
const CHALLENGE_PHRASES =
  /just a moment\.\.\.|attention required! \| cloudflare|enable javascript to proceed|perimeterx|request unsuccessful\. incapsula|ddos-guard|sucuri website firewall|access denied[\s\S]{0,400}reference(?:&#32;|\s)(?:&#35;|#)|verifying you are human|checking your browser before|enable javascript and cookies to continue|pardon our interruption|are you a robot|bot verification/i;
/** Challenge pages are small; a larger body is a real page even when it mentions these services. */
const CHALLENGE_MAX_BODY = 20_000;

const isSmallBody = (body: string | null | undefined): body is string =>
  !!body && body.length < CHALLENGE_MAX_BODY;

/**
 * True when a (small) response body is a bot-protection page rather than the page asked for. On a
 * 2xx answer only the markers a challenge page alone carries count; the looser phrases count only
 * when the status is not 2xx.
 */
export function isChallengeBody(body: string | null | undefined, status: number | null | undefined): boolean {
  if (!isSmallBody(body)) return false;
  if (CHALLENGE_MARKERS.test(body)) return true;
  const ok = typeof status === 'number' && status >= 200 && status < 300;
  return !ok && CHALLENGE_PHRASES.test(body);
}

/**
 * True when a small body has any challenge marker or phrase, whatever the status. Looser than
 * {@link isChallengeBody}: it also matches some real pages that mention bot protection. For callers
 * that would rather drop a real page than read a challenge as the site (the lead fingerprint).
 */
export function mentionsChallenge(body: string | null | undefined): boolean {
  return isSmallBody(body) && (CHALLENGE_MARKERS.test(body) || CHALLENGE_PHRASES.test(body));
}

/**
 * The site refused our request: 401/403/429 (`isBlockedStatus`), LinkedIn-style 999, a
 * bot-challenge response, or a challenge page in place of the resource. Such an answer says
 * nothing about the resource itself, so it is never evidence that it is broken or missing.
 */
export function isBlockedResponse(
  status: number | null | undefined,
  headers?: HeaderSource | null,
  body?: string | null,
): boolean {
  if (status === 999 || isBlockedStatus(status)) return true;
  if (isChallengeResponse(status, headers)) return true;
  return typeof status === 'number' && status >= 400 && isChallengeBody(body, status);
}

/**
 * Why a response says nothing about the page asked for, or null when it can be used as evidence.
 * The site refused us (401/403/429, LinkedIn's 999) or answered with a bot challenge (by its
 * headers or, for a small body, by its text). A bare 503 is a failure, not a refusal (as in
 * `scan-quality.ts`); callers that need the page treat it as unreachable.
 */
export function blockedResponseReason(
  status: number | null | undefined,
  headers: HeaderSource | null | undefined,
  body?: string | null,
): string | null {
  if (isChallengeResponse(status, headers)) return `bot challenge (HTTP ${status})`;
  if (isBlockedStatus(status) || status === 999) return `the site refused the request (HTTP ${status})`;
  if (isChallengeBody(body, status)) return `bot challenge page (HTTP ${status ?? 'unknown'})`;
  return null;
}

export interface RetryableResponse {
  status: number;
  headers: HeaderSource;
}

export interface FetchWithRetryOptions {
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  onRetry?: (attempt: number, waitMs: number) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Call `doFetch`, retrying only on 429 after the (clamped) Retry-After, at most `maxRetries` times. */
export async function fetchWithRetryAfter<T extends RetryableResponse>(
  doFetch: () => Promise<T>,
  options: FetchWithRetryOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? THRESHOLDS.RETRY_AFTER_MAX_RETRIES;
  let response = await doFetch();
  for (let attempt = 1; attempt <= maxRetries && response.status === 429; attempt++) {
    const waitMs = parseRetryAfter(header(response.headers, 'retry-after'));
    options.onRetry?.(attempt, waitMs);
    await sleep(waitMs);
    response = await doFetch();
  }
  return response;
}

export interface MainFrameResponse {
  status: number;
  headers: HeaderSource;
}

/**
 * Status to record for a navigation: the first main-frame response, unless it is a
 * bot challenge, in which case the last main-frame response (the page the challenge
 * navigated on to). A challenge that never cleared keeps its own status.
 */
export function pickFinalMainFrameStatus(responses: readonly MainFrameResponse[]): number | null {
  return pickFinalMainFrame(responses)?.status ?? null;
}

/** The main-frame response {@link pickFinalMainFrameStatus} reads, for callers that need more than its status. */
export function pickFinalMainFrame<T extends MainFrameResponse>(responses: readonly T[]): T | null {
  const first = responses[0];
  if (!first) return null;
  if (!isChallengeResponse(first.status, first.headers)) return first;
  return responses[responses.length - 1]!;
}

/** byError key for a page whose final response was still a challenge (so a challenge 503 differs from a plain 503). */
export function challengeErrorKey(status: number): string {
  return `challenge-${status}`;
}

const BLOCKED_ERROR_KEYS = new Set(['429', '403', challengeErrorKey(429), challengeErrorKey(403), challengeErrorKey(503)]);

export interface CrawlerBlockedInput {
  byError?: Record<string, unknown> | null;
  totalWithoutError?: number | null;
}

export interface CrawlerBlockedResult {
  blocked: boolean;
  pages: number;
}

/** Every page fetch got 429/403/challenge-503 — the site blocked the crawler. A partial block is not reported. */
export function detectCrawlerBlocked(input: CrawlerBlockedInput | null | undefined): CrawlerBlockedResult {
  const byError = input?.byError ?? {};
  if ((input?.totalWithoutError ?? 0) > 0) return { blocked: false, pages: 0 };
  let blockedPages = 0;
  for (const [key, value] of Object.entries(byError)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    if (!BLOCKED_ERROR_KEYS.has(key)) return { blocked: false, pages: 0 };
    blockedPages += value.length;
  }
  return blockedPages > 0 ? { blocked: true, pages: blockedPages } : { blocked: false, pages: 0 };
}

/** One-sentence explanation of a blocked crawl, shared by the HTML and Phase 2 reports. */
export function crawlerBlockedMessage(pages: number): string {
  return `The site blocked the crawler (HTTP 429/403 or a bot challenge on every request) — this audit covers only ${pages} page${pages === 1 ? '' : 's'}.`;
}
