/**
 * Robots.txt Parser
 * Fetches and parses robots.txt files according to the robots exclusion protocol
 * Includes comprehensive SEO validation and best practices checks
 */

import { SEVERITY, SEVERITY_ORDER, THRESHOLDS } from '../constants';
import { escapeHtml, formatBytes, readResponseTextCapped } from '../utils';
import { fetchTextViaBrowser } from '../crawler/browser-fetch';
import { describeBlockedResponse, fetchWithRetryAfter } from '../utils/blocked-fetch';

/** True when the text contains at least one robots.txt directive (vs. an HTML challenge page). */
function looksLikeRobots(text: string): boolean {
  return /(^|\n)\s*(user-agent|disallow|allow|sitemap|crawl-delay|host)\s*:/i.test(text);
}

// Maximum robots.txt size (Google's limit is 500KB)
const MAX_ROBOTS_SIZE = 500 * 1024;

// Important bots to check for blocking
const IMPORTANT_BOTS = ['googlebot', 'bingbot', 'googlebot-image', 'googlebot-news', 'googlebot-video', 'applebot', 'duckduckbot', 'yandexbot'];

// Sensitive paths that shouldn't be exposed in robots.txt
const SENSITIVE_PATHS = [
  /^\/(admin|administrator|wp-admin|backend|dashboard)/i,
  /^\/(backup|backups|db|database|dump)/i,
  /^\/(config|configuration|settings|\.env)/i,
  /^\/(private|secret|internal|hidden)/i,
  /^\/(api\/admin|api\/internal|api\/debug)/i,
  /^\/(phpmyadmin|adminer|cpanel)/i,
  /^\/(\.git|\.svn|\.hg)/i,
  /^\/(test|staging|dev)(?:\/|$)/i,
];

// Common problematic patterns
const PROBLEMATIC_PATTERNS: Array<{ pattern: string; description: string; exact?: RegExp }> = [
  // Only the bare rule blocks every query string: "/*?gclid=" blocks just URLs whose query starts with gclid=.
  { pattern: '/*?', description: 'Blocks all URLs with query parameters', exact: /^\/?\*\?\**\$?$/ },
  { pattern: '/*.php', description: 'Blocks all PHP files' },
  { pattern: '/search', description: 'Blocks search pages (may affect internal search indexing)' },
  { pattern: '/tag', description: 'Blocks tag pages' },
  { pattern: '/category', description: 'Blocks category pages' },
];

/** What a Disallow path blocks that a site rarely means to block (descriptions of the matching patterns). */
export function problematicDisallowPatterns(disallowPath: string): string[] {
  return PROBLEMATIC_PATTERNS.filter((p) =>
    p.exact ? p.exact.test(disallowPath) : disallowPath.includes(p.pattern) || disallowPath === p.pattern,
  ).map((p) => p.description);
}

interface RobotsRules {
  allow: string[];
  disallow: string[];
}

interface RobotsResult {
  sitemaps: string[];
  userAgents: Record<string, RobotsRules>;
  crawlDelay: Record<string, number>;
  host: string | null;
  errors: Array<{ message: string; detail: string | null; severity: string }>;
  metadata: {
    size: number;
    responseTime: number;
    contentType: string | null;
    statusCode: number | null;
    servedHost?: string;
  };
}

type RobotsFinding = RobotsResult['errors'][number];

interface ParseStop {
  line: number;
  sitemapsLeftOut: number;
}

// Most items one finding's detail names before "and N more".
const MAX_LISTED = 5;

