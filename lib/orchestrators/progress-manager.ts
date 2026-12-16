/**
 * Progress Manager
 * Handles checkpoint persistence and restoration for SEO audits
 * Uses multi-file format: manifest + metadata + analysis + page batches
 */

import * as fs from 'fs';
import * as path from 'path';
import { ErrorAggregator, type SerializedAnalysis } from '../utils/error-aggregator';
import type { PageInfo, CrawlProfile } from '../types';
import { formatBytes } from '../utils';
import { FileManager } from '../storage/file-manager';
import {
  PAGE_FIELDS_FILE,
  applyPageFields,
  collectPageFields,
  readPageFields,
  type PageFields,
} from '../storage/page-fields';
import type { SiteChecksData } from '../analyzers/site-checks/site-checks-types';
import type { HomeRedirect, RefusedHomeRedirect } from '../crawler/home-redirect';
import { unloadedLinkFrontier } from '../crawler/page-cap';

interface BatchInfo {
  file: string;
  count: number;
  urls: string[];
  stats?: { compressedSizeMB: number };
}

/** How far the crawl got (`CrawlResults.pageData`); a `--proceed` run cannot work it out again. */
interface CrawlState {
  urlsLeftUnloaded?: number;
  /** A lead scan's page loads started, so a restart does not get a fresh budget. */
  pageLoadsStarted?: number;
  /** Older checkpoints kept the links found and not loaded yet here; now `LINK_FRONTIER_FILE`. */
  linkFrontier?: string[];
  crawlFinished?: boolean;
  frontierLost?: boolean;
}

interface ManifestData {
  version: number;
  format: string;
  domain: string;
  created: string;
  progress: CrawlState & {
    processedPages: string[];
    totalWithoutError: number;
    totalWithError: number;
    byError: Record<string, number>;
    attempts: Record<string, number>;
  };
  files: {
    metadata: string;
    analysis: string;
    /** The findings as the crawl left them, before the site-wide checks (`CRAWL_ANALYSIS_FILE`). */
    crawlAnalysis?: string;
    /** Page fields set after the crawl, by URL (`PAGE_FIELDS_FILE`). */
    pageFields?: string;
    /** Links found and not loaded yet, with the page each was found on (`LINK_FRONTIER_FILE`). */
    linkFrontier?: string;
    incomingLinks: string;
    pageBatches: Array<{ file: string; count: number; urls?: string[] }>;
  };
}

interface MetadataData {
  robots: Record<string, unknown>;
  sitemaps: Record<string, unknown> & { total?: number };
  isMultiLang: boolean;
  timing: Record<string, unknown>;
  cruxData?: unknown;
  visual?: boolean;
  passive?: boolean;
  publicProfile?: boolean;
  limit?: number;
  leadScan?: unknown;
  singlePage?: unknown;
  homeRedirect?: HomeRedirect;
  homeRedirectRefused?: RefusedHomeRedirect;
}

/**
 * The findings as they stood when the crawl ended, before the site-wide checks added theirs.
 * Written with the checkpoint while `results.crawlAnalysis` is set (from the start of the
 * site-wide pass on) and named in the manifest; a resumed run starts from it, so the site-wide
 * findings are computed again over all pages instead of added a second time.
 */
export const CRAWL_ANALYSIS_FILE = 'analysis-crawl.json.gz';

/**
 * The links found, and the page each was found on: `{ urls, foundOn }`. Kept in its own file
 * (named in the manifest as `files.linkFrontier`), not in the manifest, which is rewritten at every
 * save and copied into the platform's run data; it can hold tens of thousands of URLs. A resumed
 * run seeds its discovery pass with those its manifest does not list as loaded.
 */
export const LINK_FRONTIER_FILE = 'link-frontier.json.gz';

export interface LinkFrontierData {
  urls: string[];
  foundOn: Record<string, string>;
}

/**
 * What a checkpoint keeps of the link frontier: every link found (loaded or not), with the page it
 * was found on; undefined when the run keeps none (lead, single page). The file is written before
 * the manifest, so it may be newer than the manifest a crash leaves behind: what is still to load is
 * decided when it is read, against that manifest's loaded pages (`restoredLinkFrontier`).
 */
export function linkFrontierFile(pageData: ProgressResults['pageData']): LinkFrontierData | undefined {
  if (!pageData.linkFrontier) return undefined;
  const urls = [...pageData.linkFrontier].filter((url): url is string => typeof url === 'string');
  const foundOn: Record<string, string> = {};
  const sources = pageData.linkSources;
  if (sources) {
    for (const url of urls) {
      const source = sources.get(url);
      if (source) foundOn[url] = source;
    }
  }
  return { urls, foundOn };
}

/**
 * The links of a checkpoint not loaded yet, by its manifest's `processedPages`: from its own file,
 * or the manifest's `progress.linkFrontier` (older runs, already the unloaded ones).
 */
export function restoredLinkFrontier(
  runDir: string,
  manifest: ManifestData,
): { linkFrontier?: string[]; linkSources?: Map<string, string> } {
  const name = manifest.files?.linkFrontier;
  if (typeof name === 'string') {
    try {
      const data = FileManager.readJsonFile(path.join(runDir, name)) as Partial<LinkFrontierData>;
      if (Array.isArray(data?.urls)) {
        const urls = unloadedLinkFrontier(data.urls, manifest.progress?.processedPages ?? []);
        const left = new Set(urls);
        const foundOn = Object.entries(data.foundOn ?? {}).filter(
          (e): e is [string, string] => typeof e[1] === 'string' && left.has(e[0]),
        );
        return { linkFrontier: urls, ...(foundOn.length ? { linkSources: new Map(foundOn) } : {}) };
      }
    } catch (error: unknown) {
      console.warn(`    ⚠️  Could not read ${name}: ${(error as Error).message}`);
    }
    return {};
  }
  const legacy = manifest.progress?.linkFrontier;
  return Array.isArray(legacy) ? { linkFrontier: legacy } : {};
}

/** The checkpoint's `visual` setting; a legacy checkpoint without the field never ran the visual analyzers. */
export function checkpointVisual(metadata: { visual?: unknown } | null | undefined): boolean {
  return metadata?.visual === true;
}

/**
 * On `--proceed` the checkpoint's `visual` wins so every crawled page shares one
 * setting; a differing CLI/config value is reported and ignored.
 */
