/**
 * Command-line Argument Parser
 * Centralized argument parsing to avoid duplication
 */

import type { ParsedArgs as BaseParsedArgs } from './types';

/** `--agentic` / `--no-agentic`; null defers to `.seoauditrc` (default on). */
export type ParsedArgs = BaseParsedArgs & { agentic: boolean | null };
import { isPresetName, parseCsvList, unknownPresetMessage } from './presets';
import { toSiteOrigin } from '../validators';
import * as os from 'os';
import { closestTerm } from './utils/closest-term';

/** Pages crawled at a time when neither the command line, the config file nor a preset says otherwise. */
export const DEFAULT_CONCURRENCY = 5;

export type CliFlagGroup =
  | 'Target'
  | 'Crawl'
  | 'Checks'
  | 'Reports'
  | 'AI passes and verification'
  | 'Content research'
  | 'Output and notifications'
  | 'Comparison'
  | 'Commands';

export interface CliFlag {
  /** The flag as typed, without its value: `--origin`, `--no-phase2`. */
  flag: string;
  /** Value hint shown after `=`, e.g. `<url>`; absent for a switch. */
  value?: string;
  /** The value may be left out (`--ci` alone means `--ci=70`). */
  optionalValue?: boolean;
  /** Short form, e.g. `-v`. */
  alias?: string;
  group: CliFlagGroup;
  /** One line for `--help`. */
  help: string;
}

/**
 * Every flag the CLI accepts. `--help` is generated from this table, and a flag that is not here
 * is rejected as unknown. A test checks that each flag `parseArgs` handles is listed here, in
 * `completions.sh` and in the README flag table.
 */
