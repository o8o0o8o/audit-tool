/**
 * SEOData Class
 * Core audit orchestration class - extracted to avoid circular dependencies
 */

import * as fs from 'fs';
import * as path from 'path';

// Import modularized components
import type { NetworkCondition, CpuCondition, SEODataOptions, FindingKind } from './types';
import * as constants from './constants';
import { SEVERITY, THRESHOLDS, NETWORK_CONDITIONS, CPU_CONDITIONS, CRAWL_SETTINGS } from './constants';
import { validateUrl, formatElapsedTime, removeTrailingSlash } from './utils';
import { sanitizeDomainName } from '../validators';
import { FileManager } from './storage/file-manager';
import { ScoreCalculator } from './scoring/score-calculator';
import { ErrorAggregator, isDefectivePageOwnerFinding } from './utils/error-aggregator';
import { ProgressManager, resolveResumeSettings, resolveResumeVisual } from './orchestrators/progress-manager';
import { AuditOrchestrator } from './orchestrators/audit-orchestrator';
import { CrawlerEngine } from './crawler/crawler-engine';
import { followHomeDomainMove } from './crawler/home-redirect';
import { RobotsParser } from './parsers/robots-parser';
import { SitemapParser } from './parsers/sitemap-parser';
import { probeSitemapMedia } from './orchestrators/sitemap-media-probe';
import type { CrashRecord } from './orchestrators/progress-manager';
import { AEOAnalyzer } from './analyzers/seo/aeo-analyzer';
import { SiteTextFilesAnalyzer, siteTextFileChecks } from './analyzers/seo/site-text-files-analyzer';
import { runSiteProbes, type SiteProbeContext } from './analyzers/site-checks/site-probes';
import { RequestCounter } from './leads/request-counter';
import { tagProbePageLoads } from './analyzers/site-checks/tag-behavior-probe';
import { robotsBlockedPageFinding } from './orchestrators/single-page';
import { isSitemapIncomplete } from './utils/sitemap-facts';
import { applyConfigToConstants, loadConfig, urlSelectedByConfig, type AuditConfig } from './config-loader';

// Module defaults, restored before a self-loaded config is applied: the constants are shared by the whole process.
const DEFAULT_THRESHOLDS = { ...THRESHOLDS };
const DEFAULT_MAX_DISCOVERED_URLS = CRAWL_SETTINGS.MAX_DISCOVERED_URLS;

/** Loads the config file and applies it to the module defaults, so an earlier run's config does not linger. */
function loadAndApplyConfig(): AuditConfig {
  Object.assign(THRESHOLDS, DEFAULT_THRESHOLDS);
  Object.assign(CRAWL_SETTINGS, { MAX_DISCOVERED_URLS: DEFAULT_MAX_DISCOVERED_URLS });
  const config = loadConfig();
  applyConfigToConstants(config, constants);
  return config;
}

/** The site probes the audit runs after the crawl; an object so tests can replace `run`. */
export const siteProbeRunner = { run: runSiteProbes };

/** Where full audits are written. Lead scans use their own base folder (`LEAD_MODE.resultsBase`). */
export const DEFAULT_RESULTS_BASE = 'audit-results';
import { parse } from 'node-html-parser';
import {
  HELD_SITEMAP_FILE,
  fullAuditPageBudget,
  isPartialCrawl,
  orderForCoverage,
  resolvePageCap,
  resumeLosesFrontier,
  sitemapShare,
  type PageCapInfo,
} from './crawler/page-cap';

/**
 * On `--proceed` the checkpoint's pages decide whether agentic checks keep running,
 * so every page in one audit is checked the same way; an empty checkpoint keeps the requested value.
 */
/**
 * Total page loads the crawler may make. A lead scan's cap is the limit itself. In a full audit
 * `--limit=N` allows N sitemap pages plus N pages found through links, so the total is at most 2N;
 * without it, the links found on discovered pages kept growing the queue to thousands of pages.
 */
/** Page loads a single-page audit may make: the page and up to four same-site redirect hops. */
export const SINGLE_PAGE_LOADS = 5;

export function crawlPageBudget(
  limit: number | null | undefined,
  lead: boolean,
  cap: number | null = null,
): number | null {
  if (lead) return limit || null;
  return fullAuditPageBudget(limit, cap);
}

/**
 * The run settings the site probes get: the resolved `passive` and public profile (on `--proceed`
 * the checkpoint's, see `resolveResumeSettings`), so the probes never decide from the
 * environment or the command line alone.
 */
export function siteProbeRunSettings(settings: {
  passive: boolean;
  publicProfile: boolean;
}): Pick<SiteProbeContext, 'passive' | 'profile'> {
  return { passive: settings.passive, profile: settings.publicProfile ? 'public' : 'standard' };
}

export function resolveResumeAgentic(requested: boolean, pages: Record<string, unknown> | undefined): boolean {
  const restored = Object.values(pages ?? {});
  if (restored.length === 0) return requested;
  return restored.some((page) => typeof page === 'object' && page !== null && 'agentic' in page);
}

/** The robots.txt inputs of the post-crawl checks: rules by user agent and the host the file was served from. */
export function robotsSiteWideOptions(
  robots:
    | { 'user-agent'?: Record<string, { allow: string[]; disallow: string[] }>; metadata?: { servedHost?: string } }
    | undefined,
) {
  return { robotsUserAgents: robots?.['user-agent'], robotsServedHost: robots?.metadata?.servedHost };
}

/**
 * Every URL the sitemap lists: the list kept from an earlier pass (a resumed
 * run's `sitemaps.allUrls`) plus the entries known now, without repeats.
 */
export function fullSitemapUrlList(previous: unknown, current: string[]): string[] {
  const all = new Set<string>(
    Array.isArray(previous) ? previous.filter((u): u is string => typeof u === 'string') : [],
  );
  for (const url of current) all.add(url);
  return [...all];
}

