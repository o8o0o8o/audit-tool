import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type LaunchOptions } from 'playwright';

/** The browser the environment supplies, when Playwright's own cannot start here. */
export const suppliedBrowserPath = (): string | undefined =>
  process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || undefined;

const playwrightLaunch = chromium.launch.bind(chromium);

export const ACCEPTED_OPTIONS = new Set([
  'args',
  'headless',
  'executablePath',
  'handleSIGINT',
  'handleSIGTERM',
  'handleSIGHUP',
  'timeout',
  'env',
  'ignoreDefaultArgs',
  'chromiumSandbox',
  'slowMo',
]);
const DEFAULT_ARGS = ['--no-first-run', '--no-default-browser-check'];

function suppliedArgs(options: LaunchOptions, profile: string): string[] {
  const { ignoreDefaultArgs } = options;
  const defaults =
    ignoreDefaultArgs === true
      ? []
      : DEFAULT_ARGS.filter((arg) => !(Array.isArray(ignoreDefaultArgs) && ignoreDefaultArgs.includes(arg)));
  return [
    '--headless',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    ...defaults,
    ...(options.chromiumSandbox ? [] : ['--no-sandbox']),
    ...(options.args ?? []),
    'about:blank',
  ];
}

/**
 * Starts the supplied browser on a debugging port and joins it over CDP: a supplied path may be a
 * wrapper that does not pass Playwright's debugging pipe through. Each call is its own browser,
 * killed with its profile removed on close.
 */
export async function launchSupplied(bin: string, options: LaunchOptions = {}): Promise<Browser> {
  const refused = Object.keys(options).filter((key) => !ACCEPTED_OPTIONS.has(key));
  if (refused.length > 0) throw new Error(`supplied browser cannot apply ${refused.join(', ')}`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'test-browser-'));
  const env = options.env ? Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, String(v)])) : process.env;
  const proc = spawn(bin, suppliedArgs(options, profile), { env, stdio: ['ignore', 'ignore', 'pipe'] });
  // Lets scripts/check-test-browser-leftovers.ts prove each started browser is gone without ps.
  const pidLog = process.env.TEST_BROWSER_PID_LOG;
  if (pidLog && proc.pid) fs.appendFileSync(pidLog, `${proc.pid} ${profile}\n`);
  const killOnExit = () => proc.kill('SIGKILL');
  process.on('exit', killOnExit);
  const exited = new Promise<void>((resolve) => proc.once('close', () => resolve()));
  const cleanUp = async () => {
    process.off('exit', killOnExit);
    proc.kill('SIGKILL');
    await exited;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  };
  const timeoutMs = options.timeout ?? 30_000;
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let err = '';
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        proc.stderr.off('data', onData);
        proc.off('error', onError);
        proc.off('exit', onExit);
        finish();
      };
      const onData = (chunk: Buffer) => {
        err += chunk.toString();
        const m = err.match(/DevTools listening on (ws:\S+)/);
        if (m) {
          // Chrome blocks once the unread stderr pipe fills.
          proc.stderr.resume();
          settle(() => resolve(m[1]));
        }
      };
      const onError = (error: Error) => settle(() => reject(error));
      const onExit = (code: number | null) => settle(() => reject(new Error(`browser exited (${code}): ${err}`)));
      const timer = setTimeout(
        () => settle(() => reject(new Error(`browser did not start in ${timeoutMs} ms: ${err}`))),
        timeoutMs,
      );
      proc.stderr.on('data', onData);
      proc.on('error', onError);
      proc.on('exit', onExit);
    });
    const browser = await chromium.connectOverCDP(endpoint, { timeout: timeoutMs });
    const close = browser.close.bind(browser);
    browser.close = async (closeOptions) => {
      try {
        await close(closeOptions);
      } finally {
        await cleanUp();
      }
    };
    return browser;
  } catch (error) {
    await cleanUp();
    throw error;
  }
}

/** A browser for a test: the supplied one when there is one, Playwright's otherwise. */
export function startTestBrowser(options?: LaunchOptions): Promise<Browser> {
  const bin = suppliedBrowserPath();
  return bin ? launchSupplied(bin, options) : playwrightLaunch(options);
}

/** Makes every `chromium.launch` in this process, the code under test's included, use the supplied browser. */
export function useSuppliedBrowser(): void {
  if (suppliedBrowserPath()) chromium.launch = startTestBrowser;
}