export const CLI_FLAGS: readonly CliFlag[] = [
  {
    flag: '--origin',
    value: '<url>',
    group: 'Target',
    help: 'Website to audit (required unless --sitemap, --page or --sites is used)',
  },
  {
    flag: '--page',
    value: '<url>',
    group: 'Target',
    help: 'Audit only this page; checks that need many pages are skipped',
  },
  {
    flag: '--sitemap',
    value: '<file>',
    group: 'Target',
    help: 'Local sitemap XML file (the origin comes from its URLs)',
  },
  {
    flag: '--sites',
    value: '<file>',
    group: 'Target',
    help: 'Batch audit: one site URL per line (20 pages each; --limit or --preset=quick change it)',
  },
  {
    flag: '--lead',
    group: 'Target',
    help: 'Lead scan of a prospect site: 25 page loads, passive, written to lead-results/',
  },
  { flag: '--passive', group: 'Target', help: 'Skip the site probes that go beyond reading published pages' },
  {
    flag: '--profile',
    value: '<standard|public>',
    group: 'Target',
    help: 'public: the platform public scan (no JS-secrets scan, no takeover check)',
  },
  { flag: '--proceed', group: 'Crawl', help: 'Resume the latest run of this site from its checkpoint' },
  {
    flag: '--preset',
    value: '<name>',
    group: 'Crawl',
    help: 'quick, standard, deep (crawl speed) or sales, marketing, seo, custom (report)',
  },
  { flag: '--sections', value: '<csv>', group: 'Crawl', help: 'Report sections for --preset=custom' },
  { flag: '--checks', value: '<csv>', group: 'Crawl', help: 'Finding groups for --preset=custom' },
  {
    flag: '--concurrency',
    value: '<n>',
    group: 'Crawl',
    help: 'Pages loaded at a time (1-20, default 5; a preset or the config may set it)',
  },
  {
    flag: '--limit',
    value: '<n>',
    group: 'Crawl',
    help: 'Load at most n sitemap pages (plus up to n pages found through links)',
  },
  { flag: '--max-pages', value: '<n>', group: 'Crawl', help: 'Page cap of a full audit (default 5000, 0 = no cap)' },
  {
    flag: '--exclude',
    value: '<regex>',
    group: 'Crawl',
    help: 'Leave out sitemap URLs matching this regex (repeatable)',
  },
  { flag: '--dry-run', group: 'Crawl', help: 'List the URLs that would be audited, then exit' },
  { flag: '--perf', group: 'Crawl', help: 'Measure Core Web Vitals and Lighthouse scores (throttled lab run)' },
  { flag: '--save-html', group: 'Crawl', help: 'Save an HTML snapshot of every page' },
  { flag: '--screenshots', group: 'Crawl', help: 'Save screenshots of every page' },
  { flag: '--heap-size', value: '<mb>', group: 'Crawl', help: 'Node.js heap size in MB (512-32768, default 8192)' },
  { flag: '--config', value: '<path>', group: 'Crawl', help: 'Config file to use instead of .seoauditrc (must exist)' },
  { flag: '--repo', value: '<path>', group: 'Crawl', help: 'Local git repo of the site, for source code checks' },
  { flag: '--visual', group: 'Checks', help: 'Run the visual (UI defect) checks' },
  { flag: '--no-visual', group: 'Checks', help: 'Do not run the visual checks (overrides visual: true in the config)' },
  { flag: '--agentic', group: 'Checks', help: 'Run the agentic browsing checks (on by default)' },
  { flag: '--no-agentic', group: 'Checks', help: 'Skip the agentic browsing checks' },
  { flag: '--evidence', group: 'Checks', help: 'Capture per-page evidence for sample pages (on by default)' },
  {
    flag: '--no-evidence',
    group: 'Checks',
    help: 'Skip the evidence capture (no screenshots, axe or PSI per sample page)',
  },
  { flag: '--evidence-cap', value: '<n>', group: 'Checks', help: 'Sample pages with evidence (1-100, default 10)' },
  { flag: '--phase2', group: 'Reports', help: 'Write the curated Phase 2 report (on by default)' },
  { flag: '--no-phase2', group: 'Reports', help: 'Skip the curated Phase 2 report (and with it --verify)' },
  { flag: '--pdf', group: 'Reports', help: 'Print PDFs of the Phase 2, 3 and 4 reports' },
  { flag: '--score', group: 'Reports', help: 'Show scores in the reports (default)' },
  { flag: '--no-score', group: 'Reports', help: 'Leave all scores out of the HTML and curated reports' },
  { flag: '--brand-logo', value: '<url>', group: 'Reports', help: 'Logo URL for the report header' },
  { flag: '--brand-name', value: '<name>', group: 'Reports', help: 'Brand name for the report header' },
  { flag: '--open', group: 'Reports', help: 'Open the HTML report in the browser when done' },
  {
    flag: '--llm',
    group: 'AI passes and verification',
    help: 'Run all optional LLM passes (narrative, findings, repo, revalidation)',
  },
  {
    flag: '--verify',
    group: 'AI passes and verification',
    help: 'Phase 3: re-check every finding and write audit-report.verified.*',
  },
  { flag: '--content-research', group: 'Content research', help: 'Phase 4: competitor content gap and content plan' },
  {
    flag: '--competitors',
    value: '<csv|file>',
    group: 'Content research',
    help: 'Competitor hosts for --content-research (else found with --llm)',
  },
  {
    flag: '--ci',
    value: '<threshold>',
    optionalValue: true,
    group: 'Output and notifications',
    help: 'Exit with code 3 when the score is below the threshold (default 70)',
  },
  { flag: '--json', group: 'Output and notifications', help: 'Print a machine-readable summary to stdout' },
  {
    flag: '--webhook',
    value: '<url>',
    group: 'Output and notifications',
    help: 'POST the summary JSON to this URL when done',
  },
  {
    flag: '--slack',
    value: '<url>',
    group: 'Output and notifications',
    help: 'Slack webhook URL for a notification when done',
  },
  {
    flag: '--watch',
    value: '<minutes>',
    optionalValue: true,
    group: 'Output and notifications',
    help: 'Re-audit at this interval (default 60)',
  },
  { flag: '--verbose', alias: '-v', group: 'Output and notifications', help: 'Log every URL' },
  { flag: '--compare', value: '<url>', group: 'Comparison', help: 'Compare the origin with this site, page by page' },
  { flag: '--compare-sitemap', value: '<file>', group: 'Comparison', help: 'Local sitemap XML of the comparison site' },
  { flag: '--init-config', group: 'Commands', help: 'Write a sample .seoauditrc and exit' },
  { flag: '--validate-config', group: 'Commands', help: 'Check the config file and exit' },
  { flag: '--generate-ci', group: 'Commands', help: 'Write a GitHub Actions workflow that audits --origin weekly' },
  { flag: '--version', alias: '-V', group: 'Commands', help: 'Print the version' },
  { flag: '--help', alias: '-h', group: 'Commands', help: 'Show this help' },
];

/** Flags that were removed; they still parse, with a warning that says what replaced them. */
const REMOVED_FLAGS: Readonly<Record<string, string>> = {
  '--llm-narrative': 'use --llm to enable all AI passes',
  '--llm-findings': 'use --llm to enable all AI passes',
  '--llm-repo': 'use --llm to enable all AI passes',
  '--llm-verify': 'use --llm to enable all AI passes',
};

/** `--flag=<value>` / `--flag` as shown in help, completions and the README. */
export function flagUsage(f: CliFlag): string {
  if (!f.value) return f.flag;
  return f.optionalValue ? `${f.flag}[=${f.value}]` : `${f.flag}=${f.value}`;
}

/**
 * The error for an argument no branch of `parseArgs` handled: a flag missing its value, an
 * unknown flag (with the nearest known one), or a stray word.
 */
function unknownArgumentError(arg: string): string {
  const name = arg.split('=')[0];
  const known = CLI_FLAGS.find((f) => f.flag === name || f.alias === name);
  if (known?.value && !arg.includes('=')) return `${name} needs a value: ${flagUsage(known)}.`;
  if (!arg.startsWith('-')) {
    return `Unexpected argument "${arg}". Options start with --, e.g. --origin=${arg}.`;
  }
  const hint = closestTerm(
    name,
    CLI_FLAGS.map((f) => f.flag),
  );
  return `Unknown option ${name}.${hint ? ` Did you mean ${hint}?` : ''} Run with --help for the list.`;
}