export function resolveResumeVisual(
  requested: boolean,
  checkpoint: boolean,
): { visual: boolean; warning: string | null } {
  if (requested === checkpoint) return { visual: checkpoint, warning: null };
  return {
    visual: checkpoint,
    warning: `--visual is ${requested ? 'on' : 'off'} but the resumed audit ran with it ${checkpoint ? 'on' : 'off'}; keeping ${checkpoint ? 'on' : 'off'} so every page is checked the same way.`,
  };
}

/**
 * The checkpoint metadata fields `loadProgress` puts back into the results, as written. `visual`
 * is restored through `checkpointVisual`; `crash` is never restored, so a finished resume has none.
 * Every other field `buildCheckpointMetadata` writes must be listed here (a test holds them together).
 */
export const RESTORED_METADATA_FIELDS = [
  'robots',
  'sitemaps',
  'isMultiLang',
  'timing',
  'cruxData',
  'crawlProfile',
  'siteChecks',
  'aeo',
  'passive',
  'publicProfile',
  'leadScan',
  'singlePage',
  'homeRedirect',
  'homeRedirectRefused',
  'pageCap',
  'agentic',
  'limit',
] as const;

/** Metadata fields `loadProgress` does not copy as written: `visual` has its own rule, `crash` is dropped. */
export const NOT_RESTORED_METADATA_FIELDS = ['visual', 'crash'] as const;

/**
 * On `--proceed` the checkpoint's settings carry on, like `visual`, so the whole run is one audit
 * with one set of settings. `passive` and `publicProfile` only ever add a restriction: on if
 * either the checkpoint or the command line has them (a checkpoint from before they were
 * recorded cannot turn them off). The checkpoint's `--limit` wins when it recorded one.
 */
export function resolveResumeSettings(
  requested: { passive: boolean; publicProfile: boolean; limit: number | null },
  checkpoint: { passive?: unknown; publicProfile?: unknown; limit?: unknown },
): { passive: boolean; publicProfile: boolean; limit: number | null; warnings: string[] } {
  const warnings: string[] = [];
  const passive = requested.passive || checkpoint.passive === true;
  if (passive !== requested.passive) warnings.push('the resumed audit ran with --passive; keeping it on.');
  const publicProfile = requested.publicProfile || checkpoint.publicProfile === true;
  if (publicProfile !== requested.publicProfile) {
    warnings.push('the resumed audit ran with --profile=public; keeping it.');
  }
  const saved = typeof checkpoint.limit === 'number' && checkpoint.limit > 0 ? checkpoint.limit : null;
  const limit = saved ?? requested.limit;
  if (saved !== null && saved !== requested.limit) {
    warnings.push(`--limit is ${requested.limit ?? 'not set'} but the resumed audit ran with --limit=${saved}; keeping ${saved}.`);
  }
  return { passive, publicProfile, limit, warnings };
}

/** The checkpoint `metadata.json` payload; records `visual` so `--proceed` resumes with the same setting. */
export function buildCheckpointMetadata(results: ProgressResults) {
  return {
    robots: results.robots,
    sitemaps: results.sitemaps,
    isMultiLang: results.isMultiLang,
    timing: results.timing,
    cruxData: results.cruxData ?? null,
    crawlProfile: results.crawlProfile ?? null,
    visual: results.visual === true,
    siteChecks: results.siteChecks ?? null,
    // Only present on runs that used the flags, so a full audit's metadata is unchanged.
    // The llms.txt result, so a reader can tell "valid" from "not checked" (a finding exists only
    // for missing / invalid).
    ...(results.aeo?.llmsTxt?.status ? { aeo: { llmsTxt: { status: results.aeo.llmsTxt.status } } } : {}),
    ...(results.passive ? { passive: true } : {}),
    ...(results.publicProfile ? { publicProfile: true } : {}),
    ...(results.leadScan ? { leadScan: results.leadScan } : {}),
    ...(results.singlePage ? { singlePage: results.singlePage } : {}),
    ...(results.homeRedirect ? { homeRedirect: results.homeRedirect } : {}),
    ...(results.homeRedirectRefused ? { homeRedirectRefused: results.homeRedirectRefused } : {}),
    // Only when the page cap stopped the crawl (`PageCapInfo`).
    ...(results.pageCap ? { pageCap: results.pageCap } : {}),
    // Only when the run stopped with an error; never restored, so a resumed run clears it.
    ...(results.crash ? { crash: results.crash } : {}),
    // Run settings that are not on by default, for the history's settings check
    // (`lib/scoring/run-settings.ts`): absent means agentic checks on and no --limit.
    ...(results.agentic === false ? { agentic: false } : {}),
    ...(results.limit ? { limit: results.limit } : {}),
  };
}

/** The run stopped with an error: kept in the checkpoint's metadata, not as a finding. */
export interface CrashRecord {
  message: string;
  at: string;
  stack?: string;
}

export interface ProgressResults {
  robots: Record<string, unknown>;
  sitemaps: Record<string, unknown> & { total?: number };
  isMultiLang?: boolean;
  timing?: Record<string, unknown>;
  cruxData?: unknown;
  crawlProfile?: CrawlProfile | null;
  visual?: boolean;
  siteChecks?: SiteChecksData | null;
  aeo?: { llmsTxt?: { status?: string } };
  /** `--passive` / `--lead`: the site probes ran in passive mode. */
  passive?: boolean;
  /** `--profile=public`: a public scan of the audit platform. */
  publicProfile?: boolean;
  /** `--lead`: page selection, sitemap sample and request counts of the lead scan. */
  leadScan?: unknown;
  /** `--page`: the single page audited (`SinglePageInfo`). */
  singlePage?: unknown;
  /** The homepage redirected to another domain, crawled as the site's own. */
  homeRedirect?: HomeRedirect;
  /** The homepage redirected to a host the platform's scan guard did not check; not followed. */
  homeRedirectRefused?: RefusedHomeRedirect;
  /** The page cap stopped the crawl (`PageCapInfo`). */
  pageCap?: unknown;
  /** The run stopped with an error (`CrashRecord`); cleared by a resume. */
  crash?: CrashRecord;
  /** `--no-agentic`: false when the agentic browsing checks were off. */
  agentic?: boolean;
  /** `--limit`: the sitemap page limit of the run. */
  limit?: number | null;
  pageData: Omit<CrawlState, 'linkFrontier'> & {
    linkFrontier?: Set<string> | string[];
    /** Page each discovered link was first found on (`PageInfo.discoveredOn`). */
    linkSources?: Map<string, string>;
    pages: Record<string, PageInfo>;
    processedPages: Set<string> | string[];
    totalWithoutError: number;
    totalWithError: number;
    byError: Record<string, number>;
    attempts: Record<string, number>;
    incomingLinks?: Record<string, string[]>;
  };
  analysis: {
    overall: Set<string> | string[];
    details: Record<string, unknown>;
    bySeverity: Record<string, string[]>;
    summary: Record<string, number>;
  };
  /** The crawl's findings before the site-wide checks (`CRAWL_ANALYSIS_FILE`); set during that pass. */
  crawlAnalysis?: SerializedAnalysis;
}

