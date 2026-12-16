#!/usr/bin/env node

import * as fs from 'fs';
import * as path from 'path';
import { loadDotEnv } from './lib/utils/load-env';
loadDotEnv(__dirname);

import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import * as zlib from 'zlib';
import type { ParsedArgs } from './lib/args-parser';
import { parseArgs, toChildArgs, LEAD_MODE } from './lib/args-parser';
import { validateURL, sanitizeDomainName } from './validators';
import { printHelp, interactiveMode, asksInteractively, isCommandRun } from './lib/cli-interactive';
import { FileManager } from './lib/storage/file-manager';
import { readCompressedJson } from './lib/utils';
import pkg from './package.json';
import { EXIT_CODES, shouldRestart } from './lib/exit-codes';

const MAX_RESTART_ATTEMPTS = 3;
/** Escalating delay before each restart attempt (index = restartCount). */
const RESTART_BACKOFF_MS = [2_000, 5_000, 10_000];
/** tsx loader resolved from this checkout, so a run folder elsewhere (the platform worker's work folder) still finds it. */
const TSX_LOADER_URL = pathToFileURL(
  path.join(path.dirname(require.resolve('tsx', { paths: [__dirname] })), 'loader.mjs'),
).href;

// Global error handlers for unhandled rejections and uncaught exceptions
process.on('unhandledRejection', (reason, promise) => {
  console.error('\n❌ Unhandled Promise Rejection:');
  console.error('Reason:', reason);
  console.error('Promise:', promise);
  process.exit(1);
});

process.on('uncaughtException', (error) => {
  console.error('\n❌ Uncaught Exception:');
  console.error('Error:', error.message);
  console.error('Stack:', error.stack);
  process.exit(1);
});

async function resolveArgs(restoredArgs?: ParsedArgs): Promise<ParsedArgs> {
  let args = restoredArgs ?? parseArgs(process.argv.slice(2));

  if (args.version) {
    console.log(`seo-audit v${pkg.version}`);
    process.exit(0);
  }

  if (args.help) {
    printHelp();
    process.exit(0);
  }

  // Argument errors first: a mistyped --origin must not start the interactive questions.
  exitOnArgErrors(args);

  // Interactive mode when no args provided
  if (!restoredArgs && asksInteractively(args, process.stdin.isTTY === true)) {
    // Answers on top of the parser's defaults, so every field (errors, warnings…) is set.
    args = { ...parseArgs([]), ...(await interactiveMode()) } as ParsedArgs;
  }
  return args;
}

/** Argument errors (an unknown flag, a bad --page URL…) and a missing --config file end the run with exit code 2. */
function exitOnArgErrors(args: ParsedArgs): void {
  if (args.errors.length > 0) {
    args.warnings.forEach((warning) => console.warn(`⚠️  ${warning}`));
    args.errors.forEach((error) => console.error(`❌ ${error}`));
    process.exit(EXIT_CODES.USAGE);
  }
  if (args.config && !fs.existsSync(args.config)) {
    console.error(`❌ Config file not found: ${args.config}`);
    process.exit(EXIT_CODES.USAGE);
  }
}

function exitOnInvalidURL(url: string, label: string): void {
  const validation = validateURL(url);
  if (!validation.valid) {
    console.error(`Error: Invalid ${label}"${url}"`);
    console.error(validation.error);
    process.exit(EXIT_CODES.USAGE);
  }
}

function validateArgs(args: ParsedArgs): void {
  const { origin, sitemap, compare } = args;

  // Stop here instead of spawning a child that would fail the same way. Otherwise the child prints the warnings.
  exitOnArgErrors(args);

  if (!origin && !sitemap && !isCommandRun(args)) {
    printHelp();
    process.exit(EXIT_CODES.USAGE);
  }

  if (origin) exitOnInvalidURL(origin, 'URL ');

  if (sitemap && !fs.existsSync(sitemap)) {
    console.error(`Error: Sitemap file not found: "${sitemap}"`);
    process.exit(EXIT_CODES.USAGE);
  }

  if (compare) exitOnInvalidURL(compare, 'compare URL ');
}

function buildChildArgs(args: ParsedArgs): string[] {
  // --max-old-space-size raises the heap limit for large sites; --expose-gc allows manual gc() hints
  const heapSize = process.env.NODE_HEAP_SIZE ?? args.heapSize ?? 8192;
  return [
    `--max-old-space-size=${heapSize}`,
    '--expose-gc',
    `--import=${TSX_LOADER_URL}`,
    path.join(__dirname, 'robots.ts'),
    ...toChildArgs(args),
  ];
}