/**
 * The audit runs on a whole site, so a page URL (or a host without a scheme)
 * is reduced to the site's origin; a note says so when anything was dropped.
 */
function siteOriginOf(value: string, flag: string, warnings: string[]): string {
  const origin = toSiteOrigin(value);
  const typed = value.trim().replace(/\/+$/, '');
  if (origin !== value.trim() && origin !== typed && /^https?:\/\//.test(origin)) {
    warnings.push(`${flag}=${value.trim()} is not the site root — auditing ${origin}`);
  }
  return origin;
}

/** What `availableMemoryMB` and `calculateSafeConcurrency` read from the machine; tests pass their own. */
export interface SystemInfo {
  platform: NodeJS.Platform;
  /** `os.freemem()` in bytes. */
  freemem: number;
  /** `os.totalmem()` in bytes. */
  totalmem: number;
  /** `process.availableMemory()` in bytes, when this Node has it. */
  availableMemory?: number;
  /** Number of CPU cores. */
  cpus: number;
}

function currentSystemInfo(): SystemInfo {
  const proc = process as NodeJS.Process & { availableMemory?: () => number };
  return {
    platform: process.platform,
    freemem: os.freemem(),
    totalmem: os.totalmem(),
    availableMemory: typeof proc.availableMemory === 'function' ? proc.availableMemory() : undefined,
    cpus: os.cpus().length,
  };
}

/** Share of total memory the crawl may plan for on macOS. */
const DARWIN_MEMORY_SHARE = 0.5;
const MB = 1024 * 1024;
/** Below this much reported free memory a Mac is really short of memory, not just caching. */
const DARWIN_LOW_FREE_MB = 300;
/**
 * What a Mac under `DARWIN_LOW_FREE_MB` free plans for: the 512 MB reserve plus three pages (less
 * on a Mac whose half of total memory is smaller). The free figure there is unreliable, so the
 * crawl slows down rather than stopping; a run samples it once (`calculateSafeConcurrency`).
 */
const DARWIN_LOW_MEMORY_PLAN_MB = 1024;

function darwinLowOnMemory(info: SystemInfo): boolean {
  return info.platform === 'darwin' && info.freemem / MB < DARWIN_LOW_FREE_MB;
}

/**
 * Memory the crawl can plan for, in MB.
 * - macOS: half of total memory. `os.freemem()` (and `process.availableMemory()`) there count only
 *   "pages free", not the inactive, speculative and purgeable memory the system hands out on
 *   demand, so a Mac with 24 GB often reports 1 GB free. Under `DARWIN_LOW_FREE_MB` free the Mac may
 *   be under real pressure, and the crawl plans for `DARWIN_LOW_MEMORY_PLAN_MB` (or half of total
 *   memory, when that is less).
 * - Linux and others: `process.availableMemory()` when Node has it (it respects a container's
 *   memory limit), else `os.freemem()`.
 */
export function availableMemoryMB(info: SystemInfo = currentSystemInfo()): number {
  if (info.platform === 'darwin') {
    const shareMB = Math.floor((info.totalmem * DARWIN_MEMORY_SHARE) / MB);
    return darwinLowOnMemory(info) ? Math.min(DARWIN_LOW_MEMORY_PLAN_MB, shareMB) : shareMB;
  }
  const bytes = info.availableMemory !== undefined && info.availableMemory > 0 ? info.availableMemory : info.freemem;
  return Math.floor(bytes / MB);
}

/**
 * Calculate safe concurrency based on available system resources
 * Each browser context uses ~50-100MB of memory
 * @returns {object} { maxSafe: number, reason: string }
 */
let _runConcurrency: ReturnType<typeof planConcurrency> | undefined;

/**
 * Safe concurrency for this machine. Without `info` the machine is sampled once per process, so
 * every caller in one run (parseArgs, resolveConcurrency, the status line) sees the same cap and
 * the low-memory warning prints once.
 */
function calculateSafeConcurrency(info?: SystemInfo) {
  if (info) return planConcurrency(info, false);
  _runConcurrency ??= planConcurrency(currentSystemInfo(), true);
  return _runConcurrency;
}

