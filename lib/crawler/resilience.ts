/**
 * Resilience utilities for the Crawler Engine
 * Circuit breaker, backoff, timeout, and error handling
 */

import type { FailureTracker, BackoffState, CrawlResults, ReportIssueFn } from './crawler-types';
import { CRAWL_SETTINGS } from '../constants';
import { getPaginationSeriesKey } from '../utils';

/**
 * Get backoff delay for an error type using exponential backoff
 */
export function getBackoffDelay(errorType: string, backoffState: Map<string, BackoffState>): number {
  const state = backoffState.get(errorType) ?? { attempts: 0, lastAttempt: 0 };
  const now = Date.now();

  // Reset if last attempt was more than 5 minutes ago
  if (now - state.lastAttempt > CRAWL_SETTINGS.BACKOFF_RESET_TIMEOUT_MS) {
    state.attempts = 0;
  }

  // Exponential backoff: 1s, 2s, 4s, 8s, max 30s
  const delay = Math.min(
    CRAWL_SETTINGS.BACKOFF_BASE_DELAY_MS * Math.pow(2, state.attempts),
    CRAWL_SETTINGS.BACKOFF_MAX_DELAY_MS,
  );

  // Update state
  state.attempts++;
  state.lastAttempt = now;
  backoffState.set(errorType, state);

  return delay;
}

/**
 * Check if circuit breaker should prevent crawling
 * Opens circuit after 10 consecutive failures, closes after 60s cooldown
 */