/**
 * Pages a site-level finding can be about ("Site-wide: N of M pages"): the analysed HTML pages
 * (`totalWithoutError`) minus the defective ones (soft 404s, broken-pagination tails) whose
 * examples were taken out of every other finding.
 */
export function siteLevelPageCount(
  analysedPages: number,
  pages: Record<string, { status?: number; redirectOnly?: boolean; nonHtml?: boolean } | undefined>,
  defectivePageUrls: string[],
): number {
  const defectiveAnalysed = [...new Set(defectivePageUrls)].filter((url) => {
    const page = pages[url];
    return !!page && page.status === 200 && !page.redirectOnly && !page.nonHtml;
  }).length;
  return Math.max(0, analysedPages - defectiveAnalysed);
}

/** Longest stack trace kept in the checkpoint's crash record. */
const CRASH_STACK_MAX = 4000;

/** What the checkpoint's metadata keeps about a run that stopped with an error (`metadata.crash`). */
export function crashRecord(err: Error | undefined, message: string): CrashRecord {
  return {
    message,
    at: new Date().toISOString(),
    ...(err?.stack ? { stack: err.stack.slice(0, CRASH_STACK_MAX) } : {}),
  };
}

/**
 * The sitemap URLs a full audit left out with `--limit` or the page cap: the whole sitemap list,
 * less the `--exclude` matches and the URLs selected for the crawl. Read from the whole list so a
 * resumed run (whose `sitemaps.urls` is already the selection) gets the same answer.
 */
export function sitemapUrlsLeftOut(allUrls: string[], selected: string[], exclude: RegExp[] = []): string[] {
  const chosen = new Set(selected);
  return allUrls.filter((url) => !chosen.has(url) && !exclude.some((re) => re.test(url)));
}

class SEOData {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Results object is intentionally dynamic; analyzers attach arbitrary keys at runtime
  #results: Record<string, any>;
  #proceed: boolean;
  #perf: boolean;
  #saveHtml: boolean;
  #concurrency: number;
  #sitemapFile: string | null; // Path to local sitemap XML file
  #incomingLinksTracking: Map<string, Set<string>>; // Map to track unique source->target links during processing
  #errorAggregator: ErrorAggregator;
  #progressManager: ProgressManager | undefined;
  #crawlerEngine: CrawlerEngine | undefined;
  #verbose: boolean;
  #open: boolean;
  #exclude: string[];
  #limit: number | null;
  /** Sitemap URLs `--limit` cut before the crawl; a sample is checked for 404s after it. */
  #sitemapUrlsBeyondLimit: string[] = [];
  /** Total page loads of a full audit (`--max-pages`, default `DEFAULT_PAGE_CAP`); null: no cap. */
  #pageCap: number | null = null;
  #capSitemapUrls: number | null = null;
  #capSitemapHeld = 0;
  #dryRun: boolean;
  #cruxApiKey: string | null;
  #screenshots: boolean;
  #evidence: boolean;
  #evidenceCap: number;
  #visual: boolean;
  #agentic: boolean;
  /** Lead scan (`--lead`): homepage-first selection under one page cap, no media probe. */
  #lead: boolean;
  /** Single-page audit (`--page=<url>`): the one page to load, or null for a site audit. */
  #page: string | null;
  /** Passive site probes (`--passive`, implied by `--lead`). */
  #passive: boolean;
  /** `--profile=public`: the platform's public scans. */
  #publicProfile: boolean;
  /** Base folder of the run: `audit-results`, or `lead-results` for a lead scan. */
  #resultsBase: string;
  /** The CLI's loaded config (`--config` or `.seoauditrc`), passed on to the crawler and the site-wide checks. */
  #config: AuditConfig;
  #requestCounter: RequestCounter | null = null;
  /** Restored from a checkpoint that kept no separate copy of the crawl's findings (older runs). */
  #legacySiteWideRestore = false;

  origin: string | null;
  domainName: string | null;
  networkConditions: Record<string, NetworkCondition>;
  cpuConditions: Record<string, CpuCondition>;
  fileManager!: FileManager;
  resultsDir!: string;
  file!: string;
  _currentPhase: { label: string; startMs: number } | null = null;