function listFirst(items: string[], separator: string): string {
  const shown = items.slice(0, MAX_LISTED).join(separator);
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

function stripComment(rawLine: string): string {
  const commentIndex = rawLine.indexOf('#');
  return (commentIndex >= 0 ? rawLine.slice(0, commentIndex) : rawLine).trim();
}

/** Parse field:value (handle both "field: value" and "field:value"); null when there is no colon. */
function splitDirective(line: string): { field: string; value: string } | null {
  const colonIndex = line.indexOf(':');
  if (colonIndex === -1) return null;
  return { field: line.slice(0, colonIndex).toLowerCase().trim(), value: line.slice(colonIndex + 1).trim() };
}

/** The non-empty Sitemap values of the file, with their 1-based line numbers. */
function sitemapLines(rawLines: string[]): Array<{ url: string; lineNumber: number }> {
  return rawLines.flatMap((rawLine, index) => {
    const directive = splitDirective(stripComment(rawLine));
    return directive?.field === 'sitemap' && directive.value ? [{ url: directive.value, lineNumber: index + 1 }] : [];
  });
}

/**
 * Reads robots.txt lines into a result. RFC 9309: consecutive User-agent lines form one group,
 * and the rules that follow apply to every agent in it. Every agent, Sitemap line and parse finding
 * costs one entry of THRESHOLDS.MAX_ROBOTS_ENTRIES, and a rule line costs one entry per agent of its
 * group, since each agent stores its own copy; so many agents times many rules cannot make the work
 * grow past it. The characters of those copies are bounded by THRESHOLDS.MAX_ROBOTS_RULE_TEXT as well.
 * The rules are read top to bottom first, leaving one entry per Sitemap line (at least one, for the
 * fallback /sitemap.xml added when the file has none; at most half the budget); Sitemap lines belong
 * to no group, so they are stored after the rules, from what is left. Past the rules' stop the lines
 * are read only for a `User-agent: *`.
 */
class RobotsLineReader {
  readonly #result: RobotsResult;
  #group = new Set<string>();
  #groupHasRules = false;
  #limit: number = THRESHOLDS.MAX_ROBOTS_ENTRIES;
  #used = 0;
  #ruleText = 0;
  #reportedBlocked = new Set<string>();

  constructor(result: RobotsResult) {
    this.#result = result;
  }

  /**
   * `stop`: where the limits stopped the parse, and how many Sitemap lines were left out.
   * `unreadAgents`: the agents of the group the limit cut off before any of their rules,
   * plus `*` when it is declared past the stop.
   */
  read(content: string): { stop: ParseStop | null; unreadAgents: Set<string> } {
    const rawLines = content.split('\n');
    const sitemaps = sitemapLines(rawLines);
    this.#limit =
      THRESHOLDS.MAX_ROBOTS_ENTRIES - Math.min(Math.max(sitemaps.length, 1), THRESHOLDS.MAX_ROBOTS_ENTRIES / 2);
    const { ruleStop, unreadAgents } = this.#readRules(rawLines);
    this.#limit = THRESHOLDS.MAX_ROBOTS_ENTRIES;

    const firstLeftOut = sitemaps.findIndex(({ url }) => !this.#addSitemap(url));
    const sitemapsLeftOut = firstLeftOut === -1 ? 0 : sitemaps.length - firstLeftOut;
    const line = ruleStop ?? (firstLeftOut === -1 ? null : sitemaps[firstLeftOut].lineNumber);
    return { stop: line === null ? null : { line, sitemapsLeftOut }, unreadAgents };
  }

  #readRules(rawLines: string[]): { ruleStop: number | null; unreadAgents: Set<string> } {
    for (let index = 0; index < rawLines.length; index++) {
      const line = stripComment(rawLines[index]);
      if (!line) continue;

      if (!this.#readLine(line, rawLines[index], index + 1)) {
        const unreadAgents = new Set(
          [...this.#group].filter((agent) => {
            const rules = this.#result.userAgents[agent];
            return !rules.allow.length && !rules.disallow.length;
          }),
        );
        this.#readPastStop(rawLines.slice(index), unreadAgents);
        return { ruleStop: index + 1, unreadAgents };
      }
    }
    return { ruleStop: null, unreadAgents: new Set() };
  }

  #readPastStop(rawLines: string[], unreadAgents: Set<string>) {
    for (const rawLine of rawLines) {
      const directive = splitDirective(stripComment(rawLine));
      if (directive?.field === 'user-agent' && (directive.value || '*') === '*') unreadAgents.add('*');
    }
  }

  /** Applies the line whole, or stores nothing and returns false when it would go past the limit. */
  #readLine(line: string, rawLine: string, lineNumber: number): boolean {
    const directive = splitDirective(line);
    if (!directive) {
      return this.#addFinding({
        message: 'Invalid line in robots.txt',
        detail: `Line ${lineNumber}: "${rawLine.trim()}" - missing colon separator`,
        severity: SEVERITY.LOW,
      });
    }

    const { field, value } = directive;
    switch (field) {
      case 'sitemap':
      case 'clean-param':
      case 'request-rate':
      case 'visit-time':
        return true;
      case 'user-agent':
        return this.#addAgent(value || '*');
      case 'allow':
      case 'disallow':
        return this.#addRule(field, value, lineNumber);
      case 'crawl-delay':
        return this.#addCrawlDelay(value);
      case 'host':
        // Yandex directive for preferred domain
        this.#result.host = value;
        return true;
      default:
        return (
          !field ||
          this.#addFinding({
            message: 'Unknown directive in robots.txt',
            detail: `Line ${lineNumber}: "${field}" is not a standard robots.txt directive`,
            severity: SEVERITY.LOW,
          })
        );
    }
  }

  #spend(cost: number): boolean {
    if (this.#used + cost > this.#limit) return false;
    this.#used += cost;
    return true;
  }

  /** Pays for a line's copy in every agent of the group (one entry and `copyCost` characters each) and its findings. */
  #spendGroupLine(findings: number, copyCost: number): boolean {
    const text = this.#group.size * copyCost;
    if (this.#ruleText + text > THRESHOLDS.MAX_ROBOTS_RULE_TEXT) return false;
    if (!this.#spend(this.#group.size + findings)) return false;
    this.#ruleText += text;
    return true;
  }

  #addFinding(finding: RobotsFinding): boolean {
    if (!this.#spend(1)) return false;
    this.#result.errors.push(finding);
    return true;
  }

  #addSitemap(url: string): boolean {
    if (!this.#spend(1)) return false;
    this.#result.sitemaps.push(url);
    return true;
  }

  #addAgent(agent: string): boolean {
    if (this.#groupHasRules) {
      this.#group = new Set();
      this.#groupHasRules = false;
    }
    if (this.#group.has(agent)) return true;

    const isNew = !this.#result.userAgents[agent];
    if (!this.#spend(isNew ? 1 : 0)) return false;
    this.#group.add(agent);
    if (isNew) this.#result.userAgents[agent] = { allow: [], disallow: [] };
    return true;
  }

  #addRule(kind: 'allow' | 'disallow', path: string, lineNumber: number): boolean {
    if (!this.#group.size) {
      const label = kind === 'allow' ? 'Allow' : 'Disallow';
      return this.#addFinding({
        message: `${label} rule without User-agent`,
        detail: `Line ${lineNumber}: ${label} rule "${path}" appears before any User-agent declaration`,
        severity: SEVERITY.MEDIUM,
      });
    }

    const newlyBlocked =
      kind === 'disallow' && path === '/'
        ? [...this.#group].filter(
            (agent) =>
              (agent === '*' || IMPORTANT_BOTS.includes(agent.toLowerCase())) && !this.#reportedBlocked.has(agent),
          )
        : [];
    if (!this.#spendGroupLine(newlyBlocked.length, path.length + 1)) return false;

    this.#groupHasRules = true;
    for (const agent of this.#group) this.#result.userAgents[agent][kind].push(path);
    for (const agent of newlyBlocked) {
      this.#reportedBlocked.add(agent);
      this.#result.errors.push({
        message: 'User-agent blocked from crawling entire site',
        detail: `User-agent "${agent}" is completely blocked by "Disallow: /". This prevents indexing.`,
        severity: SEVERITY.CRITICAL,
      });
    }
    return true;
  }

  #addCrawlDelay(value: string): boolean {
    if (!this.#group.size) return true;
    this.#groupHasRules = true;
    const delay = parseFloat(value);
    if (isNaN(delay)) return true;

    const isHigh = delay > 10;
    if (!this.#spendGroupLine(isHigh ? 1 : 0, 1)) return false;
    for (const agent of this.#group) this.#result.crawlDelay[agent] = delay;
    if (isHigh) {
      this.#result.errors.push({
        message: 'High crawl-delay may slow indexing',
        detail: `User-agent "${listFirst([...this.#group], ', ')}" has crawl-delay of ${delay}s. Note: Googlebot ignores this directive.`,
        severity: SEVERITY.MEDIUM,
      });
    }
    return true;
  }
}

