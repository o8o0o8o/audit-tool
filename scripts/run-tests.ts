/**
 * Runs the test files after tests/global-setup.ts and tears its Postgres down after them, on any Node with `node --test`.
 *   npx tsx scripts/run-tests.ts [--node-test-flag=value …] [file or glob …]   (default: 'tests/**\/*.test.ts')
 * Arguments starting with `-` go to `tsx --test` as they are, so a flag's value must be joined with `=`.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { globalSetup, globalTeardown } from '../tests/global-setup';

const DEFAULT_PATTERN = 'tests/**/*.test.ts';

function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split(/(\*\*\/|\*)/)
    .map((part) => (part === '**/' ? '(?:.*/)?' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`);
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(full);
    return [full];
  });
}

// Node before 21 has no glob support in `node --test`, so the patterns are expanded here on every version.
export function expandPatterns(patterns: string[]): string[] {
  return patterns.flatMap((given) => {
    const pattern = path.posix.normalize(given);
    const firstWild = pattern.indexOf('*');
    if (firstWild === -1) {
      if (!existsSync(pattern)) throw new Error(`no test files match ${pattern}`);
      return [pattern];
    }
    const root = path.posix.dirname(pattern.slice(0, firstWild + 1));
    const re = globToRegExp(pattern);
    let files: string[];
    try {
      files = walk(root).filter((file) => re.test(file));
    } catch {
      files = [];
    }
    if (files.length === 0) throw new Error(`no test files match ${pattern}`);
    return files.sort();
  });
}

export function splitArgs(argv: string[]): { flags: string[]; patterns: string[] } {
  const flags = argv.filter((arg) => arg.startsWith('-'));
  const patterns = argv.filter((arg) => !arg.startsWith('-'));
  return { flags, patterns: patterns.length > 0 ? patterns : [DEFAULT_PATTERN] };
}

export function buildChildArgs(flags: string[], files: string[]): string[] {
  return [require.resolve('tsx/cli'), '--test', ...flags, ...files];
}

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

function runChild(flags: string[], files: string[], onSignal: (handler: (signal: NodeJS.Signals) => void) => void): Promise<number> {
  const child = spawn(process.execPath, buildChildArgs(flags, files), { stdio: 'inherit' });
  onSignal((signal) => child.kill(signal));
  return new Promise((resolve) => {
    child.once('error', (err) => {
      console.error(`could not start the test runner: ${err.message}`);
      resolve(1);
    });
    child.once('exit', (code, signal) => resolve(signal ? 128 + constants.signals[signal] : (code ?? 1)));
  });
}

async function main(): Promise<void> {
  const { flags, patterns } = splitArgs(process.argv.slice(2));
  let files: string[];
  try {
    files = expandPatterns(patterns);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  // Handlers go on before setup so a signal during initdb still tears the cluster down; the cluster stays up until the child exits.
  let received: NodeJS.Signals | undefined;
  let handle = (signal: NodeJS.Signals): void => {
    received ??= signal;
  };
  const listener = (signal: NodeJS.Signals): void => handle(signal);
  for (const signal of FORWARDED_SIGNALS) process.on(signal, listener);
  let code: number;
  try {
    try {
      await globalSetup();
    } catch (err) {
      console.log(
        `throwaway Postgres not started: ${(err as Error).message}; tests/platform/prospect-domain-lock.test.ts will fail, set DATABASE_URL_TEST to a Postgres to run it`,
      );
    }
    code = received
      ? 128 + constants.signals[received]
      : await runChild(flags, files, (handler) => {
          handle = handler;
        });
  } finally {
    globalTeardown();
    for (const signal of FORWARDED_SIGNALS) process.off(signal, listener);
  }
  process.exit(code);
}

if (require.main === module) void main();