/** Best effort: print how far the crashed run got, from its latest manifest. */
function printCrashProgress(args: ParsedArgs): void {
  try {
    const domain = args.origin ? sanitizeDomainName(args.origin) : args.sitemap ? 'sitemap' : 'unknown';
    const latestRun = FileManager.findLatestRun(domain, args.lead ? LEAD_MODE.resultsBase : undefined);
    if (!latestRun) return;
    const manifestPath = path.join(latestRun, 'manifest.json.gz');
    if (!fs.existsSync(manifestPath)) return;
    const data = readCompressedJson<{
      pageData?: { processedPages?: unknown[]; pages?: Record<string, unknown> };
      sitemaps?: { total?: number };
    }>(manifestPath);
    const processed = data.pageData?.processedPages?.length ?? Object.keys(data.pageData?.pages ?? {}).length;
    const total = data.sitemaps?.total ?? 0;
    if (total > 0) {
      const pct = ((processed / total) * 100).toFixed(1);
      console.log(`   Progress before crash: ${processed}/${total} pages (${pct}%)`);
    }
  } catch {
    /* ignore - best effort */
  }
}

async function restartAfterCrash(args: ParsedArgs, code: number | null, restartCount: number): Promise<void> {
  console.log('\n⚠️  Process crashed or interrupted (exit code: ' + code + ')');
  printCrashProgress(args);

  if (restartCount >= MAX_RESTART_ATTEMPTS) {
    console.error(`\n❌ Maximum restart attempts (${MAX_RESTART_ATTEMPTS}) reached. Giving up.`);
    console.error('Please check the logs above for errors and try again manually.');
    throw new Error(`Maximum restart attempts (${MAX_RESTART_ATTEMPTS}) reached`);
  }

  // Escalating backoff between restarts so a deterministic fast crash
  // (e.g. a corrupt manifest) doesn't burn all attempts in milliseconds.
  const backoffMs = RESTART_BACKOFF_MS[Math.min(restartCount, RESTART_BACKOFF_MS.length - 1)];
  console.log(
    `🔄 Restarting with --proceed to resume from saved progress (attempt ${restartCount + 1}/${MAX_RESTART_ATTEMPTS}) after ${backoffMs / 1000}s...\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, backoffMs));

  await audit({ ...args, proceed: true }, restartCount + 1);
}

async function audit(restoredArgs?: ParsedArgs, restartCount: number = 0) {
  try {
    const args = await resolveArgs(restoredArgs);
    validateArgs(args);

    const child = spawn('node', buildChildArgs(args), {
      stdio: 'inherit',
    });

    child.on('error', (error) => {
      console.error('\n❌ Failed to start child process:', error.message);
      process.exit(EXIT_CODES.CRASH);
    });

    child.on('exit', async (code) => {
      if (shouldRestart(code, args)) {
        await restartAfterCrash(args, code, restartCount);
      } else if (code === EXIT_CODES.OK) {
        console.log('\n✅ Audit completed successfully (exit code: 0)');
      } else {
        // Bad arguments, a failed --ci gate or a --sites batch: running again would end the same way
        // (a batch has no checkpoint, so a restart would audit every site again).
        process.exitCode = code ?? EXIT_CODES.CRASH;
      }
    });
  } catch (error: unknown) {
    console.error('Error:', (error as Error).message);
    process.exit(1);
  }
}

// Check for watch mode
const watchArgs = parseArgs(process.argv.slice(2));
if (watchArgs.watch) {
  const intervalMin = watchArgs.watch;
  console.log(`\nWatch mode: re-auditing every ${intervalMin} minute(s). Press Ctrl+C to stop.\n`);

  void (async function watchLoop() {
    while (true) {
      try {
        await audit();
      } catch (err: unknown) {
        console.error(`\n⚠️ Audit failed: ${(err as Error).message}. Will retry next cycle.`);
      }
      console.log(`\nNext audit in ${intervalMin} minute(s)...`);
      await new Promise((r) => setTimeout(r, intervalMin * 60 * 1000));
    }
  })();
} else {
  void audit().catch((err: unknown) => {
    console.error('Audit failed:', (err as Error).message ?? err);
    process.exit(1);
  });
}