class RobotsParser {
  /**
   * Fetch and parse robots.txt from a given origin
   * @param {string} origin - Website origin URL
   * @returns {Promise<object>} Parsed robots data and any errors found
   */
  static async parseRobotsTxt(origin: string) {
    const result: RobotsResult = {
      sitemaps: [] as string[],
      userAgents: {} as Record<string, { allow: string[]; disallow: string[] }>,
      crawlDelay: {} as Record<string, number>, // user-agent -> delay in seconds
      host: null, // Host directive (Yandex)
      errors: [] as Array<{ message: string; detail: string | null; severity: string }>,
      metadata: {
        size: 0,
        responseTime: 0,
        contentType: null,
        statusCode: null,
      },
    };
    let stop: ParseStop | null = null;

    try {
      console.log('Analyzing robots.txt...');

      const startTime = Date.now();
      const robotsResponse = await fetchWithRetryAfter(() => fetch(origin + '/robots.txt'), {
        onRetry: (attempt, waitMs) =>
          console.warn(`robots.txt returned HTTP 429 — retry ${attempt} in ${Math.round(waitMs / 1000)}s`),
      });
      result.metadata.responseTime = Date.now() - startTime;
      result.metadata.statusCode = robotsResponse.status;
      result.metadata.contentType = robotsResponse.headers.get('content-type');

      // Capped read: a gzip-bomb robots.txt would otherwise be fully buffered.
      let effectiveStatus = robotsResponse.status;
      let robotsContent =
        robotsResponse.status === 200 ? await readResponseTextCapped(robotsResponse, THRESHOLDS.MAX_ROBOTS_FETCH) : '';
      if (robotsResponse.status !== 200) {
        const bodyHead = await readResponseTextCapped(robotsResponse, 1024).catch(() => '');
        console.warn(
          `robots.txt fetch: ${describeBlockedResponse(robotsResponse.status, robotsResponse.headers, bodyHead, origin + '/robots.txt')}`,
        );
      }

      // A plain fetch can be blocked by bot protection (e.g. a 429 + JS challenge
      // page) — retry through a real browser, which can clear the challenge, before
      // treating a non-200 as an error.
      if (effectiveStatus !== 200) {
        const viaBrowser = await fetchTextViaBrowser(origin + '/robots.txt', THRESHOLDS.MAX_ROBOTS_FETCH).catch(
          () => null,
        );
        if (viaBrowser && viaBrowser.status === 200 && looksLikeRobots(viaBrowser.text)) {
          console.log('robots.txt recovered via browser fallback (plain fetch was blocked)');
          effectiveStatus = 200;
          robotsContent = viaBrowser.text;
          result.metadata.statusCode = 200;
          // The challenge page's Content-Type is meaningless for the recovered file.
          result.metadata.contentType = null;
        }
      }

      if (effectiveStatus === 200) {
        result.metadata.servedHost = new URL(robotsResponse.url).host;
        result.metadata.size = robotsContent.length;

        // Check content type
        this.#validateContentType(result);

        // Check file size
        this.#validateFileSize(result);

        if (robotsContent.length) {
          stop = this.#analyseContent(this.#removeBOM(robotsContent), result);
        } else {
          result.errors.push({
            message: 'robots.txt is empty',
            detail: 'An empty robots.txt provides no crawling guidance. Consider adding rules or sitemaps.',
            severity: SEVERITY.HIGH,
          });
        }
      } else if (robotsResponse.status === 404) {
        result.errors.push({
          message: 'robots.txt not found (404)',
          detail:
            'Without robots.txt, search engines will crawl all accessible pages. Consider creating one to control crawling.',
          severity: SEVERITY.MEDIUM,
        });
      } else {
        result.errors.push({
          message: `Error fetching robots.txt (HTTP ${robotsResponse.status})`,
          detail: `Server returned status ${robotsResponse.status}. This may cause crawlers to retry or skip your site.`,
          severity: SEVERITY.CRITICAL,
        });
      }

      // Check for sitemap and add fallback if needed
      this.#checkSitemaps(origin, result);
    } catch (error: unknown) {
      const message = `Error during processing robots.txt: ${(error as Error).message}`;
      result.errors.push({
        message,
        detail: (error as Error).cause ? String((error as Error).cause) : null,
        severity: SEVERITY.HIGH,
      });
      console.log(message);
    }

    this.#capFindings(result, stop);
    return result;
  }