  constructor(
    origin: string | null,
    proceed = false,
    perf = false,
    saveHtml = false,
    concurrency = 5,
    sitemapFile: string | null = null,
    options: SEODataOptions & { agentic?: boolean } = {},
  ) {
    this.#sitemapFile = sitemapFile;

    // When sitemap file is provided, origin may be null (derived later)
    let validatedUrl;
    if (origin) {
      validatedUrl = validateUrl(origin);
    }

    // Store flags as booleans
    this.#proceed = proceed;
    this.#perf = perf;
    this.#saveHtml = saveHtml;
    this.#concurrency = concurrency;
    this.#verbose = options.verbose ?? false;
    this.#open = options.open ?? false;
    this.#exclude = options.exclude ?? [];
    this.#limit = options.limit ?? null;
    this.#pageCap = resolvePageCap(options.maxPages, options.lead === true, !!options.page);
    this.#dryRun = options.dryRun ?? false;
    this.#cruxApiKey = options.cruxApiKey ?? null;
    this.#screenshots = options.screenshots ?? false;
    this.#evidence = options.evidence ?? true;
    this.#evidenceCap = options.evidenceCap ?? 10;
    this.#visual = options.visual ?? false;
    this.#agentic = options.agentic ?? true;
    this.#lead = options.lead ?? false;
    this.#page = options.page ?? null;
    this.#passive = options.passive ?? this.#lead;
    // The SEO_AUDIT_PROFILE environment variable is only an input (callers that pass no option);
    // the resolved value, checkpoint included on --proceed, is the one the site probes get.
    this.#publicProfile = options.publicProfile ?? process.env.SEO_AUDIT_PROFILE === 'public';
    this.#resultsBase = options.resultsBase ?? DEFAULT_RESULTS_BASE;
    // Loaded once here when the caller did not (programmatic use): the crawler and the site-wide checks share it.
    // A caller that passes a config applies it to the constants itself, as robots.ts does.
    this.#config = options.config ?? loadAndApplyConfig();

    // Initialize incoming links tracking (Map<target, Set<source>>)
    this.#incomingLinksTracking = new Map();

    if (validatedUrl) {
      this.origin = removeTrailingSlash(validatedUrl.replace(/\s/g, ''));
    } else {
      // Origin will be derived from sitemap URLs in #parseSitemapFile()
      this.origin = null;
    }
    // Use centralized domain sanitization for consistent naming
    this.domainName = this.origin ? sanitizeDomainName(this.origin) : null;

    this.#errorAggregator = new ErrorAggregator();

    this.#results = {
      robots: { sitemaps: [], 'user-agent': {} },
      sitemaps: { urls: {}, total: 0 },
      isMultiLang: false,
      visual: this.#visual,
      agentic: this.#agentic,
      ...(this.#passive ? { passive: true } : {}),
      ...(this.#publicProfile ? { publicProfile: true } : {}),
      ...(this.#page ? { singlePage: { url: this.#page } } : {}),
      // Recorded for the history's settings check (`lib/scoring/run-settings.ts`).
      ...(this.#limit ? { limit: this.#limit } : {}),
      pageData: {
        pages: {},
        processedPages: new Set(),
        totalWithoutError: 0,
        totalWithError: 0,
        byError: {},
        attempts: {},
        incomingLinks: {}, // Track incoming links count: { targetUrl: count }
      },
      analysis: this.#errorAggregator.getRawData(),
      timing: {
        startTime: null,
        endTime: null,
        elapsedTime: null, // in milliseconds
        elapsedTimeFormatted: null, // human readable format
        phases: [], // Array of { name, duration, durationMs }
      },
    };

    // Use imported network and CPU conditions from constants
    this.networkConditions = NETWORK_CONDITIONS;
    this.cpuConditions = CPU_CONDITIONS;

    // Defer full initialization when origin is not yet known (sitemap file mode)
    if (this.origin) {
      this.#initializeManagers();
    }
  }

  /**
   * Initialize FileManager, ProgressManager, and CrawlerEngine.
   * Called from constructor when origin is known, or after deriving origin from sitemap file.
   */
  #initializeManagers() {
    if (!this.origin || !this.domainName) {
      throw new Error('Cannot initialize managers: origin and domainName must be set');
    }

    // Initialize FileManager
    // If proceeding, find and use the latest run's timestamp
    let timestamp = null;
    if (this.#proceed) {
      const latestRun = FileManager.findLatestRun(this.domainName, this.#resultsBase);
      if (latestRun) {
        // Extract timestamp from path
        timestamp = path.basename(latestRun);

        // Check if manifest exists (multi-file format)
        const manifestPath = path.join(latestRun, 'manifest.json.gz');
        if (fs.existsSync(manifestPath)) {
          console.log(`📂 Resuming from previous run: ${timestamp}`);
        } else {
          console.log(`⚠️  No manifest found in ${timestamp}, starting fresh`);
          timestamp = null;
          this.#proceed = false;
        }
      } else {
        console.log(`⚠️  No previous run found for ${this.domainName}, starting fresh`);
        this.#proceed = false;
      }
    }

    this.fileManager = new FileManager(this.domainName, this.#resultsBase, timestamp);
    this.resultsDir = this.fileManager.resultsDir;
    this.file = this.fileManager.manifestFile; // Use manifest for multi-file format

    // Initialize progress manager
    this.#progressManager = new ProgressManager(this.fileManager, { verbose: this.#verbose });

    // Initialize crawler engine with callbacks for state management
    this.#crawlerEngine = new CrawlerEngine(
      {
        concurrency: this.#concurrency,
        saveHtml: this.#saveHtml,
        screenshots: this.#screenshots,
        perf: this.#perf,
        origin: this.origin,
        networkConditions: this.networkConditions,
        cpuConditions: this.cpuConditions,
        verbose: this.#verbose,
        cruxApiKey: this.#cruxApiKey,
        evidenceDir: this.#evidence ? path.join(this.resultsDir, 'evidence') : undefined,
        evidenceCap: this.#evidenceCap,
        visual: this.#visual,
        agentic: this.#agentic,
        lead: this.#lead,
        maxPages: this.#page ? SINGLE_PAGE_LOADS : crawlPageBudget(this.#limit, this.#lead, this.#pageCap),
        requestObserver: this.#lead
          ? (this.#requestCounter ??= new RequestCounter(this.domainName)).observeBrowser
          : undefined,
        fullSitemapUrls: () => this.#results.sitemaps?.allUrls,
        config: this.#config,
      },
      {
        saveError: this.saveError.bind(this),
        saveData: this.saveData.bind(this),
        checkAttempts: this.#checkAttempts.bind(this),
        saveAttempt: this.#saveAttempt.bind(this),
      },
    );
  }

  // Getter for results data (used by history manager and other external consumers)
  get data() {
    return this.#results;
  }

  // Getter for --open flag
  get shouldOpenReport() {
    return this.#open;
  }

  /** Require initialized ProgressManager or throw */
  get #pm(): ProgressManager {
    if (!this.#progressManager) throw new Error('ProgressManager not initialized — call #initializeManagers() first');
    return this.#progressManager;
  }

  /** Require initialized CrawlerEngine or throw */
  get #crawler(): CrawlerEngine {
    if (!this.#crawlerEngine) throw new Error('CrawlerEngine not initialized — call #initializeManagers() first');
    return this.#crawlerEngine;
  }

  saveError(
    generalError: string,
    detailedError: string,
    severity: string = SEVERITY.MEDIUM,
    kind?: FindingKind,
    pages?: number,
    pagesOverlap?: boolean,
  ) {
    this.#errorAggregator.addError(generalError, detailedError, severity, kind, pages, pagesOverlap);
  }

  #checkAttempts(url: string) {
    if (this.#results.pageData.attempts[url] >= THRESHOLDS.RETRY_ATTEMPTS) {
      this.#results.pageData.processedPages.add(url);
    }
  }

  #saveAttempt(url: string) {
    if (!this.#results.pageData.attempts[url]) {
      this.#results.pageData.attempts[url] = 0;
    }

    this.#results.pageData.attempts[url] += 1;
  }

  /**
   * Calculate and finalize summary statistics using ScoreCalculator
   */
  #calculateSummary() {
    // Use ScoreCalculator module to calculate summary
    const summary = ScoreCalculator.calculateSummary(
      this.#results.analysis,
      this.#results.pageData,
      this.#results.pageData.pages,
      this.#results.cruxData,
    );

    this.#results.analysis.summary = summary;

    // Log summary for debugging
    console.log('\n=== Audit Summary ===');
    console.log(`Total Issues: ${summary.totalIssues}`);
    console.log(`  Critical: ${summary.criticalCount}`);
    console.log(`  High: ${summary.highCount}`);
    console.log(`  Medium: ${summary.mediumCount}`);
    console.log(`  Low: ${summary.lowCount}`);
    console.log(
      `Overall SEO Score: ${typeof summary.overallScore === 'number' ? `${summary.overallScore}/100` : 'not measured (no page loaded)'}`,
    );
    console.log('====================\n');
  }

  /**
   * Start timing the audit
   */
  #startTiming() {
    this.#results.timing.startTime = new Date().toISOString();
    console.log(`Audit started at: ${this.#results.timing.startTime}`);
  }