interface LinkData {
  isInternal?: boolean;
  text?: string;
  [key: string]: unknown;
}

interface ImageData {
  alt?: string;
  [key: string]: unknown;
}

interface RequestData {
  resourceType?: string;
  size?: number;
  [key: string]: unknown;
}

/** The checkpoint metadata fields `RESTORED_METADATA_FIELDS` names, those present (not null). */
export function restoredMetadataFields(metadata: object): Partial<MetadataData> {
  const out: Record<string, unknown> = {};
  for (const field of RESTORED_METADATA_FIELDS) {
    const value = (metadata as Record<string, unknown>)[field];
    if (value !== undefined && value !== null) out[field] = value;
  }
  return out as Partial<MetadataData>;
}

class ProgressManager {
  #pendingPages: Record<string, PageInfo> = {};
  #writtenBatches: BatchInfo[] = [];
  #isWriting = false;
  #writeQueue: ProgressResults[] = [];
  #flushWaiters: Array<() => void> = [];
  #pendingFlush: Promise<void> | null = null;
  /** Post-crawl page fields by URL, kept across saves (`PAGE_FIELDS_FILE`). */
  #pageFields: PageFields = {};

  fileManager: FileManager;
  verbose: boolean;

  /**
   * Create a new ProgressManager
   * @param {FileManager} fileManager - FileManager instance for I/O operations
   */
  constructor(fileManager: FileManager, { verbose = false } = {}) {
    this.fileManager = fileManager;
    this.verbose = verbose;
    this.#pendingPages = {};
    this.#writtenBatches = [];
    this.#isWriting = false;
    this.#writeQueue = [];
    this.#flushWaiters = [];
  }