function planConcurrency(info: SystemInfo, warn: boolean) {
  const MEMORY_PER_BROWSER_MB = 150; // Conservative estimate including overhead
  const MIN_FREE_MEMORY_MB = 512; // Keep at least 512MB free for system

  const freeMemoryMB = availableMemoryMB(info);
  const availableForBrowsers = Math.max(0, freeMemoryMB - MIN_FREE_MEMORY_MB);

  // Calculate max concurrent browsers based on available memory
  const memoryBasedMax = Math.floor(availableForBrowsers / MEMORY_PER_BROWSER_MB);

  // Also consider CPU cores (don't exceed 2x CPU cores)
  const cpuCores = info.cpus;
  const cpuBasedMax = cpuCores * 2;

  // Take the lower of the two limits
  const maxSafe = Math.max(1, Math.min(memoryBasedMax, cpuBasedMax, 20));

  let reason: string;
  if (darwinLowOnMemory(info)) {
    reason = `low free memory on macOS (${Math.floor(info.freemem / MB)}MB free, planning for ${freeMemoryMB}MB)`;
    if (warn) console.warn(`⚠️  macOS reports under ${DARWIN_LOW_FREE_MB}MB free memory: crawling at most ${maxSafe} pages at a time.`);
  } else if (memoryBasedMax < cpuBasedMax) {
    reason = `memory (${freeMemoryMB}MB available, ~${MEMORY_PER_BROWSER_MB}MB per browser)`;
  } else {
    reason = `CPU cores (${cpuCores} cores)`;
  }

  return { maxSafe, reason, freeMemoryMB, cpuCores };
}

/**
 * Parse command-line arguments
 * Supports: --origin=<url>, --compare=<url>, --proceed, --perf, --save-html, --concurrency=<number>, --heap-size=<mb>, --config=<path>, --init-config, --help, --open, --verbose
 * @param {string[]} args - Command-line arguments
 * @returns {object} Parsed arguments
 */