  /**
   * Remove UTF-8 BOM if present
   * @param {string} content - File content
   * @returns {string} Content without BOM
   */
  static #removeBOM(content: string) {
    if (content.charCodeAt(0) === 0xfeff) {
      return content.slice(1);
    }
    return content;
  }

  /**
   * Validate content type header
   * @param {object} result - Result object
   */
  static #validateContentType(result: RobotsResult) {
    const contentType = result.metadata.contentType;
    if (contentType && !contentType.includes('text/plain')) {
      result.errors.push({
        message: 'robots.txt has incorrect Content-Type',
        detail: `Expected "text/plain" but got "${contentType}". Some crawlers may ignore the file.`,
        severity: SEVERITY.LOW,
      });
    }
  }

  /**
   * Validate file size
   * @param {object} result - Result object
   */
  static #validateFileSize(result: RobotsResult) {
    if (result.metadata.size > MAX_ROBOTS_SIZE) {
      result.errors.push({
        message: 'robots.txt exceeds size limit',
        detail: `File is ${formatBytes(result.metadata.size)} but Google's limit is 500KB. Rules beyond this limit may be ignored.`,
        severity: SEVERITY.HIGH,
      });
    } else if (result.metadata.size > MAX_ROBOTS_SIZE * 0.8) {
      result.errors.push({
        message: 'robots.txt is approaching size limit',
        detail: `File is ${formatBytes(result.metadata.size)} (${Math.round((result.metadata.size / MAX_ROBOTS_SIZE) * 100)}% of Google's 500KB limit).`,
        severity: SEVERITY.LOW,
      });
    }
  }

  /**
   * Parse the file and run the checks that read the parsed rules
   * @returns {ParseStop | null} Where the limits stopped the parse, or null
   */
  static #analyseContent(content: string, result: RobotsResult) {
    const { stop, unreadAgents } = new RobotsLineReader(result).read(content);

    this.#validateUserAgentRules(result, unreadAgents);
    this.#checkSensitivePathExposure(result);
    this.#checkProblematicPatterns(result);
    this.#checkWildcardUsage(result);
    this.#checkImportantBotBlocking(result);
    this.#checkConflictingRules(result);
    return stop;
  }

  /**
   * Keep a too-large file's findings within THRESHOLDS.MAX_ROBOTS_ENTRIES, most severe first,
   * and say once that the file was not fully analysed
   * @param {object} result - Result object
   * @param {ParseStop | null} stop - Where the parse stopped, or null
   */
  static #capFindings(result: RobotsResult, stop: ParseStop | null) {
    const limit = THRESHOLDS.MAX_ROBOTS_ENTRIES;
    if (stop === null && result.errors.length <= limit) return;

    const kept = [...result.errors]
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
      .slice(0, limit - 1);
    const dropped = result.errors.length - kept.length;
    const notes: string[] = [];
    if (stop !== null) {
      notes.push(
        `Stopped at line ${stop.line}: the file stores more than ${limit} entries (each rule counts once for every User-agent of its group), or its rules pass ${THRESHOLDS.MAX_ROBOTS_RULE_TEXT} characters.`,
        stop.sitemapsLeftOut ? `${stop.sitemapsLeftOut} Sitemap lines were left out.` : 'Every Sitemap line was kept.',
      );
    }
    if (dropped > 0) notes.push(`${dropped} less severe findings were left out.`);

    result.errors = [...kept, { message: 'robots.txt too large to analyse', detail: notes.join(' '), severity: SEVERITY.MEDIUM }];
  }

  /**
   * Check for sitemaps and add fallback if needed
   * @param {string} origin - Website origin
   * @param {object} result - Result object to update
   */
  static #checkSitemaps(origin: string, result: RobotsResult) {
    if (!result.sitemaps.length) {
      result.errors.push({
        message: 'No sitemap declared in robots.txt',
        detail: 'Adding a Sitemap directive helps search engines discover your content faster.',
        severity: SEVERITY.MEDIUM,
      });

      const sitemapUrl = origin + '/sitemap.xml';
      console.log('No sitemap in robots.txt, using fallback: ' + sitemapUrl);
      result.sitemaps.push(sitemapUrl);
    } else {
      // Validate sitemap URLs
      for (const sitemapUrl of result.sitemaps) {
        // Check protocol mismatch
        if (origin.startsWith('https://') && sitemapUrl.startsWith('http://')) {
          result.errors.push({
            message: 'Sitemap URL uses HTTP instead of HTTPS',
            detail: `Sitemap "${sitemapUrl}" should use HTTPS to match the site protocol.`,
            severity: SEVERITY.MEDIUM,
          });
        }

        // Check for malformed URLs
        try {
          new URL(sitemapUrl);
        } catch {
          result.errors.push({
            message: 'Invalid sitemap URL in robots.txt',
            detail: `"${sitemapUrl}" is not a valid URL`,
            severity: SEVERITY.HIGH,
          });
        }
      }
    }
  }

  /**
   * Validate user-agent rules
   * @param {object} result - Result object to check
   * @param {Set<string>} unreadAgents - Agents whose rules lie past the entry limit
   */
  static #validateUserAgentRules(result: RobotsResult, unreadAgents: Set<string>) {
    for (const [userAgent, rules] of Object.entries(result.userAgents)) {
      if (!rules.allow.length && !rules.disallow.length && !unreadAgents.has(userAgent)) {
        result.errors.push({
          message: 'User-agent has no rules',
          detail: `User-agent "${userAgent}" is declared but has no Allow or Disallow rules`,
          severity: SEVERITY.LOW,
        });
      }
    }

    // Check if wildcard user-agent exists
    if (!result.userAgents['*'] && !unreadAgents.has('*')) {
      result.errors.push({
        message: 'No wildcard user-agent defined',
        detail: 'Consider adding "User-agent: *" rules as a fallback for crawlers not explicitly listed',
        severity: SEVERITY.LOW,
      });
    }
  }

  /**
   * Check for sensitive paths exposed in disallow rules
   * @param {object} result - Result object
   */
  static #checkSensitivePathExposure(result: RobotsResult) {
    const exposedPaths = new Set<string>();

    for (const rules of Object.values(result.userAgents)) {
      for (const disallowPath of rules.disallow) {
        if (!disallowPath) continue;

        for (const sensitivePattern of SENSITIVE_PATHS) {
          if (sensitivePattern.test(disallowPath)) {
            exposedPaths.add(disallowPath);
          }
        }
      }
    }

    if (exposedPaths.size > 0) {
      result.errors.push({
        message: 'Sensitive paths exposed in robots.txt',
        detail: `The following paths reveal potentially sensitive directories: ${Array.from(exposedPaths).join(', ')}. Attackers can use robots.txt to discover hidden areas.`,
        severity: SEVERITY.MEDIUM,
      });
    }
  }

  /**
   * Check for problematic disallow patterns
   * @param {object} result - Result object
   */
  static #checkProblematicPatterns(result: RobotsResult) {
    for (const [userAgent, rules] of Object.entries(result.userAgents)) {
      if (userAgent !== '*' && !IMPORTANT_BOTS.includes(userAgent.toLowerCase())) {
        continue;
      }

      for (const disallowPath of rules.disallow) {
        if (!disallowPath) continue;

        for (const description of problematicDisallowPatterns(disallowPath)) {
          result.errors.push({
            message: 'Potentially problematic disallow pattern',
            detail: `User-agent "${userAgent}": "Disallow: ${disallowPath}" - ${description}`,
            severity: SEVERITY.LOW,
          });
        }
      }
    }
  }

  /**
   * Check for wildcard usage and warn about compatibility
   * @param {object} result - Result object
   */
  static #checkWildcardUsage(result: RobotsResult) {
    let hasWildcard = false;
    let hasDollarSign = false;

    for (const rules of Object.values(result.userAgents)) {
      for (const path of [...rules.allow, ...rules.disallow]) {
        if (path?.includes('*')) hasWildcard = true;
        if (path?.includes('$')) hasDollarSign = true;
      }
    }

    if (hasWildcard || hasDollarSign) {
      const patterns: string[] = [];
      if (hasWildcard) patterns.push('* (wildcard)');
      if (hasDollarSign) patterns.push('$ (end anchor)');

      result.errors.push({
        message: 'Pattern matching characters used in robots.txt',
        detail: `Using ${patterns.join(' and ')}. While Google and Bing support these, some crawlers may not.`,
        severity: SEVERITY.LOW,
      });
    }
  }

  /**
   * Check if important search engine bots are blocked
   * @param {object} result - Result object
   */
  static #checkImportantBotBlocking(result: RobotsResult) {
    const wildcardRules = result.userAgents['*'];
    const botsBlockedByWildcard: string[] = [];

    for (const bot of IMPORTANT_BOTS) {
      const botRules = result.userAgents[bot] || result.userAgents[bot.toLowerCase()];

      // Check specific bot rules
      if (botRules) {
        const hasFullBlock = botRules.disallow.includes('/');
        const hasAllowOverride = botRules.allow.includes('/');

        if (hasFullBlock && !hasAllowOverride) {
          // Already reported in parse phase
          continue;
        }
      }

      // Check if blocked by wildcard
      if (wildcardRules && !botRules) {
        const hasFullBlock = wildcardRules.disallow.includes('/');
        if (hasFullBlock) {
          botsBlockedByWildcard.push(bot);
        }
      }
    }

    // Report all bots blocked by wildcard as a single aggregated issue
    if (botsBlockedByWildcard.length > 0) {
      result.errors.push({
        message: `Important bots blocked by wildcard rules`,
        detail: `${botsBlockedByWildcard.join(', ')} are blocked by "User-agent: * / Disallow: /" and have no specific override rules`,
        severity: SEVERITY.CRITICAL,
      });
    }
  }

  /**
   * Check for conflicting Allow/Disallow rules
   * @param {object} result - Result object
   */
  static #checkConflictingRules(result: RobotsResult) {
    for (const [userAgent, rules] of Object.entries(result.userAgents)) {
      const disallowed = new Set(rules.disallow.filter(Boolean));
      const conflicts = [...new Set(rules.allow.filter((allowPath) => allowPath && disallowed.has(allowPath)))].map(
        (path) => `"${path}" appears in both Allow and Disallow`,
      );

      if (conflicts.length > 0) {
        result.errors.push({
          message: 'Conflicting rules in robots.txt',
          detail: `User-agent "${userAgent}": ${listFirst(conflicts, '; ')}. The longer/more specific path takes precedence.`,
          severity: SEVERITY.MEDIUM,
        });
      }
    }
  }

  /**
   * Check if a specific path is allowed for a user-agent
   * @param {string} path - URL path to check
   * @param {string} userAgent - User-agent to check for
   * @param {object} result - Parsed robots.txt result
   * @returns {boolean} Whether the path is allowed
   */
  static isPathAllowed(path: string, userAgent: string, result: RobotsResult) {
    // Get rules for this user-agent, falling back to wildcard
    const rules = result.userAgents[userAgent] || result.userAgents['*'];
    return blockingRule(path, rules) === null;
  }

  /** The rules of a robots.txt body, by user agent (no fetch, no findings). */
  static rulesFromText(content: string): Record<string, RobotsRules> {
    const result: RobotsResult = {
      sitemaps: [],
      userAgents: {},
      crawlDelay: {},
      host: null,
      errors: [],
      metadata: { size: content.length, responseTime: 0, contentType: null, statusCode: null },
    };
    new RobotsLineReader(result).read(content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
    return result.userAgents;
  }
}