  /**
   * Stop timing the audit and calculate elapsed time
   */
  #stopTiming() {
    // Finalize the last phase timing
    if (this._currentPhase) {
      const elapsed = Date.now() - this._currentPhase.startMs;
      this.#results.timing.phases.push({
        name: this._currentPhase.label,
        duration: formatElapsedTime(elapsed),
        durationMs: elapsed,
      });
      this._currentPhase = null;
    }

    this.#results.timing.endTime = new Date().toISOString();
    const startMs = new Date(this.#results.timing.startTime).getTime();
    const endMs = new Date(this.#results.timing.endTime).getTime();
    this.#results.timing.elapsedTime = endMs - startMs;
    this.#results.timing.elapsedTimeFormatted = formatElapsedTime(this.#results.timing.elapsedTime);

    console.log(`\nAudit completed at: ${this.#results.timing.endTime}`);
    console.log(`Total elapsed time: ${this.#results.timing.elapsedTimeFormatted}`);
  }

  async #restoreProgress() {
    try {
      const restored = await this.#pm.loadProgress(this.domainName ?? '', this.resultsDir);

      // Update instance state from restored data
      this.#results = restored.results;

      // Ensure processedPages is always a Set (defensive check)
      if (!(this.#results.pageData.processedPages instanceof Set)) {
        console.log(`  ⚠️  Converting processedPages to Set (was ${typeof this.#results.pageData.processedPages})`);
        this.#results.pageData.processedPages = new Set(
          Array.isArray(this.#results.pageData.processedPages) ? this.#results.pageData.processedPages : [],
        );
      }

      this.#errorAggregator = restored.errorAggregator;
      this.#legacySiteWideRestore = !restored.fromCrawlAnalysis;
      this.#incomingLinksTracking = restored.incomingLinksTracking;

      const { visual, warning } = resolveResumeVisual(this.#visual, restored.results.visual);
      if (warning) console.warn(`  ⚠️  ${warning}`);
      this.#visual = visual;
      this.#results.visual = visual;
      if (this.#crawlerEngine) this.#crawlerEngine.visual = visual;
      const agentic = resolveResumeAgentic(this.#agentic, restored.results.pageData?.pages);
      this.#agentic = agentic;
      this.#results.agentic = agentic;
      if (this.#crawlerEngine) this.#crawlerEngine.agentic = agentic;
      const settings = resolveResumeSettings(
        { passive: this.#passive, publicProfile: this.#publicProfile, limit: this.#limit },
        restored.results,
      );
      for (const w of settings.warnings) console.warn(`  ⚠️  ${w}`);
      this.#passive = settings.passive;
      this.#publicProfile = settings.publicProfile;
      if (settings.limit !== this.#limit) {
        this.#limit = settings.limit;
        if (this.#crawlerEngine && !this.#page) {
          this.#crawlerEngine.maxPages = crawlPageBudget(this.#limit, this.#lead, this.#pageCap);
        }
      }
      if (this.#passive) this.#results.passive = true;
      if (this.#publicProfile) this.#results.publicProfile = true;
      if (this.#limit) this.#results.limit = this.#limit;
      if (this.#page) this.#results.singlePage ??= { url: this.#page };
      const pageData = this.#results.pageData;
      if (
        resumeLosesFrontier({
          restoredPages: pageData.processedPages.size,
          crawlFinished: pageData.crawlFinished === true,
        })
      ) {
        pageData.frontierLost = true;
      }
    } catch (error: unknown) {
      const err = error as Error;
      console.error(`\n❌ ERROR restoring progress:`, err.message);
      console.error(`File: ${this.file}`);

      if (err.message.includes('JSON') || err.message.includes('parse')) {
        console.error(`\nThe progress file appears to be corrupted.`);
        console.error(`Consider removing it and starting fresh:\n`);
        console.error(`  mv "${this.file}" "${this.file}.backup"`);
        console.error(`  npx tsx start.ts --origin=... --perf\n`);
      }

      throw error;
    }
  }

  async saveData() {
    await this.#pm.waitForPendingFlush();
    this.#pm.saveProgress(this.#results as Parameters<ProgressManager['saveProgress']>[0]);
  }

  async #analyzeRobotsTxt() {
    // Use RobotsParser module to parse robots.txt
    const result = await RobotsParser.parseRobotsTxt(this.origin ?? '');

    // Update results with parsed data
    this.#results.robots.sitemaps = result.sitemaps;
    this.#results.robots['user-agent'] = result.userAgents;
    this.#results.robots.metadata = { servedHost: result.metadata.servedHost };

    // Single page: robots.txt is read only to tell whether this page may be crawled. Its own
    // problems, the AI-crawler rules and the other site files (llms.txt, security.txt, ads.txt)
    // are about the site, not the page.
    if (this.#page) {
      const finding = robotsBlockedPageFinding(this.#page, result);
      if (finding) this.saveError(finding.message, finding.detail, finding.severity);
      return;
    }

    // Register any errors found during parsing
    result.errors.forEach((error: { message: string; detail: string | null; severity: string }) => {
      this.saveError(error.message, error.detail ?? '', error.severity);
    });

    // Analyze AI crawler rules in robots.txt
    const aeoRobotsResult = AEOAnalyzer.analyzeRobotsTxt(result, this.origin ?? '');
    aeoRobotsResult.issues.forEach((i) => this.saveError(i.message!, i.detail!, i.severity));
    aeoRobotsResult.warnings.forEach((w) => this.saveError(w.message!, w.detail!, w.severity));
    this.#results.aeo = { robotsTxt: aeoRobotsResult.info };

    // Check for llms.txt
    try {
      const llmsResult = await AEOAnalyzer.analyzeLlmsTxt(this.origin ?? '');
      this.#results.aeo.llmsTxt = llmsResult.info;
      if (this.#agentic)
        AuditOrchestrator.reportLlmsTxtFinding(llmsResult.info, this.origin ?? '', (m, d, sev, kind) =>
          this.saveError(m, d ?? '', sev, kind),
        );
    } catch (e: unknown) {
      console.log('llms.txt check skipped:', (e as Error).message);
    }

    const securityResult = await SiteTextFilesAnalyzer.analyzeSecurityTxt(this.origin ?? '');
    securityResult.issues.forEach((i) => this.saveError(i.message!, i.detail!, i.severity));
    const adsResult = await SiteTextFilesAnalyzer.analyzeAdsTxt(this.origin ?? '');
    adsResult.issues.forEach((i) => this.saveError(i.message!, i.detail!, i.severity));
    this.#results.siteTextFiles = { securityTxt: securityResult.info, ...adsResult.info };
  }

  /**
   * Parse a local sitemap XML file and derive origin from its URLs
   */
  async #parseSitemapFile() {
    console.log(`📄 Parsing local sitemap file: ${this.#sitemapFile}`);

    const xml = fs.readFileSync(this.#sitemapFile ?? '', 'utf-8');
    const parsed = parse(xml);
    const urls = parsed.querySelectorAll('url');

    if (!urls.length) {
      throw new Error(`No <url> entries found in sitemap file: ${this.#sitemapFile}`);
    }

    // Derive origin from the first URL in the sitemap
    const firstLoc = urls[0].querySelector('loc')?.innerText?.trim();
    if (!firstLoc) {
      throw new Error('First <url> entry in sitemap has no <loc> element');
    }

    const parsedUrl = new URL(firstLoc);
    this.origin = `${parsedUrl.protocol}//${parsedUrl.host}`;
    this.domainName = sanitizeDomainName(this.origin);

    console.log(`🌐 Derived origin: ${this.origin}`);

    // Now that we have origin, initialize managers
    this.#initializeManagers();

    // Use SitemapParser.processSitemap to parse URLs with full validation
    const result: {
      sitemaps: Record<string, unknown>;
      urls: Record<string, unknown>;
      total: number;
      errors: { message: string; detail: string; severity: string }[];
      media?: Parameters<typeof probeSitemapMedia>[0];
    } = {
      sitemaps: {},
      urls: {},
      total: 0,
      errors: [],
    };

    SitemapParser.processSitemap(urls as any, this.origin ?? '', this.#sitemapFile ?? '', result as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    // Store sitemap data
    Object.assign(this.#results.sitemaps, result.sitemaps);
    this.#results.sitemaps.urls = result.urls;
    this.#results.sitemaps.total = result.total;

    // Register any errors
    result.errors.forEach((error: { message: string; detail: string; severity: string }) => {
      this.saveError(error.message, error.detail, error.severity);
    });
    // On --proceed the probe's findings are already in the restored checkpoint.
    if (!this.#proceed) await probeSitemapMedia(result.media, this.origin ?? '', this.saveError.bind(this));

    console.log(`✅ Parsed ${result.total} URLs from sitemap file`);
  }

  async #analyzeSitemaps() {
    // Use SitemapParser module
    const result = await SitemapParser.parseSitemaps(this.origin ?? '', this.#results.robots.sitemaps);

    // Store sitemap data
    Object.assign(this.#results.sitemaps, result.sitemaps);
    this.#results.sitemaps.urls = result.urls;
    this.#results.sitemaps.total = result.total;
    // Sitemaps we could not read (`isSitemapIncomplete`): no "not in sitemap" / orphan claims, and
    // both reports say so at the top.
    if (result.unread.length) this.#results.sitemaps.unread = result.unread;

    // Single page: the sitemap only tells whether this page is listed (decided after the crawl,
    // once the final URL is known). Sitemap structure findings and the media probe are site-level.
    if (this.#page) return;

    // Register all errors
    result.errors.forEach((error: { message: string; detail: string; severity: string }) => {
      this.saveError(error.message, error.detail, error.severity);
    });
    // A lead scan does not request the sitemap's image and video URLs (up to 50 extra requests).
    if (!this.#lead) await probeSitemapMedia(result.media, this.origin ?? '', this.saveError.bind(this));
  }

  async #analyzePages() {
    // A homepage redirecting to another domain moved the site there: its pages are crawled as the site's own.
    const { move } = await followHomeDomainMove(this.#results, {
      origin: this.origin,
      proceed: this.#proceed,
      guardedHost: process.env.AUDIT_GUARDED_HOST,
      saveError: this.saveError.bind(this),
    });
    if (move) this.#crawler.siteAliases = [move.to];
    // Apply --exclude patterns and --limit before crawling.
    // A lead scan keeps the whole sitemap as candidates and chooses its pages after the homepage
    // has been loaded; its limit is one total cap, enforced by the orchestrator and the crawler.
    // A continued run (`--proceed`) gets back the sitemap entries the cap left out last time.
    const heldBefore = this.#lead || this.#page ? {} : this.#readHeldSitemapEntries();
    const hadHeld = Object.keys(heldBefore).length > 0;
    const configFilters = (this.#config.excludeUrls?.length ?? 0) + (this.#config.includeUrls?.length ?? 0) > 0;
    if (
      !this.#lead &&
      !this.#page &&
      (this.#exclude.length > 0 || configFilters || this.#limit || this.#pageCap || hadHeld)
    ) {
      for (const [url, entry] of Object.entries(heldBefore)) this.#results.sitemaps.urls[url] ??= entry;
      const urls = Object.keys(this.#results.sitemaps.urls);
      let filtered = urls;

      const patterns = this.#exclude.map((p) => new RegExp(p, 'i'));
      if (patterns.length > 0) {
        filtered = filtered.filter((url) => !patterns.some((re) => re.test(url)));
        const excluded = urls.length - filtered.length;
        if (excluded > 0) console.log(`  Excluded ${excluded} URLs matching --exclude patterns`);
        // Lets the reports say why fewer sitemap URLs were loaded (`sitemapSize`).
        if (excluded > 0) this.#results.sitemaps.excluded = excluded;
      }

      if (configFilters) {
        const before = filtered.length;
        filtered = filtered.filter((url) => urlSelectedByConfig(url, this.#config));
        if (filtered.length < before) {
          console.log(`  Left out ${before - filtered.length} URLs by the config's excludeUrls / includeUrls`);
        }
      }

      if (this.#limit && filtered.length > this.#limit) {
        console.log(`  Limiting to first ${this.#limit} of ${filtered.length} URLs`);
        filtered = filtered.slice(0, this.#limit);
      }

      // Page cap: more sitemap pages than the run may load, so take them spread over the site's
      // templates instead of in sitemap order, and keep the rest for a continued run.
      const share = this.#pageCap ? sitemapShare(this.#pageCap) : null;
      let held: string[] = [];
      this.#capSitemapUrls = filtered.length;
      if (share && filtered.length > share) {
        const ordered = orderForCoverage(filtered, { home: this.origin });
        held = ordered.slice(share);
        filtered = ordered.slice(0, share);
        console.log(
          `  Page cap ${this.#pageCap}: ${filtered.length} of ${ordered.length} sitemap URLs chosen across page templates`,
        );
      }
      this.#capSitemapHeld = held.length;
      this.#writeHeldSitemapEntries(held);

      // Rebuild sitemaps.urls with only filtered URLs. The whole sitemap (the
      // URLs left out by --exclude, --limit or the page cap included) stays in
      // `sitemaps.allUrls` and is persisted with the run, so "not listed in
      // sitemap" checks a page against the sitemap, not against the selection.
      this.#results.sitemaps.allUrls = fullSitemapUrlList(this.#results.sitemaps.allUrls, urls);
      // Read from the whole list, not from `sitemaps.urls`: a resumed run's is already the selection.
      this.#sitemapUrlsBeyondLimit = sitemapUrlsLeftOut(this.#results.sitemaps.allUrls, filtered, patterns);
      const newUrls: Record<string, Record<string, unknown>> = {};
      for (const url of filtered) {
        newUrls[url] = this.#results.sitemaps.urls[url];
      }
      this.#results.sitemaps.urls = newUrls;
      this.#results.sitemaps.total = filtered.length;
    }

    // Bridge internal results to the orchestrator's expected shape
    await AuditOrchestrator.analyzePages({
      results: this.#results as Parameters<typeof AuditOrchestrator.analyzePages>[0]['results'],
      crawlerEngine: this.#crawler as unknown as Parameters<typeof AuditOrchestrator.analyzePages>[0]['crawlerEngine'],
      incomingLinksTracking: this.#incomingLinksTracking,
      saveError: this.saveError.bind(this) as Parameters<typeof AuditOrchestrator.analyzePages>[0]['saveError'],
      saveData: this.saveData.bind(this),
      reloadPages: () => this.#pm.reloadEvictedPages(this.#results.pageData.pages),
      resultsDir: this.resultsDir,
      origin: this.origin,
      limit: this.#limit,
      coverageOrder: this.#pageCap !== null,
      lead: this.#lead ? this.#leadContext() : undefined,
      singlePage: this.#page ?? undefined,
    });
    this.#recordPageCap();
  }

  #heldSitemapFile() {
    return path.join(this.resultsDir, HELD_SITEMAP_FILE);
  }

  #readHeldSitemapEntries(): Record<string, Record<string, unknown>> {
    if (!this.#proceed || !fs.existsSync(this.#heldSitemapFile())) return {};
    try {
      return (FileManager.readJsonFile(this.#heldSitemapFile()) ?? {}) as Record<string, Record<string, unknown>>;
    } catch {
      return {};
    }
  }

  #writeHeldSitemapEntries(held: string[]) {
    const file = this.#heldSitemapFile();
    if (held.length === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    const entries: Record<string, unknown> = {};
    for (const url of held) entries[url] = this.#results.sitemaps.urls[url] ?? {};
    this.fileManager.writeJsonFile(file, entries);
  }

  /** Records the cap in the run's metadata when it stopped the crawl, and says how to continue. */
  #recordPageCap() {
    delete this.#results.pageCap;
    const cap = this.#pageCap;
    if (!cap || this.#lead || this.#page) return;
    const pagesLoaded = this.#results.pageData.processedPages.size as number;
    if (this.#capSitemapHeld === 0 && pagesLoaded < cap) return;
    const info: PageCapInfo = {
      cap,
      pagesLoaded,
      sitemapUrls: this.#capSitemapUrls,
      sitemapHeld: this.#capSitemapHeld,
    };
    this.#results.pageCap = info;
    console.log(
      `\n  Page cap of ${cap} reached after ${pagesLoaded} page loads` +
        (info.sitemapHeld
          ? `; ${info.sitemapHeld} sitemap URLs were not loaded.`
          : '; more pages were found through links.') +
        `\n  Continue this run with: --proceed --max-pages=${cap * 2} (0 = no cap)`,
    );
  }

  /** Lead scan: the page cap, the robots.txt rule for all crawlers, and `--exclude` as extra disallows. */
  #leadContext() {
    const robots = { userAgents: this.#results.robots?.['user-agent'] ?? {} } as unknown as Parameters<
      typeof RobotsParser.isPathAllowed
    >[2];
    const excluded = this.#exclude.map((p) => new RegExp(p, 'i'));
    return {
      cap: this.#limit ?? 25,
      isAllowed: (path: string) =>
        RobotsParser.isPathAllowed(path, '*', robots) && !excluded.some((re) => re.test(path)),
    };
  }

  /**
   * Print estimated crawl time based on URL count and concurrency
   */
  #printEstimatedTime() {
    if (this.#page) return; // one page: the sitemap size says nothing about this run
    const totalUrls = this.#results.sitemaps?.total ?? 0;
    if (totalUrls === 0) return;

    const AVG_TIME_PER_PAGE_SEC = 3; // Conservative estimate
    const estimatedSec = Math.ceil((totalUrls / this.#concurrency) * AVG_TIME_PER_PAGE_SEC);
    const minutes = Math.floor(estimatedSec / 60);
    const seconds = estimatedSec % 60;
    const timeStr = minutes > 0 ? `~${minutes}m ${seconds}s` : `~${seconds}s`;

    console.log(`  ${totalUrls} URLs to crawl (concurrency: ${this.#concurrency}). Estimated time: ${timeStr}`);

    // Warn about large sites
    if (totalUrls > 1000 && this.#concurrency < 10) {
      console.log(`  \x1b[33mTip: Large site detected. Use --concurrency=10 to speed up.\x1b[0m`);
    }
  }

  /**
   * Print a phase indicator and track phase timing
   * @param {number} phase - Phase number
   * @param {number} total - Total phases
   * @param {string} label - Phase description
   */
  #printPhase(phase: number, total: number, label: string) {
    // Record end time for previous phase
    if (this._currentPhase) {
      const elapsed = Date.now() - this._currentPhase.startMs;
      this.#results.timing.phases.push({
        name: this._currentPhase.label,
        duration: formatElapsedTime(elapsed),
        durationMs: elapsed,
      });
    }
    this._currentPhase = { label, startMs: Date.now() };

    const CYAN = '\x1b[36m';
    const BOLD = '\x1b[1m';
    const RESET = '\x1b[0m';
    console.log(`\n${CYAN}${BOLD}[${phase}/${total}]${RESET} ${label}`);
  }

  async audit() {
    // Lead scan: count every request sent to the prospect's hosts, from the browser and from Node.
    this.#requestCounter?.installFetch();
    try {
      await this.#audit();
    } finally {
      this.#requestCounter?.uninstallFetch();
    }
  }

  async #audit() {
    try {
      if (this.#sitemapFile && !this.origin) {
        // Sitemap file mode: parse local file to derive origin and init managers
        await this.#parseSitemapFile();
      }

      if (this.#proceed) {
        this.#printPhase(1, 3, 'Restoring progress...');

        await this.#restoreProgress();

        // Keep the original start time from previous run
        if (!this.#results.timing.startTime) {
          this.#startTiming();
        } else {
          console.log(`  Resuming audit started at: ${this.#results.timing.startTime}`);
        }

        this.#printPhase(2, 3, 'Crawling pages...');
        this.#printEstimatedTime();
        await this.#analyzePages();

        this.#printPhase(3, 3, 'Running site-wide validation...');
      } else if (this.#sitemapFile) {
        // Sitemap file mode: already parsed above, just crawl pages
        this.#startTiming();

        this.#printPhase(1, 2, 'Crawling pages...');
        this.#printEstimatedTime();
        await this.#analyzePages();

        this.#printPhase(2, 2, 'Running site-wide validation...');
      } else {
        // Standard mode: robots.txt → sitemaps → pages
        this.#startTiming();

        this.#printPhase(1, 4, 'Analyzing robots.txt...');
        await this.#analyzeRobotsTxt();

        this.#printPhase(2, 4, 'Parsing sitemaps...');
        await this.#analyzeSitemaps();

        // Dry run: stop after sitemap parsing
        if (this.#dryRun) return;

        this.#printPhase(3, 4, 'Crawling pages...');
        this.#printEstimatedTime();
        await this.#analyzePages();

        this.#printPhase(4, 4, 'Running site-wide validation...');
      }
    } catch (error: unknown) {
      const err = error as Error;
      // The crash goes into the checkpoint's metadata, not the findings: it is about this run,
      // not the site, and a resumed run that finishes clears it (`loadProgress` does not restore it).
      const errorMessage = err.message || String(error);
      this.#results.crash = crashRecord(err, errorMessage);

      // Stop timing before exit
      this.#stopTiming();

      // Calculate summary even on error
      this.#calculateSummary();

      // Save data before exiting
      await this.saveData();

      console.error('Audit failed with error:', err.message);
      // Re-throw to let the error propagate and trigger restart via start.ts
      throw error;
    }

    // Reload evicted pages before site-wide validation
    // (saveProgress() evicts pages from memory to prevent OOM during crawling,
    // but site-wide validators need the complete dataset)
    console.log('\nReloading pages for site-wide analysis...');
    this.#pm.reloadEvictedPages(this.#results.pageData.pages);

    // A checkpoint from before the crawl's findings were kept on their own holds the earlier
    // pass's site-wide findings; take out at least the reach their page-count entries added.
    if (this.#legacySiteWideRestore) this.#errorAggregator.clearSiteWideReach();
    // Keep the findings as the crawl left them with the checkpoint (`CRAWL_ANALYSIS_FILE`): a run
    // resumed from here on (a restart, a continued capped audit) starts from this copy, so the
    // site-wide checks below are computed once over all pages instead of added a second time.
    this.#results.crawlAnalysis = this.#errorAggregator.snapshot();

    // Run all site-wide validations
    // Bridge internal pageData to the orchestrator's expected shape
    const sitemapIncomplete = isSitemapIncomplete(this.#results.sitemaps);
    // Lead scans load a fixed sample; a page cap or --limit leaves sitemap URLs out or stops
    // with found URLs still queued; a resume of an unfinished crawl lost the links it had found.
    // Kept apart from the unread sitemap, so the run notice blames it only for its own claims.
    const partialOtherwise = isPartialCrawl({
      lead: this.#lead,
      sitemapUrlsHeld: this.#sitemapUrlsBeyondLimit.length,
      urlsLeftUnloaded: this.#results.pageData.urlsLeftUnloaded ?? 0,
      frontierLost: this.#results.pageData.frontierLost === true,
    });
    const { defectivePageUrls, heldBackClaims } = await AuditOrchestrator.runSiteWideValidation(
      this.#results.pageData as Parameters<typeof AuditOrchestrator.runSiteWideValidation>[0],
      this.origin ?? '',
      this.#results.isMultiLang,
      this.saveError.bind(this) as Parameters<typeof AuditOrchestrator.runSiteWideValidation>[3],
      this.#results.sitemaps?.urls ?? {},
      this.#results.siteTextFiles,
      {
        probeUncrawledSitemapUrls: !this.#lead && !this.#page,
        sitemapUrlsBeyondLimit: this.#sitemapUrlsBeyondLimit,
        sitemapMembership: this.#results.sitemaps?.allUrls,
        sitemapIncomplete,
        singlePage: this.#page !== null,
        // robots.txt findings are about the site; a single-page audit reads robots.txt only for its page.
        ...(this.#page ? {} : robotsSiteWideOptions(this.#results.robots)),
        // A sitemap that could not be read left its pages out too.
        sampledCrawl: partialOtherwise || sitemapIncomplete,
        partialOtherwise,
        config: this.#config,
      },
    );

    // How many "not in sitemap" / orphan claims an unread sitemap held back (`sitemapUnreadNotice`).
    if (heldBackClaims) this.#results.sitemaps.heldBack = heldBackClaims;
    else delete this.#results.sitemaps.heldBack;

    // Site-level Domain & Exposure checks: email/DNS, exposed files, missing-page
    // status, dangling CNAMEs. After the crawl so a WAF block can't affect it.
    // A single-page audit is about the page, so none of these run.
    if (this.#page) {
      console.log('Single page: domain & exposure checks skipped.');
    } else {
      console.log('Running domain & exposure checks...');
      // A resumed run's restored table is the earlier pass's; it must not outlive a failed probe run.
      delete this.#results.siteChecks;
      try {
        this.#results.siteChecks = await siteProbeRunner.run(
          this.origin ?? '',
          this.#results.pageData.pages,
          this.saveError.bind(this),
          {
            ...robotsSiteWideOptions(this.#results.robots),
            sitemapUrls: this.#results.sitemaps?.urls ?? {},
            discoveredUrls: Object.keys(this.#results.pageData.incomingLinks ?? {}),
            ...siteProbeRunSettings({ passive: this.#passive, publicProfile: this.#publicProfile }),
            onBrowserRequest: this.#requestCounter?.observeBrowser,
          },
        );
        // A site text file whose fetch was blocked or failed is shown as not checked, not as fine.
        this.#results.siteChecks.checks.push(
          ...siteTextFileChecks(this.#results.siteTextFiles, this.#results.pageData.pages),
        );
      } catch (e: unknown) {
        console.log('Domain & exposure checks skipped:', (e as Error).message);
      }
    }

    // Defective/non-real pages (broken-pagination tails + soft 404s) are phantom
    // pages whose fix is to remove/repair the page — not to add canonicals/alt/
    // etc. Drop them from every OTHER finding so they stop inflating occurrence
    // counts (and scores). The findings that identify them as defective (broken
    // pagination, soft 404) keep them.
    if (defectivePageUrls.length > 0) {
      const removed = this.#errorAggregator.suppressExamplesByUrl(
        new Set(defectivePageUrls),
        isDefectivePageOwnerFinding,
      );
      if (removed > 0) {
        console.log(
          `Suppressed ${removed} finding reference(s) to ${defectivePageUrls.length} defective page(s) (broken pagination / soft 404).`,
        );
      }
    }

    // Site-level facts emitted once per page (missing headers, PWA, the footer form…) become one
    // site-wide entry each instead of hundreds of identical per-page rows.
    // totalWithoutError counts analysed HTML pages (redirect stubs and files are not counted);
    // the defective pages taken out of the findings above are not counted either.
    const crawledPages = siteLevelPageCount(
      this.#results.pageData.totalWithoutError ?? 0,
      this.#results.pageData.pages,
      defectivePageUrls,
    );
    const collapsed = this.#errorAggregator.collapseSiteLevelFindings(crawledPages);
    if (collapsed.length > 0)
      console.log(`Collapsed ${collapsed.length} site-level finding(s) into site-wide entries.`);

    // Stop timing
    this.#stopTiming();

    // Calculate final summary statistics
    this.#calculateSummary();

    const loads = this.#results.leadScan?.pageLoads;
    if (loads) {
      // The tag-behaviour probe loads the homepage again after the crawl (by design): in the total too.
      loads.probes += tagProbePageLoads(this.#results.siteChecks?.checks ?? []);
      loads.total = loads.crawl + loads.probes;
      console.log(`Page loads: ${loads.total} (${loads.crawl} by the crawl, ${loads.probes} by the probes)`);
    }
    if (this.#requestCounter && this.#results.leadScan) {
      this.#results.leadScan.requests = this.#requestCounter.counts;
      const { browser, node, total } = this.#requestCounter.counts;
      console.log(`Requests sent to the site: ${total} (${browser} from page loads, ${node} direct)`);
    }

    await this.saveData();
  }
}

export { SEOData };