function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    origin: null as string | null,
    compare: null as string | null, // URL of comparison site for page-by-page comparison
    sitemap: null as string | null, // Path to local sitemap XML file
    compareSitemap: null as string | null, // Path to local sitemap XML file for comparison site
    proceed: false,
    perf: false,
    saveHtml: false, // Default to false (no HTML saving)
    screenshots: false, // Save viewport screenshots per page
    concurrency: DEFAULT_CONCURRENCY, // Set by --concurrency, else the config file or a preset (resolveConcurrency)
    concurrencyExplicit: false, // Track if user explicitly set concurrency
    heapSize: null, // Heap size in MB (default 8192, can override via NODE_HEAP_SIZE env)
    config: null, // Path to config file
    initConfig: false, // Generate sample config
    repo: null, // Path to local git repository for source code analysis
    exclude: [] as string[], // URL patterns to exclude from crawling
    limit: null, // Max pages to audit
    maxPages: null, // Total page cap of a full audit (null: default 5000; 0: no cap)
    dryRun: false, // Show what would be audited without crawling
    generateCi: false, // Generate GitHub Actions workflow
    validateConfig: false, // Validate config file and exit
    webhook: null, // URL to POST audit results to
    version: false, // Show version
    help: false, // Show help text
    open: false, // Auto-open HTML report in browser
    verbose: false, // Verbose output (per-URL logging)
    preset: null, // Audit preset: quick, standard, deep, sales, marketing, seo, custom
    sections: [] as string[], // --sections for --preset=custom
    checks: [] as string[], // --checks for --preset=custom
    sites: null, // File with list of URLs for batch audit
    slack: null, // Slack webhook URL for notifications
    watch: null, // Watch mode interval in minutes
    brandLogo: null, // Custom logo URL for report branding
    brandName: null, // Custom brand name for report
    ci: null, // CI mode: exit code 3 (EXIT_CODES.CI_FAILED) if score < threshold
    json: false, // Output JSON summary to stdout
    phase2: true, // Generate Phase 2 curated PDF report (--no-phase2 to skip)
    // The four LLM passes below are all enabled together by the single `--llm` flag.
    llmNarrative: false, // Rewrite per-section Analysis prose
    llmFindings: false, // Vision + signals pass for emergent functional/UX anomalies
    llmRepo: false, // Reason over the source repo (find more / confirm / fix) atop --repo
    llmVerify: false, // Revalidate findings + drop confirmed duplicates/false positives before the final report
    verify: false, // Phase 3 verification — re-check each finding's first example (live by default; crawl data with SEO_AUDIT_VERIFY_OFFLINE=1), emit a separate verified report
    visual: null as boolean | null, // --visual / --no-visual; null defers to `.seoauditrc` (default off)
    agentic: null,
    noScore: false, // When true, strip all scores (category projections + per-finding point chips) from the curated PDF report
    evidence: true, // Capture per-page evidence for representative URLs (--no-evidence to skip)
    evidenceCap: 10, // Max representative pages to capture (default 10)
    lead: false, // --lead: lead scan of a prospect site (small, passive, own results folder)
    page: null, // --page=<url>: audit only this one page
    passive: false, // --passive: skip the site probes that go beyond reading published pages
    pdf: false, // --pdf: print PDFs of the Phase 2/3/4 reports (off by default)
    profile: 'standard' as 'standard' | 'public', // --profile=public: no JS-secrets scan, no takeover check (platform public scans)
    contentResearch: false, // Phase 4 — competitive content research + content plan (opt-in)
    competitors: null, // Competitor URLs (CSV or file path); optional — LLM discovers when omitted
    warnings: [] as string[], // Collect validation warnings
    errors: [] as string[], // Fatal argument errors
  };

  let evidenceCapExplicit = false;
  for (const arg of args) {
    if (arg === '--lead') {
      parsed.lead = true;
    } else if (arg === '--passive') {
      parsed.passive = true;
    } else if (arg === '--pdf') {
      parsed.pdf = true;
    } else if (arg.startsWith('--profile=')) {
      const profile = arg.slice('--profile='.length).toLowerCase();
      if (profile === 'public' || profile === 'standard') parsed.profile = profile;
      else parsed.errors.push(`Unknown --profile value "${profile}". Use --profile=public or --profile=standard.`);
    } else if (arg === '--version' || arg === '-V') {
      parsed.version = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--open') {
      parsed.open = true;
    } else if (arg === '--verbose' || arg === '-v') {
      parsed.verbose = true;
    } else if (arg.startsWith('--preset=')) {
      const preset = arg.substring('--preset='.length).toLowerCase();
      if (isPresetName(preset)) {
        parsed.preset = preset;
      } else {
        parsed.errors.push(unknownPresetMessage(preset));
      }
    } else if (arg.startsWith('--sections=')) {
      parsed.sections = parseCsvList(arg.substring('--sections='.length));
    } else if (arg.startsWith('--checks=')) {
      parsed.checks = parseCsvList(arg.substring('--checks='.length));
    } else if (arg.startsWith('--ci=')) {
      const val = parseInt(arg.substring('--ci='.length), 10);
      parsed.ci = isNaN(val) ? 70 : Math.max(0, Math.min(100, val));
    } else if (arg === '--ci') {
      parsed.ci = 70; // Default threshold
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--no-phase2') {
      parsed.phase2 = false;
    } else if (arg === '--phase2') {
      parsed.phase2 = true;
    } else if (arg === '--verify') {
      parsed.verify = true;
    } else if (arg in REMOVED_FLAGS) {
      // Removed flags warn rather than silently no-op.
      parsed.warnings.push(`${arg} was removed — ${REMOVED_FLAGS[arg]}.`);
    } else if (arg === '--llm') {
      // Single flag for the whole AI pass set: section-narrative rewrite,
      // emergent-bug findings, source-repo reasoning (with --repo), and
      // finding-revalidation before the final report. (Phase 3 `--verify` is
      // separate — it is deterministic-first and runs offline without a key.)
      parsed.llmNarrative = true;
      parsed.llmFindings = true;
      parsed.llmRepo = true;
      parsed.llmVerify = true;
    } else if (arg === '--visual') {
      parsed.visual = true;
    } else if (arg === '--no-visual') {
      parsed.visual = false;
    } else if (arg === '--agentic') {
      parsed.agentic = true;
    } else if (arg === '--no-agentic') {
      parsed.agentic = false;
    } else if (arg === '--no-score') {
      parsed.noScore = true;
    } else if (arg === '--score') {
      parsed.noScore = false;
    } else if (arg === '--content-research') {
      parsed.contentResearch = true;
    } else if (arg.startsWith('--competitors=')) {
      const val = arg.substring('--competitors='.length).trim();
      parsed.competitors = val || null;
    } else if (arg === '--no-evidence') {
      parsed.evidence = false;
    } else if (arg === '--evidence') {
      parsed.evidence = true;
    } else if (arg.startsWith('--evidence-cap=')) {
      const val = parseInt(arg.substring('--evidence-cap='.length), 10);
      if (isNaN(val) || val < 1) {
        parsed.warnings.push(
          `Invalid --evidence-cap value "${arg.substring('--evidence-cap='.length)}" — must be a positive integer. Ignoring.`,
        );
      } else {
        parsed.evidenceCap = Math.min(val, 100); // safety ceiling
        evidenceCapExplicit = true;
      }
    } else if (arg.startsWith('--page=')) {
      const page = singlePageUrlOf(arg.substring('--page='.length));
      if (page) parsed.page = page;
      else parsed.errors.push(`--page=${arg.substring('--page='.length)} is not an http(s) page URL.`);
    } else if (arg.startsWith('--origin=')) {
      parsed.origin = siteOriginOf(arg.substring('--origin='.length), '--origin', parsed.warnings);
    } else if (arg.startsWith('--compare=')) {
      parsed.compare = siteOriginOf(arg.substring('--compare='.length), '--compare', parsed.warnings);
    } else if (arg.startsWith('--sitemap=')) {
      parsed.sitemap = arg.substring('--sitemap='.length);
    } else if (arg.startsWith('--compare-sitemap=')) {
      parsed.compareSitemap = arg.substring('--compare-sitemap='.length);
    } else if (arg === '--proceed') {
      parsed.proceed = true;
    } else if (arg === '--perf') {
      parsed.perf = true;
    } else if (arg === '--save-html') {
      parsed.saveHtml = true;
    } else if (arg === '--screenshots') {
      parsed.screenshots = true;
    } else if (arg.startsWith('--concurrency=')) {
      const rawValue = arg.substring('--concurrency='.length);
      const value = parseInt(rawValue, 10);
      if (isNaN(value)) {
        parsed.warnings.push(`Invalid concurrency value "${rawValue}" - must be a number. Ignoring.`);
      } else if (value < 1) {
        parsed.warnings.push(`Concurrency ${value} is too low - minimum is 1. Using 1.`);
        parsed.concurrency = 1;
        parsed.concurrencyExplicit = true;
      } else if (value > 20) {
        parsed.warnings.push(`Concurrency ${value} is too high - maximum is 20. Using 20.`);
        parsed.concurrency = 20;
        parsed.concurrencyExplicit = true;
      } else {
        // Validate against system resources
        const { maxSafe, reason, freeMemoryMB } = calculateSafeConcurrency();
        if (value > maxSafe) {
          parsed.warnings.push(
            `Concurrency ${value} exceeds safe limit of ${maxSafe} based on ${reason}. ` +
              `Using ${maxSafe} to prevent system instability. ` +
              `(Available memory: ${freeMemoryMB}MB)`,
          );
          parsed.concurrency = maxSafe;
        } else {
          parsed.concurrency = value;
        }
        parsed.concurrencyExplicit = true;
      }
    } else if (arg.startsWith('--heap-size=')) {
      const rawValue = arg.substring('--heap-size='.length);
      const value = parseInt(rawValue, 10);
      if (isNaN(value)) {
        parsed.warnings.push(`Invalid heap-size value "${rawValue}" - must be a number. Using default.`);
      } else if (value < 512) {
        parsed.warnings.push(`Heap size ${value}MB is too low - minimum is 512MB. Using 512MB.`);
        parsed.heapSize = 512;
      } else if (value > 32768) {
        parsed.warnings.push(`Heap size ${value}MB is too high - maximum is 32768MB. Using 32768MB.`);
        parsed.heapSize = 32768;
      } else {
        parsed.heapSize = value;
      }
    } else if (arg.startsWith('--config=')) {
      parsed.config = arg.substring('--config='.length);
    } else if (arg === '--init-config') {
      parsed.initConfig = true;
    } else if (arg.startsWith('--repo=')) {
      parsed.repo = arg.substring('--repo='.length);
    } else if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--generate-ci') {
      parsed.generateCi = true;
    } else if (arg === '--validate-config') {
      parsed.validateConfig = true;
    } else if (arg.startsWith('--webhook=')) {
      parsed.webhook = arg.substring('--webhook='.length);
    } else if (arg.startsWith('--sites=')) {
      parsed.sites = arg.substring('--sites='.length);
    } else if (arg.startsWith('--slack=')) {
      parsed.slack = arg.substring('--slack='.length);
    } else if (arg.startsWith('--watch=')) {
      const val = parseInt(arg.substring('--watch='.length), 10);
      parsed.watch = isNaN(val) ? 60 : Math.max(1, val);
    } else if (arg === '--watch') {
      parsed.watch = 60; // Default 60 minutes
    } else if (arg.startsWith('--brand-logo=')) {
      parsed.brandLogo = arg.substring('--brand-logo='.length);
    } else if (arg.startsWith('--brand-name=')) {
      parsed.brandName = arg.substring('--brand-name='.length);
    } else if (arg.startsWith('--exclude=')) {
      const pattern = arg.substring('--exclude='.length);
      if (pattern) parsed.exclude.push(pattern);
    } else if (arg.startsWith('--limit=')) {
      const rawValue = arg.substring('--limit='.length);
      const value = parseInt(rawValue, 10);
      if (isNaN(value) || value < 1) {
        parsed.warnings.push(`Invalid limit value "${rawValue}" - must be a positive number. Ignoring.`);
      } else {
        parsed.limit = value;
      }
    } else if (arg.startsWith('--max-pages=')) {
      const rawValue = arg.substring('--max-pages='.length);
      // Digits only: Number('') and Number(' ') are 0, which would silently remove the cap.
      const value = /^\d+$/.test(rawValue.trim()) ? Number(rawValue.trim()) : NaN;
      if (!Number.isInteger(value) || value < 0) {
        parsed.warnings.push(
          `Invalid --max-pages value "${rawValue}" - must be 0 (no cap) or a positive number. Ignoring.`,
        );
      } else {
        parsed.maxPages = value;
      }
    } else {
      parsed.errors.push(unknownArgumentError(arg));
    }
  }

  if (parsed.lead) applyLeadMode(parsed, { evidenceCapExplicit });
  if (parsed.page) applySinglePageMode(parsed);
  warnAboutNoOpFlags(parsed);
  return parsed;
}