/**
 * The Disallow rule that blocks `path` under `rules`, or null when the path may be crawled. The
 * longest matching rule wins and Allow wins a tie, as Google reads robots.txt.
 */
export function blockingRule(path: string, rules: RobotsRules | undefined): string | null {
  if (!rules) return null;
  const longest = (patterns: string[]) =>
    patterns.reduce<string | null>((best, p) => (pathMatches(path, p) && (!best || p.length > best.length) ? p : best), null);
  const disallow = longest(rules.disallow);
  if (!disallow) return null;
  const allow = longest(rules.allow);
  return allow && allow.length >= disallow.length ? null : disallow;
}

/** The rules Googlebot follows: its own group when robots.txt has one, else the `*` group. */
export function googlebotRules(userAgents: Record<string, RobotsRules> | undefined): RobotsRules | undefined {
  if (!userAgents) return undefined;
  const own = Object.keys(userAgents).find((agent) => agent.toLowerCase() === 'googlebot');
  return own ? userAgents[own] : userAgents['*'];
}

/**
 * Scripts and stylesheets on the origin's exact host that robots.txt stops Googlebot from fetching,
 * with the rule that blocks each. robots.txt applies only to its own host, so `www.` and the apex are
 * judged separately and files on other hosts (a CDN, a vendor) are not judged here. `servedFrom` is
 * the host the file was served from after redirects: when the origin's robots.txt redirects to its
 * `www.` or apex sibling, Google applies that file to both hosts, so the sibling's files are judged too.
 */