export function isCircuitOpen(tracker: FailureTracker, now: number = Date.now()): boolean {
  if (tracker.circuitOpen) {
    // Check if cooldown has passed
    if (now - tracker.circuitOpenTime > CRAWL_SETTINGS.CIRCUIT_BREAKER_COOLDOWN_MS) {
      console.log('🔌 Circuit breaker: Cooldown passed, closing circuit (half-open state)');
      tracker.circuitOpen = false;
      tracker.consecutiveFailures = Math.floor(CRAWL_SETTINGS.CIRCUIT_BREAKER_THRESHOLD / 2); // Half-open: reduce threshold
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Waits while the circuit breaker is open, in steps of at most 10 s, and returns once it closes or
 * `shouldStop` says the crawl is stopping. The crawl loop calls it before it takes the next batch, so
 * the wait never moves the loop past URLs it has not loaded.
 */
export async function waitForCircuitClose(
  tracker: FailureTracker,
  shouldStop: () => boolean,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => number = Date.now,
): Promise<void> {
  while (!shouldStop() && isCircuitOpen(tracker, now())) {
    const cooldownRemaining = CRAWL_SETTINGS.CIRCUIT_BREAKER_COOLDOWN_MS - (now() - tracker.circuitOpenTime);
    console.warn(`⚡ Circuit breaker open. Waiting ${Math.ceil(cooldownRemaining / 1000)}s before retrying...`);
    // +1 ms: the circuit closes only once the cooldown has fully passed.
    await sleep(Math.max(1, Math.min(cooldownRemaining + 1, 10000)));
  }
}

/**
 * Record a failure for circuit breaker
 */
export function recordFailure(tracker: FailureTracker, _errorType: string): void {
  tracker.consecutiveFailures++;
  tracker.lastFailureTime = Date.now();

  if (tracker.consecutiveFailures >= CRAWL_SETTINGS.CIRCUIT_BREAKER_THRESHOLD && !tracker.circuitOpen) {
    console.warn(`⚡ Circuit breaker: Opening after ${CRAWL_SETTINGS.CIRCUIT_BREAKER_THRESHOLD} consecutive failures`);
    tracker.circuitOpen = true;
    tracker.circuitOpenTime = Date.now();
  }
}

/**
 * Record a success - resets failure counter
 */
export function recordSuccess(tracker: FailureTracker, backoffState: Map<string, BackoffState>): void {
  tracker.consecutiveFailures = 0;
  // Clear backoff state on success
  backoffState.clear();
}

/**
 * Update the per-series broken-pagination streak for one crawled URL.
 *
 * Only URLs that belong to a pagination series (`…/page/{N}`, `?page=N`)
 * participate — broken pagination is a self-referential "next" link advancing
 * into nonexistent pages, a per-series phenomenon. A not-found response (hard
 * 404 or soft 404) extends that series' streak; any real response ends it.
 * Dead one-off URLs (e.g. stale sitemap entries) never touch any streak, so a
 * finite set of dead pages is crawled and reported rather than aborting, and
 * several independently-paginated sections each ending with one trailing 404
 * can't aggregate into a false abort.
 */
export function recordPaginationNotFound(tracker: FailureTracker, url: string, isNotFound: boolean): void {
  const seriesKey = getPaginationSeriesKey(url);
  if (!seriesKey) return;
  if (isNotFound) {
    tracker.paginationNotFoundStreak.set(seriesKey, (tracker.paginationNotFoundStreak.get(seriesKey) ?? 0) + 1);
    tracker.last404Url = url;
  } else {
    tracker.paginationNotFoundStreak.set(seriesKey, 0);
  }
}

/**
 * Return the pagination series with the longest current not-found streak (the
 * candidate for a broken-pagination abort), or count 0 when no series is dead.
 */
export function worstPaginationStreak(tracker: FailureTracker): { series?: string; count: number } {
  let series: string | undefined;
  let count = 0;
  for (const [s, c] of tracker.paginationNotFoundStreak) {
    if (c > count) {
      count = c;
      series = s;
    }
  }
  return { series, count };
}

/**
 * Wrap a promise with a timeout
 * Uses AbortController pattern for cleaner cancellation handling
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string = 'Observer timeout',
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        reject(new Error(message));
      }
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([promise, timeoutPromise]);
    settled = true;
    return result;
  } catch (error: unknown) {
    settled = true;
    throw error;
  } finally {
    clearTimeout(timeoutId);
    // Attach catch to original promise to prevent unhandled rejection warning
    // Only ignore errors if we timed out - otherwise log unexpected errors
    // that occur after the race is settled
    promise.catch((err) => {
      if (timedOut) {
        // Expected: timeout won the race, original promise rejected later
        // Log at debug level for troubleshooting
        console.debug?.(`[withTimeout] Post-timeout rejection for "${message}": ${err.message}`);
      } else if (!settled) {
        // Unexpected: promise rejected but race somehow didn't catch it
        console.error(`[withTimeout] Unexpected unhandled rejection: ${err.message}`);
      }
      // If settled is true and not timedOut, the error was already thrown/handled
    });
  }
}

/** The byError categories `handlePageError` writes URL arrays under. */
export const FAILURE_CATEGORIES = [
  'timeout',
  'dns_error',
  'connection_error',
  'ssl_error',
  'redirect_error',
  'navigation_error',
  'crashed',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

function failureCountKey(category: FailureCategory): string {
  return category === 'crashed' ? 'totalCrashed' : `total_${category}`;
}

/**
 * Categorize error type for better debugging and reporting
 */
export function categorizeError(error: Error): FailureCategory {
  const message = (error.message || '').toLowerCase();
  const name = (error.name || '').toLowerCase();

  // Timeout errors
  if (
    message.includes('timeout') ||
    message.includes('timed out') ||
    name.includes('timeout') ||
    message.includes('observer timeout')
  ) {
    return 'timeout';
  }

  // DNS/Network resolution errors
  if (message.includes('err_name_not_resolved') || message.includes('getaddrinfo') || message.includes('dns')) {
    return 'dns_error';
  }

  // Connection errors
  if (
    message.includes('err_connection') ||
    message.includes('econnrefused') ||
    message.includes('econnreset') ||
    message.includes('connection refused')
  ) {
    return 'connection_error';
  }

  // SSL/TLS errors
  if (message.includes('ssl') || message.includes('certificate') || message.includes('err_cert')) {
    return 'ssl_error';
  }

  // Too many redirects
  if (message.includes('err_too_many_redirects') || message.includes('redirect')) {
    return 'redirect_error';
  }

  // Navigation errors
  if (message.includes('navigation') || message.includes('net::')) {
    return 'navigation_error';
  }

  // Default to crashed
  return 'crashed';
}

/**
 * Get a user-friendly error explanation
 */
export function getFriendlyErrorMessage(errorType: string): string {
  const messages: Record<string, string> = {
    timeout: 'Page took too long to load (>30s). The server may be slow or blocking automated requests.',
    dns_error: 'Could not resolve domain. Check the URL spelling and DNS configuration.',
    connection_error: 'Connection refused. The server may be down or blocking the request.',
    ssl_error: 'SSL/TLS certificate error. The site may have an expired or invalid certificate.',
    redirect_error: 'Too many redirects. Check for redirect loops in server configuration.',
    navigation_error: 'Navigation failed. The page may have returned an unexpected response.',
    crashed: 'Page caused the browser to crash. It may have excessive JavaScript or memory usage.',
  };
  return messages[errorType] || 'Unknown error occurred.';
}

/**
 * Track a URL in a byError category (initializes array + counter if needed)
 */
function trackByErrorCategory(
  byError: Record<string, string[] | number>,
  category: string,
  countKey: string,
  url: string,
): void {
  if (!Array.isArray(byError[category])) {
    byError[category] = [];
    byError[countKey] = 0;
  }
  (byError[category] as string[]).push(url);
  byError[countKey] = ((byError[countKey] as number) || 0) + 1;
}

/**
 * Handle page load error with categorization
 */
export function handlePageError(
  error: Error,
  url: string,
  results: CrawlResults,
  verbose: boolean,
  reportIssue: ReportIssueFn,
  saveAttempt: (url: string) => void,
  checkAttempts: (url: string) => void,
): void {
  const errorType = categorizeError(error);
  const messageOverall = `${error.name} ${error.message} ${(error as Error & { cause?: string }).cause ?? ''}`.trim();
  const friendlyMessage = getFriendlyErrorMessage(errorType);

  // Log user-friendly message, with raw error in verbose or non-TTY mode
  if (verbose) {
    console.log(`\x1b[31m✗\x1b[0m ${url}\n  [${errorType}] ${friendlyMessage}\n  Raw: ${messageOverall}`);
  } else {
    console.log(`\x1b[31m✗\x1b[0m ${url} - ${friendlyMessage}`);
  }

  // A retried URL is counted once, on its first recorded failure. Membership in
  // the failure arrays (not `attempts`) decides it: the crawler's outer catch
  // bumps `attempts` without recording a failure here.
  const alreadyRecorded = FAILURE_CATEGORIES.some((category) => {
    const list = results.pageData.byError[category];
    return Array.isArray(list) && list.includes(url);
  });
  if (!alreadyRecorded) {
    results.pageData.totalWithError += 1;

    const byError = results.pageData.byError;
    trackByErrorCategory(byError, errorType, failureCountKey(errorType), url);

    // Also track in legacy "crashed" category for backwards compatibility
    if (errorType !== 'crashed') {
      trackByErrorCategory(byError, 'crashed', 'totalCrashed', url);
    }
  }

  saveAttempt(url);
  checkAttempts(url);
}

/**
 * Undo the failure bookkeeping for a URL whose retry succeeded: removes every
 * occurrence of it from the failure arrays (restored checkpoints may hold
 * duplicates) and decrements `totalWithError` once.
 */
export function reconcileRetrySuccess(results: CrawlResults, url: string): void {
  const byError = results.pageData.byError;
  let wasFailed = false;
  for (const category of FAILURE_CATEGORIES) {
    const list = byError[category];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((u) => u !== url);
    const removed = list.length - kept.length;
    if (removed === 0) continue;
    wasFailed = true;
    byError[category] = kept;
    const countKey = failureCountKey(category);
    byError[countKey] = Math.max(0, ((byError[countKey] as number) || 0) - removed);
  }
  if (wasFailed) {
    results.pageData.totalWithError = Math.max(0, results.pageData.totalWithError - 1);
  }
}