/** Flags that would silently do nothing in this combination. */
function warnAboutNoOpFlags(parsed: ParsedArgs): void {
  if (parsed.verify && !parsed.phase2) {
    parsed.warnings.push('--verify checks the Phase 2 report, so it does not run with --no-phase2.');
  }
  if (parsed.dryRun && (parsed.compare || parsed.compareSitemap)) {
    parsed.warnings.push('--dry-run lists the URLs of one site; in comparison mode it is ignored.');
  }
  // --lead and --page already say they drop --content-research.
  if (parsed.competitors && !parsed.contentResearch && !parsed.lead && !parsed.page) {
    parsed.warnings.push('--competitors is used only by --content-research; it is ignored without it.');
  }
}

/**
 * The page URL `--page` audits: a scheme is added when missing, the `#fragment` is dropped
 * (it never reaches the server). Null when the value is not an http(s) URL.
 */
export function singlePageUrlOf(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/\//, '')}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * `--page=<url>`: audit that one page. The site is the page's origin; robots.txt and the sitemap
 * are read only to tell whether this page is blocked or listed. Nothing here applies without the flag.
 */
export function applySinglePageMode(parsed: ParsedArgs): void {
  const page = parsed.page;
  if (!page) return;
  const origin = toSiteOrigin(page);
  if (parsed.origin && parsed.origin !== origin) {
    parsed.errors.push(`--page=${page} is not on --origin=${parsed.origin}.`);
  }
  parsed.origin = origin;
  if (parsed.limit) {
    parsed.warnings.push('--page audits one page; --limit is ignored.');
    parsed.limit = null;
  }
  if (parsed.exclude.length) {
    parsed.warnings.push('--page audits one page; --exclude is ignored.');
    parsed.exclude = [];
  }
  if (parsed.contentResearch) {
    parsed.contentResearch = false;
    parsed.warnings.push('--page ignores --content-research (it compares whole sites).');
  }
  for (const [flag, value] of [
    ['--lead', parsed.lead],
    ['--compare', parsed.compare],
    ['--compare-sitemap', parsed.compareSitemap],
    ['--sites', parsed.sites],
    ['--sitemap', parsed.sitemap],
  ] as const) {
    if (value) parsed.errors.push(`--page cannot be combined with ${flag}.`);
  }
}

/** Lead-scan settings. The page cap is a ceiling: `--limit` can lower it, never raise it. */
export const LEAD_MODE = { pageCap: 25, concurrency: 3, evidenceCap: 5, resultsBase: 'lead-results' } as const;

/**
 * `--lead`: a scan of a site whose owner did not ask for it. Small (one total page cap), slow
 * (few pages at a time), passive (no probing), and kept apart from full audits (own results
 * folder, no curated report, no history entry). Nothing here applies without the flag.
 */
export function applyLeadMode(parsed: ParsedArgs, opts: { evidenceCapExplicit?: boolean } = {}): void {
  parsed.passive = true;
  parsed.limit = Math.min(parsed.limit ?? LEAD_MODE.pageCap, LEAD_MODE.pageCap);
  if (!parsed.concurrencyExplicit || parsed.concurrency > LEAD_MODE.concurrency) {
    parsed.concurrency = LEAD_MODE.concurrency;
  }
  parsed.visual ??= true;
  if (!opts.evidenceCapExplicit) parsed.evidenceCap = LEAD_MODE.evidenceCap;
  parsed.phase2 = false;

  const dropped: string[] = [];
  if (parsed.perf) {
    parsed.perf = false;
    dropped.push('--perf (a lead scan uses real-user data, not a throttled lab run on every page)');
  }
  if (parsed.verify) {
    parsed.verify = false;
    dropped.push('--verify');
  }
  if (parsed.llmNarrative || parsed.llmFindings || parsed.llmRepo || parsed.llmVerify) {
    parsed.llmNarrative = parsed.llmFindings = parsed.llmRepo = parsed.llmVerify = false;
    dropped.push('--llm');
  }
  if (parsed.contentResearch) {
    parsed.contentResearch = false;
    dropped.push('--content-research');
  }
  if (dropped.length) parsed.warnings.push(`--lead ignores ${dropped.join(', ')}.`);
  for (const [flag, value] of [
    ['--compare', parsed.compare],
    ['--sites', parsed.sites],
    ['--repo', parsed.repo],
    ['--sitemap', parsed.sitemap],
  ] as const) {
    if (value) parsed.errors.push(`--lead cannot be combined with ${flag}.`);
  }
}

/**
 * Pages crawled at a time. `--concurrency` wins, then a preset given on the command line, then
 * `crawl.concurrency` from the config file (only when the file sets it), then a preset from the
 * config file, then 5. Whatever the source, the value never exceeds what this machine's memory and
 * CPUs allow (`calculateSafeConcurrency`), and a lead scan never goes above its own cap.
 */
export function resolveConcurrency(
  args: Pick<ParsedArgs, 'concurrency' | 'concurrencyExplicit' | 'lead'>,
  sources: { preset?: number; presetFromCli?: boolean; config?: number | null; maxSafe?: number },
): number {
  let value: number;
  if (args.concurrencyExplicit) value = args.concurrency;
  else if (sources.presetFromCli && sources.preset !== undefined) value = sources.preset;
  else value = sources.config ?? sources.preset ?? DEFAULT_CONCURRENCY;
  value = Math.max(1, Math.min(value, sources.maxSafe ?? calculateSafeConcurrency().maxSafe));
  return args.lead ? Math.min(value, LEAD_MODE.concurrency) : value;
}

/** Child-process flags that carry `--lead` / `--passive` across a `start.ts` restart. */
export function leadChildArgs(args: Pick<ParsedArgs, 'lead' | 'passive'>): string[] {
  if (args.lead) return ['--lead'];
  return args.passive ? ['--passive'] : [];
}

export { parseArgs, calculateSafeConcurrency };

/** Child-process flags that carry an explicit `--visual` / `--no-visual` choice across a `start.ts` restart. */
export function visualChildArgs(visual: boolean | null | undefined): string[] {
  if (visual === true) return ['--visual'];
  if (visual === false) return ['--no-visual'];
  return [];
}

/** Child-process flags that carry an explicit `--agentic` / `--no-agentic` choice across a `start.ts` restart. */
export function agenticChildArgs(agentic: boolean | null | undefined): string[] {
  if (agentic === true) return ['--agentic'];
  if (agentic === false) return ['--no-agentic'];
  return [];
}

/** `--<name>=<value>` when the value is set; `0` counts as set only where `keepZero` says so. */
function valueFlag(name: string, value: string | number | null | undefined, keepZero = false): string[] {
  if (value === null || value === undefined || value === '') return [];
  if (value === 0 && !keepZero) return [];
  return [`--${name}=${value}`];
}

function switchFlag(flag: string, on: boolean | null | undefined): string[] {
  return on ? [flag] : [];
}

/**
 * The audit flags `start.ts` forwards to its child process (first run and `--proceed` restart).
 * Defaults are left out, so re-parsing the list gives back the same `ParsedArgs`.
 */
export function toChildArgs(parsed: ParsedArgs): string[] {
  const anyLlm = parsed.llmNarrative || parsed.llmFindings || parsed.llmRepo || parsed.llmVerify;
  return [
    ...valueFlag('origin', parsed.origin),
    ...valueFlag('page', parsed.page),
    ...valueFlag('sitemap', parsed.sitemap),
    ...valueFlag('compare-sitemap', parsed.compareSitemap),
    ...valueFlag('compare', parsed.compare),
    ...switchFlag('--proceed', parsed.proceed),
    ...switchFlag('--perf', parsed.perf),
    ...switchFlag('--save-html', parsed.saveHtml),
    ...switchFlag('--screenshots', parsed.screenshots),
    // Only a typed --concurrency: otherwise the child would take 5 as explicit and the preset or
    // config value would never apply (a lead scan's cap comes from --lead itself).
    ...valueFlag('concurrency', parsed.concurrencyExplicit ? parsed.concurrency : null),
    ...valueFlag('repo', parsed.repo),
    ...switchFlag('--open', parsed.open),
    ...switchFlag('--verbose', parsed.verbose),
    ...valueFlag('ci', parsed.ci, true),
    ...switchFlag('--json', parsed.json),
    ...(parsed.exclude ?? []).map((pattern) => `--exclude=${pattern}`),
    ...valueFlag('limit', parsed.limit),
    ...valueFlag('max-pages', parsed.maxPages, true),
    ...switchFlag('--dry-run', parsed.dryRun),
    ...valueFlag('preset', parsed.preset),
    ...valueFlag('sections', parsed.sections?.join(',')),
    ...valueFlag('checks', parsed.checks?.join(',')),
    ...valueFlag('webhook', parsed.webhook),
    ...switchFlag('--generate-ci', parsed.generateCi),
    ...switchFlag('--init-config', parsed.initConfig),
    ...switchFlag('--validate-config', parsed.validateConfig),
    ...valueFlag('sites', parsed.sites),
    ...valueFlag('slack', parsed.slack),
    ...valueFlag('brand-logo', parsed.brandLogo),
    ...valueFlag('brand-name', parsed.brandName),
    ...valueFlag('config', parsed.config),
    ...switchFlag('--no-phase2', parsed.phase2 === false),
    ...switchFlag('--llm', anyLlm),
    ...switchFlag('--verify', parsed.verify),
    ...switchFlag('--no-score', parsed.noScore),
    ...switchFlag('--pdf', parsed.pdf),
    ...switchFlag('--profile=public', parsed.profile === 'public'),
    ...leadChildArgs(parsed),
    ...visualChildArgs(parsed.visual),
    ...agenticChildArgs(parsed.agentic),
    ...switchFlag('--no-evidence', parsed.evidence === false),
    ...valueFlag('evidence-cap', parsed.evidenceCap === 10 ? null : parsed.evidenceCap),
    ...switchFlag('--content-research', parsed.contentResearch),
    ...valueFlag('competitors', parsed.competitors),
  ];
}