export function robotsBlockedAssets(
  userAgents: Record<string, RobotsRules> | undefined,
  origin: string,
  assetUrls: Iterable<string>,
  servedFrom?: string,
): Array<{ url: string; rule: string }> {
  const rules = googlebotRules(userAgents);
  if (!rules?.disallow.length) return [];
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return [];
  }
  const hosts = new Set([host]);
  const served = servedFrom?.toLowerCase();
  if (served && (served === `www.${host}` || `www.${served}` === host)) hosts.add(served);
  const out: Array<{ url: string; rule: string }> = [];
  for (const url of new Set(assetUrls)) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    if (!hosts.has(u.host.toLowerCase())) continue;
    const rule = blockingRule(u.pathname + u.search, rules);
    if (rule) out.push({ url, rule });
  }
  return out.sort((a, b) => a.url.localeCompare(b.url));
}

type CssJsPage = { siteHints?: { renderAssets?: string[]; ownScripts?: string[] }; jsRenderingData?: unknown };

/**
 * "CSS/JS files may be blocked" (HIGH): robots.txt stops Googlebot from fetching files it needs to
 * render the page. Those are the render-blocking scripts and stylesheets a page loads
 * (`siteHints.renderAssets`), and, on a page whose main content is built by JavaScript
 * (`contentNeedsJs`, from the JavaScript-rendering check), its other own scripts as well
 * (`siteHints.ownScripts`: an async or deferred app bundle). A blocked script that neither holds up
 * the first render nor builds the content (an async tracker, `/cdn/wpm/*.js`, a checkout preload on
 * a server-rendered shop) is not reported, nor a Disallow rule on a URL no page loads (`/cart.js`).
 * Pages crawled before these files were recorded carry no `renderAssets` and give no finding.
 */