  /**
   * Load progress from multi-file checkpoint
   * @param {string} domainName - Domain name
   * @param {string} resultsDir - Directory containing checkpoint files
   * @returns {Object} Restored data with processedPages as Set, analysis, pageData, etc.
   */
  async loadProgress(domainName: string, resultsDir: string) {
    console.log(`\nRestoring progress from ${resultsDir}`);

    // Load manifest (small file with progress state)
    console.log(`  - Loading manifest...`);
    const manifest = this.fileManager.readManifest();

    // Load metadata (robots, sitemaps, timing)
    console.log(`  - Loading metadata...`);
    const metadata = this.fileManager.readMetadata();

    // Load analysis (issues, summary)
    console.log(`  - Loading analysis...`);
    const analysis = this.fileManager.readAnalysis();

    // Load incoming links
    console.log(`  - Loading incoming links...`);
    let incomingLinksData = { incomingLinks: {}, tracking: new Map() };
    try {
      const rawIncomingLinks = this.fileManager.readIncomingLinks();
      incomingLinksData = this.#processIncomingLinks(rawIncomingLinks);
    } catch {
      console.log(`    (no incoming links file found)`);
    }

    // A checkpoint written during or after the site-wide checks also keeps the findings as the
    // crawl left them; the resumed run starts from those, and its own site-wide pass adds the rest.
    let crawlAnalysis: SerializedAnalysis | null = null;
    const crawlAnalysisFile = (manifest as ManifestData).files?.crawlAnalysis;
    if (crawlAnalysisFile) {
      try {
        crawlAnalysis = this.fileManager.readJsonFile(
          path.join(this.fileManager.runDir, crawlAnalysisFile),
        ) as SerializedAnalysis;
        console.log(`  - Starting from the findings of the crawl (site-wide checks run again)`);
      } catch (error: unknown) {
        console.warn(`    ⚠️  Could not read ${crawlAnalysisFile}: ${(error as Error).message}`);
      }
    }

    // Create ErrorAggregator with restored data
    const errorAggregator = new ErrorAggregator(crawlAnalysis ?? analysis);

    // Load pages from batch files
    console.log(`  - Loading page batches...`);
    const pages: Record<string, PageInfo> = {};
    const batches = (manifest as ManifestData).files?.pageBatches || [];

    for (const batchInfo of batches) {
      try {
        const batchData = this.fileManager.readBatchByPath(batchInfo.file);
        Object.assign(pages, batchData.pages);
        console.log(`    Loaded ${Object.keys(batchData.pages).length} pages from ${batchInfo.file}`);
      } catch (error: unknown) {
        console.warn(`    ⚠️  Could not load batch ${batchInfo.file}: ${(error as Error).message}`);
      }
    }

    // Fields set after the crawl live beside the batches (`PAGE_FIELDS_FILE`).
    this.#pageFields = readPageFields(this.fileManager.runDir, manifest as ManifestData) ?? {};
    applyPageFields(pages, this.#pageFields);

    // Optimize restored page data to reduce memory footprint
    console.log(`  - Optimizing restored page data...`);
    let optimizedCount = 0;
    for (const url in pages) {
      pages[url].status ??= pages[url].statusCode;
      pages[url] = this.#optimizePageInMemory(pages[url]);
      optimizedCount++;
    }
    console.log(`    Optimized ${optimizedCount} pages`);

    // Build restored results
    // Ensure processedPages is converted to Set (defensive check for corrupted data)
    const manifestData = manifest as ManifestData;
    const processedPagesArray = Array.isArray(manifestData.progress.processedPages)
      ? manifestData.progress.processedPages
      : [];
    const processedPagesSet = new Set(processedPagesArray);

    const metadataTyped = metadata as MetadataData;
    const restoredResults = {
      ...restoredMetadataFields(metadataTyped),
      robots: metadataTyped.robots,
      sitemaps: metadataTyped.sitemaps,
      isMultiLang: metadataTyped.isMultiLang,
      timing: metadataTyped.timing,
      visual: checkpointVisual(metadataTyped),
      pageData: {
        pages,
        processedPages: processedPagesSet,
        totalWithoutError: manifestData.progress.totalWithoutError,
        totalWithError: manifestData.progress.totalWithError,
        byError: manifestData.progress.byError,
        attempts: manifestData.progress.attempts,
        incomingLinks: incomingLinksData.incomingLinks,
        urlsLeftUnloaded: manifestData.progress.urlsLeftUnloaded,
        pageLoadsStarted: manifestData.progress.pageLoadsStarted,
        ...restoredLinkFrontier(this.fileManager.runDir, manifestData),
        crawlFinished: manifestData.progress.crawlFinished,
        frontierLost: manifestData.progress.frontierLost,
      },
      analysis: errorAggregator.getRawData(),
    };

    // Set written batches for resume
    this.#writtenBatches = batches.map((b) => ({
      file: b.file,
      count: b.count,
      urls: b.urls ?? [],
    }));
    this.fileManager.setCurrentBatchNumber(batches.length);

    console.log(`✓ Progress restored successfully`);
    console.log(`  - Processed pages: ${restoredResults.pageData.processedPages.size}`);
    console.log(`  - Total pages in memory: ${Object.keys(pages).length}`);
    console.log(`  - Total URLs in sitemap: ${restoredResults.sitemaps?.total ?? 0}\n`);

    return {
      results: restoredResults,
      errorAggregator,
      incomingLinksTracking: incomingLinksData.tracking,
      /** True when the findings came from `CRAWL_ANALYSIS_FILE`, without any site-wide finding. */
      fromCrawlAnalysis: crawlAnalysis !== null,
    };
  }

  /**
   * Add a page to pending writes with size validation
   * @param {string} url - Page URL
   * @param {Object} pageData - Page data
   * @returns {boolean} True if auto-flush was triggered
   */
  addPage(url: string, pageData: PageInfo) {
    // Validate and truncate oversized page data to prevent memory issues
    const MAX_PAGE_SIZE_BYTES = 500 * 1024; // 500KB per page max
    const MAX_ARRAY_LENGTH = 100; // Max items in arrays
    const MAX_PENDING_PAGES = 500; // Max pages in memory before auto-flush

    try {
      const estimatedSize = JSON.stringify(pageData).length;

      if (estimatedSize > MAX_PAGE_SIZE_BYTES) {
        console.warn(`⚠️  Page data for ${url} is large (${formatBytes(estimatedSize)}), truncating...`);

        // Truncate large arrays to reduce size
        const truncatedPage = this.#truncateLargeArrays(pageData, MAX_ARRAY_LENGTH) as PageInfo;

        // Re-check size after truncation
        const newSize = JSON.stringify(truncatedPage).length;
        if (newSize > MAX_PAGE_SIZE_BYTES) {
          // Still too large - apply aggressive optimization
          const optimizedPage = this.#optimizePageInMemory({ ...truncatedPage });
          this.#pendingPages[url] = optimizedPage;
        } else {
          this.#pendingPages[url] = truncatedPage;
        }
      } else {
        this.#pendingPages[url] = pageData;
      }
    } catch (error: unknown) {
      // If JSON.stringify fails (circular refs, etc.), store minimal data
      console.warn(`⚠️  Could not validate page size for ${url}: ${(error as Error).message}`);
      // The crawler records the HTTP status as `status` (not `statusCode`), so
      // the salvage record must read `status` or it persists `undefined` and
      // drops the real status on exactly the broken-page path that matters.
      this.#pendingPages[url] = {
        url: pageData.url,
        status: pageData.status,
        statusCode: pageData.statusCode ?? pageData.status,
        title: pageData.title,
        manifest: pageData.manifest,
        icons: pageData.icons,
        appleTouchIcon: pageData.appleTouchIcon,
        themeColor: pageData.themeColor,
        error: 'Page data could not be serialized',
      } as PageInfo;
    }

    // Auto-flush if pending pages exceed memory threshold
    const pendingCount = Object.keys(this.#pendingPages).length;
    if (pendingCount >= MAX_PENDING_PAGES) {
      console.log(`  📦 Auto-flushing ${pendingCount} pending pages to prevent memory issues...`);
      // Track the flush promise so saveProgress() can await it before writing
      this.#pendingFlush = this.flushPendingPages(true)
        .then(() => {})
        .catch((err) => {
          console.warn(`  ⚠️  Auto-flush failed: ${err.message}`);
        })
        .finally(() => {
          this.#pendingFlush = null;
        });
      return true;
    }
    return false;
  }

  /**
   * Truncate large arrays in an object recursively
   * @private
   */
  #truncateLargeArrays(obj: unknown, maxLength: number, depth: number = 0): unknown {
    if (depth > 5) return obj; // Prevent infinite recursion

    if (Array.isArray(obj)) {
      return obj.slice(0, maxLength);
    }

    if (obj && typeof obj === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
        if (Array.isArray(value) && value.length > maxLength) {
          result[key] = value.slice(0, maxLength);
        } else if (value && typeof value === 'object') {
          result[key] = this.#truncateLargeArrays(value, maxLength, depth + 1);
        } else {
          result[key] = value;
        }
      }
      return result;
    }

    return obj;
  }

  /**
   * Get count of pending pages
   * @returns {number} Number of pending pages
   */
  getPendingCount() {
    return Object.keys(this.#pendingPages).length;
  }

  /**
   * Wait for any in-progress auto-flush to complete.
   * Call before saveProgress() to ensure no data is lost.
   */
  async waitForPendingFlush() {
    if (this.#pendingFlush) {
      await this.#pendingFlush;
    }
  }

  /**
   * Flush pending pages to batch files if threshold reached
   * Uses write lock with queuing to prevent concurrent disk operations
   * @param {boolean} force - Force flush even if below threshold
   * @returns {Promise<Array>} Written batch info
   */
  async flushPendingPages(force: boolean = false) {
    const pendingCount = Object.keys(this.#pendingPages).length;
    const batchSize = this.fileManager.batchSize;

    if (!force && pendingCount < batchSize) {
      return [];
    }

    // If a write is already in progress, wait for it using a promise (no spin-wait)
    if (this.#isWriting) {
      try {
        await new Promise((resolve, reject) => {
          const timeoutId = setTimeout(() => reject(new Error('Write lock timeout')), 30000);
          this.#flushWaiters.push(() => {
            clearTimeout(timeoutId);
            resolve(undefined);
          });
        });
      } catch {
        console.warn(`  ⚠️  Write lock timeout after 30s, skipping flush`);
        return [];
      }

      // Re-check if flush is still needed after waiting
      const newPendingCount = Object.keys(this.#pendingPages).length;
      if (!force && newPendingCount < batchSize) {
        return [];
      }
    }

    this.#isWriting = true;

    try {
      return this.#doFlushPendingPages(force, batchSize);
    } finally {
      this.#isWriting = false;
      // Notify any waiting flush calls
      if (this.#flushWaiters.length > 0) {
        const notify = this.#flushWaiters.shift();
        notify?.();
      }
    }
  }

  /**
   * Internal method that performs the actual flush
   * @private
   */
  #doFlushPendingPages(force: boolean, batchSize: number) {
    const pendingEntries = Object.entries(this.#pendingPages);

    if (pendingEntries.length === 0) {
      return [];
    }

    const newBatches: BatchInfo[] = [];

    // Write complete batches
    for (let i = 0; i < pendingEntries.length; i += batchSize) {
      const batchEntries = pendingEntries.slice(i, i + batchSize);

      // Only write if we have a full batch or force flush
      if (batchEntries.length < batchSize && !force) {
        break;
      }

      const batchPages: Record<string, PageInfo> = {};
      for (const [url, page] of batchEntries) {
        // Optimize page before writing
        batchPages[url] = this.#optimizePageInMemory({ ...page });
        delete this.#pendingPages[url];
      }

      const batchNum = this.fileManager.getNextBatchNumber();
      const batchInfo = this.fileManager.writeBatch(batchNum, batchPages);

      console.log(
        `  📦 Wrote batch ${batchNum}: ${batchInfo.count} pages (${batchInfo.stats.compressedSizeMB.toFixed(2)} MB)`,
      );

      newBatches.push(batchInfo);
      this.#writtenBatches.push(batchInfo);
    }

    return newBatches;
  }

  /**
   * Save progress with multi-file format
   * Uses a write lock to prevent concurrent writes that could cause data corruption
   * Queues save requests if a write is already in progress
   * @param {Object} results - Current results object
   * @returns {void}
   */
  saveProgress(results: ProgressResults) {
    // Prevent concurrent writes - if already writing, queue this request
    if (this.#isWriting) {
      // Actually queue the request instead of dropping it
      // Only keep the latest queued request to avoid redundant saves
      this.#writeQueue = [results];
      console.log(`  ⏳ Write in progress, save request queued...`);
      return;
    }

    this.#isWriting = true;

    try {
      this.#doSaveProgress(results);
    } finally {
      this.#isWriting = false;

      // Process queued save request if any
      if (this.#writeQueue.length > 0) {
        const queuedResults = this.#writeQueue.pop()!;
        this.#writeQueue = []; // Clear queue
        console.log(`  📝 Processing queued save request...`);
        this.saveProgress(queuedResults);
      }
    }
  }

  /**
   * Internal method that performs the actual save
   * @private
   */
  #doSaveProgress(results: ProgressResults) {
    // Fields the site-wide pass sets on pages already written to a batch are kept beside it.
    collectPageFields(results.pageData.pages ?? {}, this.#pageFields);
    const hasPageFields = Object.keys(this.#pageFields).length > 0;

    // Get URLs that have already been written to batches
    const writtenUrls = new Set<string>();
    for (const batch of this.#writtenBatches) {
      for (const url of batch.urls || []) {
        writtenUrls.add(url);
      }
    }

    // Find pages that need to be written (not yet in any batch)
    const pagesToWrite: Record<string, PageInfo> = {};
    const allPages = results.pageData.pages || {};
    for (const url in allPages) {
      if (!writtenUrls.has(url)) {
        pagesToWrite[url] = allPages[url];
      }
    }

    // Write new pages to batches
    const batchSize = this.fileManager.batchSize;
    const pageEntries = Object.entries(pagesToWrite);
    const urlsWritten: string[] = [];

    if (pageEntries.length > 0) {
      for (let i = 0; i < pageEntries.length; i += batchSize) {
        const batchEntries = pageEntries.slice(i, i + batchSize);
        const batchPages: Record<string, PageInfo> = {};

        for (const [url, page] of batchEntries) {
          batchPages[url] = this.#optimizePageInMemory({ ...page });
          urlsWritten.push(url);
        }

        const batchNum = this.fileManager.getNextBatchNumber();
        const batchInfo = this.fileManager.writeBatch(batchNum, batchPages);
        this.#writtenBatches.push(batchInfo);
      }

      // Clear written pages from memory to prevent OOM
      const urlsToRemove = new Set(urlsWritten);
      results.pageData.pages = Object.fromEntries(
        Object.entries(results.pageData.pages).filter(([url]) => !urlsToRemove.has(url)),
      );

      // Trigger garbage collection if available
      if (global.gc) {
        global.gc();
      }
    }

    // Write metadata
    this.fileManager.writeMetadata(buildCheckpointMetadata(results));

    // Files the manifest names besides the fixed ones: written before it, removed after it no
    // longer names them, so a checkpoint never points at a missing file.
    const runDir = this.fileManager.runDir;
    const crawlAnalysisPath = path.join(runDir, CRAWL_ANALYSIS_FILE);
    if (results.crawlAnalysis) this.fileManager.writeJsonFile(crawlAnalysisPath, results.crawlAnalysis);
    if (hasPageFields) this.fileManager.writeJsonFile(path.join(runDir, PAGE_FIELDS_FILE), this.#pageFields);
    const frontier = linkFrontierFile(results.pageData);
    const frontierPath = path.join(runDir, LINK_FRONTIER_FILE);
    if (frontier) this.fileManager.writeJsonFile(frontierPath, frontier);

    const manifest = {
      version: 2,
      format: 'multi-file',
      domain: this.fileManager.domainName,
      created: new Date().toISOString(),

      progress: {
        processedPages: Array.from(results.pageData.processedPages),
        totalWithoutError: results.pageData.totalWithoutError,
        totalWithError: results.pageData.totalWithError,
        byError: results.pageData.byError,
        attempts: results.pageData.attempts,
        urlsLeftUnloaded: results.pageData.urlsLeftUnloaded,
        pageLoadsStarted: results.pageData.pageLoadsStarted,
        crawlFinished: results.pageData.crawlFinished,
        frontierLost: results.pageData.frontierLost,
      },

      files: {
        metadata: 'metadata.json.gz',
        analysis: 'analysis.json.gz',
        ...(results.crawlAnalysis ? { crawlAnalysis: CRAWL_ANALYSIS_FILE } : {}),
        ...(hasPageFields ? { pageFields: PAGE_FIELDS_FILE } : {}),
        ...(frontier ? { linkFrontier: LINK_FRONTIER_FILE } : {}),
        incomingLinks: 'incoming-links.json.gz',
        pageBatches: this.#writtenBatches.map((b) => ({
          file: b.file,
          count: b.count,
          urls: b.urls,
        })),
      },

      // Index of per-page evidence captured for representative pages.
      // Built by walking <runDir>/evidence/<safe-filename>/ and reading the
      // self-describing _meta.json each directory contains.
      evidence: ProgressManager.#indexEvidenceDir(path.join(runDir, 'evidence')),
    };

    // During the site-wide pass, analysis.json.gz gets site-wide findings: the manifest names the
    // crawl-only copy before that, or a crash in between resumes from findings it cannot separate.
    if (results.crawlAnalysis) this.fileManager.writeManifest(manifest);

    const analysisData = {
      overall: Array.from(results.analysis.overall),
      details: results.analysis.details,
      bySeverity: results.analysis.bySeverity,
      summary: results.analysis.summary,
    };
    this.fileManager.writeAnalysis(analysisData);

    const incomingLinks = results.pageData.incomingLinks ?? {};
    this.fileManager.writeIncomingLinks(incomingLinks);

    this.fileManager.writeManifest(manifest);
    if (!results.crawlAnalysis) fs.rmSync(crawlAnalysisPath, { force: true });
    if (!frontier) fs.rmSync(frontierPath, { force: true });
    ProgressManager.#touchCheckpointMarker();

    const totalBatches = this.#writtenBatches.length;
    const totalPages = this.#writtenBatches.reduce((sum, b) => sum + b.count, 0);
    if (this.verbose) {
      console.log(`💾 Saved: ${totalPages} pages in ${totalBatches} batches`);
    }
  }

  /**
   * The platform worker snapshots the run folder after each completed checkpoint save
   * (docs/platform-api.md §3). It watches `$AUDIT_CHECKPOINT_MARKER`, written here only after every
   * checkpoint file is on disk, so a snapshot never catches a save half-way.
   */
  static #touchCheckpointMarker() {
    const marker = process.env.AUDIT_CHECKPOINT_MARKER;
    if (!marker) return;
    try {
      const tmp = `${marker}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, new Date().toISOString());
      fs.renameSync(tmp, marker);
    } catch {
      /* best effort: a missed marker only delays the next snapshot */
    }
  }

  /**
   * Reload all evicted pages from batch files back into memory.
   * Call this before site-wide validation to ensure validators see complete data.
   * @param {Object} pages - Current pages object (will be mutated with reloaded pages)
   * @returns {number} Number of pages reloaded
   */
  reloadEvictedPages(pages: Record<string, PageInfo>) {
    let reloaded = 0;
    const fromBatches: Record<string, PageInfo> = {};

    for (const batch of this.#writtenBatches) {
      try {
        const batchData = this.fileManager.readBatchByPath(batch.file);
        for (const url in batchData.pages) {
          if (!pages[url]) {
            pages[url] = batchData.pages[url];
            fromBatches[url] = pages[url];
            reloaded++;
          }
        }
      } catch (error: unknown) {
        console.warn(`  ⚠️  Could not reload batch ${batch.file}: ${(error as Error).message}`);
      }
    }

    applyPageFields(fromBatches, this.#pageFields);

    // Also include any pending pages not yet flushed
    for (const url in this.#pendingPages) {
      if (!pages[url]) {
        pages[url] = this.#pendingPages[url];
        reloaded++;
      }
    }

    if (reloaded > 0) {
      console.log(`  📦 Reloaded ${reloaded} evicted pages for site-wide analysis`);
    }

    return reloaded;
  }

  /**
   * Get written batches info
   * @returns {Array} Written batch info
   */
  getWrittenBatches() {
    return [...this.#writtenBatches];
  }

  /**
   * Process incoming links format
   * @private
   */
  #processIncomingLinks(incomingLinks: Record<string, string[] | number>) {
    const tracking = new Map<string, Set<string>>();
    const processed: Record<string, string[]> = {};

    for (const target in incomingLinks) {
      if (Array.isArray(incomingLinks[target])) {
        tracking.set(target, new Set(incomingLinks[target]));
        processed[target] = incomingLinks[target];
      } else if (typeof incomingLinks[target] === 'number') {
        tracking.set(target, new Set());
        processed[target] = [];
      }
    }

    return { tracking, incomingLinks: processed };
  }

  /**
   * Optimize page data in memory to reduce footprint
   * @private
   */

  #optimizePageInMemory(page: PageInfo): PageInfo {
    // Strip raw schema data but preserve key fields needed by site-wide validators
    if (page.structuredData?.jsonLdSchemas) {
      for (const schema of page.structuredData.jsonLdSchemas) {
        if (schema.raw) {
          schema.raw = {
            name: schema.raw['name'],
            headline: schema.raw['headline'],
            ...(schema.raw['@type'] ? { '@type': schema.raw['@type'] } : {}),
          };
        }
      }
    }

    // Reduce requests to summary
    if (page.requests && !(page.requests as Record<string, unknown>)['totalRequests']) {
      const entries = Object.entries(page.requests as Record<string, RequestData>);
      const byType: Record<string, number> = {};
      let totalSize = 0;
      for (const [, req] of entries) {
        byType[req.resourceType ?? 'other'] = (byType[req.resourceType ?? 'other'] ?? 0) + 1;
        if (req.size) totalSize += req.size;
      }
      page.requests = { totalRequests: entries.length, byType, totalSize };
    }

    // Reduce links to only problematic ones
    if (Array.isArray(page.links) && page.links.length > 0) {
      page.linksCount = (page.linksCount ?? 0) || page.links.length;
      page.internalLinksCount =
        (page.internalLinksCount ?? 0) || page.links.filter((l: LinkData) => l.isInternal).length;
      page.externalLinksCount =
        (page.externalLinksCount ?? 0) || page.links.filter((l: LinkData) => !l.isInternal).length;
      page.internalAnchors ??= page.links
        .filter((l: LinkData) => l.isInternal && typeof l.href === 'string')
        .slice(0, 400)
        .map((l: LinkData) => ({ href: String(l.href), text: String(l.text ?? '').slice(0, 80) }));
      page.links = page.links.filter((l: LinkData) => !l.text || l.text.trim() === '').slice(0, 20);
    }

    // Reduce images to only problematic ones
    if (
      page.images &&
      'totalImages' in page.images &&
      Array.isArray((page.images as unknown as Record<string, unknown>)['images'])
    ) {
      // images is ImageAnalysis but may have raw image array from crawler
    } else if (Array.isArray(page.images)) {
      const imgArr = page.images as unknown as ImageData[];
      page.imagesCount = (page.imagesCount ?? 0) || imgArr.length;
      page.imagesWithoutAltCount =
        (page.imagesWithoutAltCount ?? 0) || imgArr.filter((i) => !i.alt || i.alt.trim() === '').length;
      (page as unknown as Record<string, unknown>).images = imgArr
        .filter((i) => !i.alt || i.alt.trim() === '')
        .slice(0, 10);
    }

    // Strip vitals detail
    if (page.vitals) {
      delete page.vitals['lcpSubParts'];
      delete page.vitals['clsEntries'];
      delete page.vitals['longTasks'];
      const lcpAnalysis = page.vitals['lcpAnalysis'] as Record<string, unknown> | undefined;
      if (lcpAnalysis) {
        page.vitals['lcpAnalysis'] = {
          bottleneck: lcpAnalysis['bottleneck'],
          recommendation: lcpAnalysis['recommendation'],
        };
      }
    }

    // Delete heavy objects
    delete page.metrics;
    delete page.blockers;

    // Strip linkAnalysis to summary
    if (page.linkAnalysis) {
      page.linkAnalysis = {
        internalLinks: page.linkAnalysis.internalLinks ?? 0,
        externalLinks: page.linkAnalysis.externalLinks ?? 0,
        brokenLinks: typeof page.linkAnalysis.brokenLinks === 'number' ? page.linkAnalysis.brokenLinks : 0,
        issues: page.linkAnalysis.issues,
        warnings: page.linkAnalysis.warnings,
      };
    }

    // Strip contentQuality keywords
    if (page.contentQuality) {
      delete (page.contentQuality as unknown as Record<string, unknown>)['keywords'];
      if (page.contentQuality.topKeywords) {
        page.contentQuality.topKeywords = page.contentQuality.topKeywords.slice(0, 5);
      }
    }

    // Strip third-party data to summary
    if (page.thirdPartyData?.scripts) {
      page.thirdPartyData = {
        totalScripts: page.thirdPartyData.scripts.length,
        totalSize: page.thirdPartyData.totalSize ?? 0,
        issues: page.thirdPartyData.issues,
        warnings: page.thirdPartyData.warnings,
      };
    }

    // Strip timing data to summary
    if (page.timingData?.resourceTimings) {
      page.timingData = {
        slowResources: (page.timingData.slowResources ?? []).slice(0, 5),
        issues: page.timingData.issues,
        warnings: page.timingData.warnings,
      };
    }

    // Strip critical path data to counts
    if (page.criticalPathData?.blockingCSS) {
      page.criticalPathData = {
        blockingCSSCount: page.criticalPathData.blockingCSS.length,
        blockingJSCount: page.criticalPathData.blockingJS?.length ?? 0,
        issues: page.criticalPathData.issues,
        warnings: page.criticalPathData.warnings,
      };
    }

    // Strip font data to count
    if (page.fontData) {
      const fonts = page.fontData['fonts'] as unknown[] | undefined;
      if (fonts) {
        page.fontData = {
          totalFonts: fonts.length,
          issues: page.fontData['issues'],
          warnings: page.fontData['warnings'],
        };
      }
    }

    // Strip compression data to issues only
    if (page.compressionData?.resources) {
      page.compressionData = {
        issues: page.compressionData.issues,
        warnings: page.compressionData.warnings,
      };
    }

    // Strip image optimization data (preserve fields for reports)
    if (page.imageOptimization?.images) {
      page.imageOptimization = {
        totalImages: page.imageOptimization.images.length,
        withLazyLoading: page.imageOptimization.withLazyLoading,
        modernFormats: page.imageOptimization.modernFormats,
        legacyFormats: page.imageOptimization.legacyFormats,
        totalImageSize: page.imageOptimization.totalImageSize,
        issues: page.imageOptimization.issues,
        warnings: page.imageOptimization.warnings,
      };
    }

    // Strip console analysis to counts
    if (page.consoleAnalysis?.errors) {
      page.consoleAnalysis = {
        errorCount: page.consoleAnalysis.errors.length,
        warningCount: (page.consoleAnalysis.warnings as unknown[] | undefined)?.length ?? 0,
        issues: page.consoleAnalysis.issues,
      };
    }

    // Strip form data (preserve accessibilityScore for score-calculator)
    if (page.formData?.forms) {
      page.formData = {
        formCount: page.formData.forms.length,
        accessibilityScore: page.formData.accessibilityScore,
        issues: page.formData.issues,
        warnings: page.formData.warnings,
      };
    }

    // Strip resource optimization (preserve fields for reports)
    if (page.resourceOptimization?.renderBlockingResources) {
      page.resourceOptimization = {
        renderBlockingCount: page.resourceOptimization.renderBlockingResources.length,
        renderBlocking: page.resourceOptimization.renderBlocking,
        compression: page.resourceOptimization.compression,
        minification: page.resourceOptimization.minification,
        issues: page.resourceOptimization.issues,
        warnings: page.resourceOptimization.warnings,
      };
    }

    // Strip headings (preserve counts for pages-table)
    if (page.headings?.h1) {
      page.headings = {
        h1Count: page.headings.h1.length,
        h2Count: page.headings.h2?.length ?? 0,
        h3Count: page.headings.h3?.length ?? 0,
        h4Count: page.headings.h4?.length ?? 0,
        h5Count: page.headings.h5?.length ?? 0,
        h6Count: page.headings.h6?.length ?? 0,
        h1: page.headings.h1.map((h) => (typeof h === 'string' ? h.substring(0, 100) : h)),
        issues: page.headings.issues,
        warnings: page.headings.warnings,
      };
    }

    // Strip accessibility data (preserve a11yScore for score-calculator)
    if (page.accessibility?.violations) {
      page.accessibility = {
        a11yScore: page.accessibility.a11yScore,
        violationCount: page.accessibility.violations.length,
        issues: page.accessibility.issues,
        warnings: page.accessibility.warnings,
      };
    }

    // Strip caching data (preserve cacheScore, CDN info for reports)
    if (page.caching?.resources) {
      page.caching = {
        cacheScore: page.caching.cacheScore,
        cachedCount: page.caching.cachedCount ?? 0,
        uncachedCount: page.caching.uncachedCount ?? 0,
        hasCDN: page.caching.hasCDN,
        cdnProvider: page.caching.cdnProvider,
        hasServiceWorker: page.caching.hasServiceWorker,
        staticCached: page.caching.staticCached,
        staticUncached: page.caching.staticUncached,
        issues: page.caching.issues,
        warnings: page.caching.warnings,
      };
    }

    // Strip media data to counts
    if (page.mediaData?.videos || page.mediaData?.audios) {
      page.mediaData = {
        videoCount: page.mediaData.videos?.length ?? 0,
        audioCount: page.mediaData.audios?.length ?? 0,
        issues: page.mediaData.issues,
        warnings: page.mediaData.warnings,
      };
    }

    // Strip web component data to count
    if (page.webComponentData?.components) {
      page.webComponentData = {
        componentCount: page.webComponentData.components.length,
        issues: page.webComponentData.issues,
        warnings: page.webComponentData.warnings,
      };
    }

    // Strip above-fold data to key metrics
    if (page.aboveFoldData?.aboveFoldElements) {
      page.aboveFoldData = {
        lcpInViewport: page.aboveFoldData.lcpInViewport,
        renderBlockingResources: page.aboveFoldData.renderBlockingResources,
        aboveFoldImageSize: page.aboveFoldData.aboveFoldImageSize,
        issues: page.aboveFoldData.issues,
        warnings: page.aboveFoldData.warnings,
      };
    }

    // Strip anchor text data to count
    if (page.anchorTextData?.anchors) {
      page.anchorTextData = {
        anchorCount: page.anchorTextData.anchors.length,
        issues: page.anchorTextData.issues,
        warnings: page.anchorTextData.warnings,
      };
    }

    // Strip external links data to count
    if (page.externalLinksData?.links) {
      page.externalLinksData = {
        externalLinkCount: page.externalLinksData.links.length,
        issues: page.externalLinksData.issues,
        warnings: page.externalLinksData.warnings,
      };
    }

    // Strip meta array (metaMap is sufficient)
    if (Array.isArray(page.meta) && page.metaMap) {
      delete page.meta;
    }

    // Strip URL analysis to key fields
    if (page.urlAnalysis?.components) {
      page.urlAnalysis = {
        depth: page.urlAnalysis.depth,
        length: page.urlAnalysis.length,
        hasParameters: page.urlAnalysis.hasParameters,
        issues: page.urlAnalysis.issues,
      };
    }

    // Strip response headers (large, and they hold Set-Cookie values). Every reader runs during the
    // crawl; a 200 HTML page has them removed there, but an error page returns before that step.
    if (page.response?.headers) {
      delete page.response;
    }
    delete page.responseHeaders;

    // Strip redirect chain (keep only count and final status)
    if (page.redirectChain && Array.isArray(page.redirectChain)) {
      page.redirectCount = page.redirectCount ?? Math.max(0, page.redirectChain.length - 1);
      page.hasRedirects = page.redirectChain.length > 0;
      delete page.redirectChain;
    }

    // Strip security details (keep score and issue counts)
    if (page.security) {
      page.security = {
        isHttps: page.security.isHttps,
        headers: {},
        securityScore: page.security.securityScore,
        missingHeaders: page.security.missingHeaders?.slice(0, 5),
        mixedContent: page.security.mixedContent,
        insecureCookies: page.security.insecureCookies,
        issues: page.security.issues?.slice(0, 10),
      };
    }

    // Limit issues/warnings arrays on all analyzer outputs
    const limitArrays = (obj: { issues?: unknown[]; warnings?: unknown[] }) => {
      if (obj.issues && obj.issues.length > 20) obj.issues = obj.issues.slice(0, 20);
      if (obj.warnings && obj.warnings.length > 20) obj.warnings = obj.warnings.slice(0, 20);
    };

    const analyzerFields = [
      page.linkAnalysis,
      page.accessibility,
      page.caching,
      page.contentQuality,
      page.imageOptimization,
      page.resourceOptimization,
      page.structuredData,
      page.headings,
      page.internationalSEO,
      page.thirdPartyData,
      page.timingData,
      page.criticalPathData,
      page.fontData as { issues?: unknown[]; warnings?: unknown[] } | undefined,
      page.compressionData,
      page.consoleAnalysis,
      page.formData,
      page.mediaData,
      page.webComponentData,
      page.aboveFoldData,
      page.anchorTextData,
      page.externalLinksData,
    ];
    for (const field of analyzerFields) {
      if (field) limitArrays(field);
    }

    return page;
  }

  /**
   * Walk an evidence directory and build a manifest index.
   * Returns a map keyed by the per-page subdirectory name, each entry holding
   * the source URL (read from _meta.json) and the list of evidence files.
   * Returns null when the directory doesn't exist or contains no pages.
   * @private
   */
  static #indexEvidenceDir(evidenceDir: string): null | Record<string, { url: string | null; files: string[] }> {
    if (!fs.existsSync(evidenceDir)) return null;

    let pageDirs: string[];
    try {
      pageDirs = fs
        .readdirSync(evidenceDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return null;
    }

    if (pageDirs.length === 0) return null;

    const index: Record<string, { url: string | null; files: string[] }> = {};
    for (const dirName of pageDirs) {
      const pageDir = path.join(evidenceDir, dirName);
      let files: string[];
      try {
        files = fs
          .readdirSync(pageDir, { withFileTypes: true })
          .filter((d) => d.isFile() && d.name !== '_meta.json')
          .map((d) => d.name)
          .sort();
      } catch {
        continue;
      }

      let url: string | null = null;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(pageDir, '_meta.json'), 'utf8')) as { url?: string };
        url = meta.url ?? null;
      } catch {
        // _meta.json missing or unreadable — index the files anyway
      }

      index[dirName] = { url, files };
    }

    return Object.keys(index).length > 0 ? index : null;
  }
}

export { ProgressManager };
