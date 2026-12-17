/**
 * CLI Interactive Mode & Help
 * Provides interactive prompts when no args given, and help text display
 */

import * as readline from 'readline';
import { CLI_FLAGS, flagUsage, type CliFlag, type ParsedArgs } from './args-parser';

const HELP_COLUMN = 28;

/** A run that needs no site of its own: a `--sites` batch or a config command. */
export function isCommandRun(args: Pick<ParsedArgs, 'sites' | 'initConfig' | 'validateConfig'>): boolean {
  return Boolean(args.sites) || args.initConfig || args.validateConfig;
}

/**
 * Whether `start.ts` asks for the site interactively: only in a terminal, with no site and no
 * command given, and never when the arguments have errors (those are reported instead, so a
 * mistyped `--orign=…` gets its "did you mean" hint).
 */
export function asksInteractively(
  args: Pick<ParsedArgs, 'origin' | 'sitemap' | 'sites' | 'initConfig' | 'validateConfig' | 'errors'>,
  isTTY: boolean,
): boolean {
  return isTTY && args.errors.length === 0 && !args.origin && !args.sitemap && !isCommandRun(args);
}

/** The options part of `--help`, generated from `CLI_FLAGS` (one block per group, in table order). */
export function formatFlagHelp(): string {
  const groups = new Map<string, CliFlag[]>();
  for (const f of CLI_FLAGS) groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
  const lines: string[] = [];
  for (const [group, flags] of groups) {
    lines.push(`${group}:`);
    for (const f of flags) {
      const usage = `  ${flagUsage(f)}${f.alias ? `, ${f.alias}` : ''}`;
      lines.push(
        usage.length < HELP_COLUMN
          ? `${usage.padEnd(HELP_COLUMN)}${f.help}`
          : `${usage}\n${' '.repeat(HELP_COLUMN)}${f.help}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Print help text to stdout
 */
function printHelp() {
  const help = `
SEO Audit Tool - Comprehensive website SEO analysis

Usage:
  npx tsx start.ts --origin=<url> [OPTIONS]
  npx tsx start.ts --sitemap=<file> [OPTIONS]
  npx tsx start.ts --page=<url> [OPTIONS]

${formatFlagHelp()}
AI passes use ANTHROPIC_API_KEY, else the keyless claude CLI, and are skipped when neither works.

Exit codes: 0 done, 1 crashed (start.ts resumes it with --proceed), 2 bad arguments or config,
3 finished but the --ci score is below the threshold, 4 a --sites batch where a site failed,
130 interrupted (Ctrl-C; not restarted, resume by hand with --proceed).

Examples:
  npx tsx start.ts --origin=https://example.com
  npx tsx start.ts --origin=https://example.com --perf --open
  npx tsx start.ts --sitemap=./sitemap.xml --perf
  npx tsx start.ts --origin=https://example.com --repo=../my-website
  npx tsx start.ts --origin=https://example.com --preset=quick
  npx tsx start.ts --origin=https://staging.example.com --compare=https://www.example.com
  npx tsx start.ts --origin=https://example.com --watch=30
  npx tsx start.ts --sites=urls.txt --perf

Other commands:
  npx tsx generateCSV.ts <json-file>                  Export to CSV
  npx tsx historyManager.ts list <domain>             View audit history
  npx tsx generateComparison.ts <domain> <old> <new>  Compare audits
`;

  console.log(help);
}

/**
 * Prompt user for input interactively
 * @returns {Promise<object>} Parsed arguments from interactive input
 */
async function interactiveMode() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = (question: string): Promise<string> =>
    new Promise((resolve) => {
      rl.question(question, (answer) => resolve(answer.trim()));
    });

  console.log('\nSEO Audit Tool - Interactive Setup\n');

  const args: {
    origin: string | null;
    sitemap: string | null;
    compare: string | null;
    compareSitemap: string | null;
    proceed: boolean;
    perf: boolean;
    saveHtml: boolean;
    screenshots: boolean;
    concurrency: number;
    concurrencyExplicit: boolean;
    heapSize: number | null;
    config: string | null;
    initConfig: boolean;
    repo: string | null;
    exclude: string[];
    limit: number | null;
    dryRun: boolean;
    preset: string | null;
    help: boolean;
    open: boolean;
    verbose: boolean;
    warnings: string[];
  } = {
    origin: null,
    sitemap: null,
    compare: null,
    compareSitemap: null,
    proceed: false,
    perf: false,
    saveHtml: false,
    screenshots: false,
    concurrency: 5,
    concurrencyExplicit: false,
    heapSize: null,
    config: null,
    initConfig: false,
    repo: null,
    exclude: [],
    limit: null,
    dryRun: false,
    preset: null,
    help: false,
    open: false,
    verbose: false,
    warnings: [],
  };

  // URL or sitemap
  const url = await ask('Website URL (or path to sitemap.xml): ');
  if (!url) {
    rl.close();
    console.error('\nNo URL provided. Run with --help for usage information.');
    process.exit(1);
  }

  if (url.endsWith('.xml') || url.endsWith('.xml.gz')) {
    args.sitemap = url;
  } else {
    // Add protocol if missing
    args.origin = url.startsWith('http') ? url : `https://${url}`;
  }

  // Preset selection
  const presetAnswer = await ask(
    'Audit preset [1=quick ~2s/page, 2=standard ~4s/page, 3=deep ~6s/page, 4=sales, 5=marketing, 6=seo] (default: 2): ',
  );
  if (presetAnswer === '1') {
    args.preset = 'quick';
    args.concurrency = 10;
    args.concurrencyExplicit = true;
  } else if (presetAnswer === '3') {
    args.preset = 'deep';
    args.perf = true;
    args.concurrency = 3;
    args.concurrencyExplicit = true;
  } else if (presetAnswer === '4') {
    args.preset = 'sales';
    args.perf = true;
  } else if (presetAnswer === '5') {
    args.preset = 'marketing';
    args.perf = true;
  } else if (presetAnswer === '6') {
    args.preset = 'seo';
    args.perf = true;
  } else {
    args.preset = 'standard';
  }

  // Performance metrics (only ask if not already set by preset)
  if (!args.perf) {
    const perfAnswer = await ask('Enable performance metrics (Core Web Vitals)? (y/N): ');
    args.perf = perfAnswer.toLowerCase() === 'y';
  }

  // Page limit and concurrency use defaults (configurable via CLI args or .seoauditrc)

  // Screenshots
  const screenshotAnswer = await ask('Save page screenshots? (y/N): ');
  if (screenshotAnswer.toLowerCase() === 'y') {
    args.screenshots = true;
  }

  // Repo for source code analysis
  const repoAnswer = await ask('Path to source code repo for analysis (empty=skip): ');
  if (repoAnswer) {
    args.repo = repoAnswer;
  }

  // Always auto-open report
  args.open = true;

  rl.close();
  console.log('');

  return args;
}

/**
 * Print a colored summary banner to stderr
 * @param {number} score - Overall score
 * @param {string} grade - Letter grade
 * @param {string} domain - Domain name
 */
function printScoreBanner(score: number, grade: string, domain: string) {
  const GREEN = '\x1b[32m';
  const YELLOW = '\x1b[33m';
  const RED = '\x1b[31m';
  const BOLD = '\x1b[1m';
  const RESET = '\x1b[0m';

  const color = score >= 80 ? GREEN : score >= 60 ? YELLOW : RED;
  const emoji = score >= 90 ? '🏆' : score >= 70 ? '✅' : score >= 50 ? '⚠️' : '🚨';

  console.error('');
  console.error(`${BOLD}${emoji} ${domain}: ${color}${score}/100 (${grade})${RESET}`);
  console.error('');
}

export { printHelp, interactiveMode, printScoreBanner };