export function cssJsBlockedIssue(
  userAgents: Record<string, RobotsRules> | undefined,
  origin: string,
  pages: Record<string, CssJsPage>,
  contentNeedsJs: (page: CssJsPage) => boolean = () => false,
  servedFrom?: string,
): { message: string; detail: string; severity: string; pages: number } | null {
  const needed = (page: CssJsPage) => [
    ...(page.siteHints?.renderAssets ?? []),
    ...(contentNeedsJs(page) ? (page.siteHints?.ownScripts ?? []) : []),
  ];
  const blocked = robotsBlockedAssets(userAgents, origin, new Set(Object.values(pages).flatMap(needed)), servedFrom);
  if (!blocked.length) return null;
  const blockedUrls = new Set(blocked.map((b) => b.url));
  const affectedPages = Object.values(pages).filter((p) => needed(p).some((u) => blockedUrls.has(u)));
  const jsBuilt = affectedPages.filter(
    (p) => contentNeedsJs(p) && (p.siteHints?.ownScripts ?? []).some((u) => blockedUrls.has(u)),
  ).length;
  const rules = [...new Set(blocked.map((b) => b.rule))];
  const list = blocked
    .slice(0, MAX_LISTED)
    .map((b) => `<li><a href="${escapeHtml(b.url)}">${escapeHtml(b.url)}</a> (Disallow: ${escapeHtml(b.rule)})</li>`)
    .join('');
  const more = blocked.length > MAX_LISTED ? `<li>and ${blocked.length - MAX_LISTED} more</li>` : '';
  const why = jsBuilt
    ? ` On ${jsBuilt} of these page(s) the main content is built by JavaScript, so Google cannot see it without the blocked scripts.`
    : '';
  return {
    message: 'CSS/JS files may be blocked',
    detail: `robots.txt stops Googlebot from fetching ${blocked.length} script or stylesheet file(s) that ${affectedPages.length} crawled page(s) need to render (${listFirst(rules.map((r) => `"Disallow: ${escapeHtml(r)}"`), ', ')}). Google needs these files to render the page as visitors see it.${why}<ul>${list}${more}</ul>`,
    severity: SEVERITY.HIGH,
    pages: affectedPages.length,
  };
}

/**
 * Check if a path matches a robots.txt pattern
 * @param {string} path - URL path
 * @param {string} pattern - Robots.txt pattern
 * @returns {boolean}
 */
function pathMatches(path: string, pattern: string) {
  if (!pattern) return false;
  const anchored = pattern.endsWith('$');
  const glob = anchored ? pattern.slice(0, -1) : pattern;

  // Glob match with backtracking only to the last `*`: O(path × pattern) at worst.
  let p = 0;
  let g = 0;
  let star = -1;
  let starP = 0;
  while (p < path.length) {
    // Past the end `glob[g]` is undefined, so neither branch matches there.
    if (glob[g] === '*') {
      star = g++;
      starP = p;
    } else if (glob[g] === path[p]) {
      g++;
      p++;
    } else if (g === glob.length && !anchored) {
      return true;
    } else if (star >= 0) {
      g = star + 1;
      p = ++starP;
    } else {
      return false;
    }
  }
  for (; g < glob.length; g++) if (glob[g] !== '*') return false;
  return true;
}

export { RobotsParser };
// CLI testing
if (require.main === module) {
  void (async () => {
    const testUrl = process.argv[2] || 'https://example.com';
    console.log(`Testing RobotsParser with ${testUrl}\n`);

    const result = await RobotsParser.parseRobotsTxt(testUrl);

    console.log('\n📊 Metadata:');
    console.log(`  Status: ${result.metadata.statusCode}`);
    console.log(`  Size: ${result.metadata.size} bytes`);
    console.log(`  Content-Type: ${result.metadata.contentType}`);
    console.log(`  Response Time: ${result.metadata.responseTime}ms`);

    console.log('\n🗺️  Sitemaps found:', result.sitemaps.length);
    result.sitemaps.forEach((s) => console.log('  -', s));

    console.log('\n🤖 User-Agents:', Object.keys(result.userAgents).length);
    Object.entries(result.userAgents).forEach(([ua, rules]) => {
      console.log(`  - ${ua}: ${rules.allow.length} allow, ${rules.disallow.length} disallow`);
    });

    if (Object.keys(result.crawlDelay).length > 0) {
      console.log('\n⏱️  Crawl Delays:');
      Object.entries(result.crawlDelay).forEach(([ua, delay]) => {
        console.log(`  - ${ua}: ${delay}s`);
      });
    }

    if (result.host) {
      console.log('\n🏠 Host directive:', result.host);
    }

    console.log('\n⚠️  Issues Found:', result.errors.length);
    const bySeverity: Record<string, Array<{ message: string; detail: string | null; severity: string }>> = {
      critical: [],
      high: [],
      medium: [],
      low: [],
    };
    result.errors.forEach((err) => bySeverity[err.severity].push(err));

    for (const [severity, errors] of Object.entries(bySeverity)) {
      if (errors.length > 0) {
        console.log(`\n  ${severity.toUpperCase()} (${errors.length}):`);
        errors.forEach((err) => {
          console.log(`    - ${err.message}`);
          if (err.detail) console.log(`      ${err.detail}`);
        });
      }
    }

    // Test path matching
    console.log('\n🔍 Path Check Examples:');
    const testPaths = ['/', '/admin', '/search', '/assets/style.css'];
    testPaths.forEach((path) => {
      const allowed = RobotsParser.isPathAllowed(path, 'Googlebot', result);
      console.log(`  ${path}: ${allowed ? '✅ Allowed' : '❌ Blocked'}`);
    });
  })();
}
