/**
 * Command-line options reach every kind of run, typos are refused, and `start.ts` restarts only
 * after a crash.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLI_FLAGS,
  LEAD_MODE,
  availableMemoryMB,
  calculateSafeConcurrency,
  flagUsage,
  parseArgs,
  resolveConcurrency,
} from '../lib/args-parser';
import {
  applyConfigToConstants,
  auditRunOptions,
  batchSiteOptions,
  comparisonSiteOptions,
  loadConfigSources,
  urlSelectedByConfig,
} from '../lib/config-loader';
import { EXIT_CODES, shouldRestart, sitesBatchExitCode } from '../lib/exit-codes';
import { asksInteractively, formatFlagHelp } from '../lib/cli-interactive';
import { generateWorkflow } from '../lib/utils/github-actions-generator';
import { estimateMinutes, normalizeRunOptions, toCliArgs } from '../lib/model/run-options';
import { toCliArgs as webToCliArgs } from '../web/lib/audit-options';
import { suppliedBrowserPath } from './helpers/browser';

const ROOT = path.join(__dirname, '..');
const ORIGIN = '--origin=https://x.test';
/** tsx loader by absolute URL, so a CLI run from a temp folder still finds it. */
const TSX = pathToFileURL(path.join(path.dirname(require.resolve('tsx')), 'loader.mjs')).href;
const cliArgv = (script: string, args: string[]) => ['--import', TSX, path.join(ROOT, script), ...args];
/**
 * Spawned runs that open a browser use the supplied one too. NODE_OPTIONS imports run before the command
 * line's tsx loader, so this preload registers tsx's require hook itself before loading the helper.
 */
const SUPPLIED_BROWSER_PRELOAD = `data:text/javascript,${encodeURIComponent(
  `import { createRequire } from 'node:module';
   const require = createRequire(${JSON.stringify(path.join(__dirname, 'helpers', 'browser.ts'))});
   require('tsx/cjs');
   require('./browser.ts').useSuppliedBrowser();`,
)}`;
const childEnv = () => ({
  ...process.env,
  NODE_OPTIONS: suppliedBrowserPath() ? `--import=${SUPPLIED_BROWSER_PRELOAD}` : '',
});
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cli-options-'));

/** Runs a CLI entry point with tsx; returns its exit code and output. */
function runCli(script: string, args: string[], cwd = ROOT): { code: number | null; out: string } {
  const res = spawnSync(process.execPath, cliArgv(script, args), {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: childEnv(),
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

/** Like runCli, without blocking the event loop (a test server in this process must answer). */
function runCliAsync(script: string, args: string[], cwd: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, cliArgv(script, args), { cwd, env: childEnv() });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 240_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

void describe('argument errors stop every kind of run', () => {
  void it('robots.ts refuses --lead --sites before the batch starts', () => {
    const { code, out } = runCli('robots.ts', ['--lead', '--sites=does-not-exist.txt']);
    assert.equal(code, EXIT_CODES.USAGE);
    assert.match(out, /--lead cannot be combined with --sites/);
    assert.doesNotMatch(out, /File not found/);
  });

  void it('robots.ts refuses an unknown flag with exit code 2', () => {
    const { code, out } = runCli('robots.ts', [ORIGIN, '--pasive']);
    assert.equal(code, EXIT_CODES.USAGE);
    assert.match(out, /Unknown option --pasive\. Did you mean --passive\?/);
  });

  void it('start.ts stops on an argument error and does not restart', () => {
    const { code, out } = runCli('start.ts', [ORIGIN, '--profile=publik']);
    assert.equal(code, EXIT_CODES.USAGE);
    assert.match(out, /Unknown --profile value "publik"/);
    assert.doesNotMatch(out, /Restarting/);
  });

  void it('a --config file that does not exist is a config error (exit 2), not a run on defaults', () => {
    for (const script of ['robots.ts', 'start.ts']) {
      const { code, out } = runCli(script, ['--validate-config', '--config=does-not-exist.json']);
      assert.equal(code, EXIT_CODES.USAGE, script);
      assert.match(out, /Config file not found: does-not-exist\.json/, script);
    }
  });

  void it('a mistyped flag in a terminal is reported, not answered with the interactive questions', () => {
    assert.equal(asksInteractively(parseArgs(['--orign=https://x.test']), true), false);
    assert.equal(asksInteractively(parseArgs(['--pasive']), true), false);
    assert.equal(asksInteractively(parseArgs([]), true), true);
    assert.equal(asksInteractively(parseArgs([]), false), false);
    assert.equal(asksInteractively(parseArgs(['--init-config']), true), false);
  });
});

void describe('start.ts runs the config commands', () => {
  void it('--init-config writes .seoauditrc in the working folder, and refuses to overwrite it', () => {
    const dir = tempDir();
    try {
      const first = runCli('start.ts', ['--init-config'], dir);
      assert.equal(first.code, EXIT_CODES.OK, first.out);
      assert.ok(fs.existsSync(path.join(dir, '.seoauditrc')));
      const again = runCli('start.ts', ['--init-config'], dir);
      assert.equal(again.code, EXIT_CODES.USAGE);
      assert.match(again.out, /already exists/);
      assert.doesNotMatch(again.out, /Restarting/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

void describe('a finished audit that fails --ci', () => {
  void it('exits 3 through start.ts without a restart, with the --config file used by the crawler', async () => {
    const userAgents: string[] = [];
    const html =
      '<!doctype html><html lang="en"><head><title>CLI options fixture page title</title></head>' +
      '<body><h1>Fixture</h1><p>Some text.</p></body></html>';
    const server = http.createServer((req, res) => {
      userAgents.push(String(req.headers['user-agent'] ?? ''));
      if (req.url === '/' || req.url === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(html);
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      }
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const { port } = server.address() as AddressInfo;
    const dir = tempDir();
    try {
      const rc = path.join(dir, 'audit.json');
      fs.writeFileSync(rc, JSON.stringify({ crawl: { userAgent: 'CliOptionsTest/1.0' } }));
      const { code, out } = await runCliAsync(
        'start.ts',
        [
          `--origin=http://127.0.0.1:${port}`,
          '--ci=101',
          `--config=${rc}`,
          '--no-phase2',
          '--no-evidence',
          '--no-agentic',
          '--limit=1',
        ],
        dir,
      );
      assert.equal(code, EXIT_CODES.CI_FAILED, out.slice(-2000));
      assert.match(out, /CI check failed/);
      assert.doesNotMatch(out, /Restarting/);
      // The crawler loaded the page with the user agent from --config, not from a .seoauditrc in cwd.
      assert.ok(
        userAgents.some((ua) => ua.includes('CliOptionsTest/1.0')),
        userAgents.join(' | '),
      );
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

void describe('one option builder for single, batch and comparison runs', () => {
  const config = { apiKeys: { crux: 'k' }, visual: true };

  void it('carries --passive, --profile=public and the config', () => {
    const opts = auditRunOptions(parseArgs([ORIGIN, '--passive', '--profile=public']), config);
    assert.equal(opts.passive, true);
    assert.equal(opts.publicProfile, true);
    assert.equal(opts.cruxApiKey, 'k');
    assert.equal(opts.visual, true);
    assert.equal(opts.config, config);
    assert.equal(opts.resultsBase, undefined);
  });

  void it('sends a lead scan to lead-results/ and keeps it passive', () => {
    const opts = auditRunOptions(parseArgs([ORIGIN, '--lead']), {});
    assert.equal(opts.lead, true);
    assert.equal(opts.passive, true);
    assert.equal(opts.resultsBase, LEAD_MODE.resultsBase);
  });

  void it('a --sites batch gets the same options, 20 pages per site and no report opened', () => {
    const args = parseArgs(['--sites=sites.txt', '--passive', '--profile=public', '--open', '--no-agentic']);
    const opts = batchSiteOptions(args, config);
    assert.equal(opts.passive, true);
    assert.equal(opts.publicProfile, true);
    assert.equal(opts.agentic, false);
    assert.equal(opts.limit, 20);
    assert.equal(opts.open, false);
    assert.equal(batchSiteOptions(parseArgs(['--sites=s.txt', '--limit=7']), {}).limit, 7);
  });

  void it('comparison sites get the same options, but never a dry run', () => {
    const args = parseArgs([ORIGIN, '--compare=https://y.test', '--passive', '--dry-run']);
    const opts = comparisonSiteOptions(args, {});
    assert.equal(opts.passive, true);
    assert.equal(opts.dryRun, false);
    assert.ok(args.warnings.some((w) => w.includes('--dry-run')));
  });
});

void describe('concurrency', () => {
  const args = (flags: string[]) => parseArgs([ORIGIN, ...flags]);

  const maxSafe = 20;

  void it('a typed --concurrency wins over everything', () => {
    const typed = { concurrency: 2, concurrencyExplicit: true, lead: false };
    assert.equal(resolveConcurrency(typed, { preset: 10, presetFromCli: true, config: 8, maxSafe }), 2);
  });

  void it('a preset on the command line beats the config file', () => {
    assert.equal(
      resolveConcurrency(args(['--preset=quick']), { preset: 10, presetFromCli: true, config: 8, maxSafe }),
      10,
    );
  });

  void it('the config file value beats a preset from the config file, and the default', () => {
    assert.equal(resolveConcurrency(args([]), { preset: 3, presetFromCli: false, config: 8, maxSafe }), 8);
    assert.equal(resolveConcurrency(args([]), { preset: 3, presetFromCli: false, maxSafe }), 3);
    assert.equal(resolveConcurrency(args([]), { maxSafe }), 5);
  });

  void it('every source is capped by what the machine allows', () => {
    assert.equal(resolveConcurrency(args([]), { preset: 10, presetFromCli: true, maxSafe: 8 }), 8);
    assert.equal(resolveConcurrency(args([]), { config: 12, maxSafe: 8 }), 8);
    assert.equal(resolveConcurrency(args([]), { maxSafe: 3 }), 3);
    assert.equal(resolveConcurrency({ concurrency: 12, concurrencyExplicit: true, lead: false }, { maxSafe: 8 }), 8);
  });

  const GB = 1024 ** 3;

  void it('macOS plans for half of total memory, not the small "pages free" figure', () => {
    // A 24 GB Mac where freemem() reports 1 GB free.
    const mac = { platform: 'darwin' as const, freemem: 1 * GB, totalmem: 24 * GB, availableMemory: 1 * GB, cpus: 10 };
    assert.equal(availableMemoryMB(mac), 12 * 1024);
    assert.equal(calculateSafeConcurrency(mac).maxSafe, 20);
    // A 16 GB, 8-core Mac keeps at least the default 5.
    const small = { platform: 'darwin' as const, freemem: 0.5 * GB, totalmem: 16 * GB, cpus: 8 };
    assert.ok(calculateSafeConcurrency(small).maxSafe >= 5);
    assert.equal(resolveConcurrency(args([]), { maxSafe: calculateSafeConcurrency(small).maxSafe }), 5);
  });

  void it('Linux uses the memory available to the process, which respects a container limit', () => {
    const host = { platform: 'linux' as const, freemem: 30 * GB, totalmem: 64 * GB, cpus: 4 };
    assert.equal(availableMemoryMB(host), 30 * 1024);
    // A container limited to 1 GB on a host with 30 GB free.
    const container = { ...host, availableMemory: 1 * GB };
    assert.equal(availableMemoryMB(container), 1024);
    assert.equal(calculateSafeConcurrency(container).maxSafe, 3); // (1024 - 512) / 150
    // Without process.availableMemory(), freemem() is used.
    assert.equal(calculateSafeConcurrency(host).maxSafe, 8); // 2 x 4 cores
  });

  void it('a lead scan never goes above its cap', () => {
    assert.equal(resolveConcurrency(args(['--lead']), { preset: 10, presetFromCli: true, config: 8, maxSafe }), 3);
    assert.equal(resolveConcurrency(args(['--lead']), { config: 2, maxSafe }), 2);
    assert.equal(resolveConcurrency({ concurrency: 10, concurrencyExplicit: true, lead: true }, { maxSafe }), 3);
  });

  void it('the platform estimate uses the speed a preset really runs at', () => {
    const base = normalizeRunOptions('full', { limit: 100 });
    const quick = normalizeRunOptions('full', { limit: 100, preset: 'quick' });
    const deep = normalizeRunOptions('full', { limit: 100, preset: 'deep' });
    assert.ok(estimateMinutes('full', quick) < estimateMinutes('full', base));
    assert.ok(estimateMinutes('full', deep) > estimateMinutes('full', base));
    // A typed concurrency still wins over the preset's.
    const quickAt5 = normalizeRunOptions('full', { limit: 100, preset: 'quick', concurrency: 5 });
    assert.equal(estimateMinutes('full', quickAt5), estimateMinutes('full', base));
  });

  void it('the config default of 5 does not count as set by the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-options-'));
    const rc = path.join(dir, 'rc.json');
    fs.writeFileSync(rc, JSON.stringify({ visual: true }));
    const { config, file } = loadConfigSources(rc);
    assert.equal(config.crawl?.concurrency, 5);
    assert.equal(file.crawl?.concurrency, undefined);
    fs.writeFileSync(rc, JSON.stringify({ crawl: { concurrency: 8 } }));
    assert.equal(loadConfigSources(rc).file.crawl?.concurrency, 8);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

void describe('argument checks', () => {
  void it('--max-pages with no number keeps the default cap', () => {
    for (const value of ['', ' ', 'abc', '-1', '1.5']) {
      const parsed = parseArgs([ORIGIN, `--max-pages=${value}`]);
      assert.equal(parsed.maxPages, null, value);
      assert.ok(
        parsed.warnings.some((w) => w.includes('--max-pages')),
        value,
      );
    }
    assert.equal(parseArgs([ORIGIN, '--max-pages=0']).maxPages, 0);
    assert.equal(parseArgs([ORIGIN, '--max-pages=800']).maxPages, 800);
  });

  void it('refuses unknown flags with a hint, value flags without a value, and stray words', () => {
    assert.deepEqual(parseArgs([ORIGIN, '--pasive']).errors, [
      'Unknown option --pasive. Did you mean --passive? Run with --help for the list.',
    ]);
    assert.match(parseArgs([ORIGIN, '--concurency=3']).errors[0], /Did you mean --concurrency\?/);
    assert.match(parseArgs([ORIGIN, '--zzzzzzzz']).errors[0], /^Unknown option --zzzzzzzz\. Run with/);
    assert.match(parseArgs(['--origin']).errors[0], /--origin needs a value: --origin=<url>/);
    assert.match(parseArgs(['example.com']).errors[0], /Unexpected argument "example\.com"/);
    assert.match(parseArgs([ORIGIN, '-x']).errors[0], /Unknown option -x/);
  });

  void it('refuses an unknown --profile value instead of running the standard profile', () => {
    const parsed = parseArgs([ORIGIN, '--profile=publik']);
    assert.equal(parsed.profile, 'standard');
    assert.equal(parsed.errors.length, 1);
    assert.equal(parseArgs([ORIGIN, '--profile=public']).profile, 'public');
  });

  void it('warns about flags that would do nothing', () => {
    assert.ok(parseArgs([ORIGIN, '--verify', '--no-phase2']).warnings.some((w) => w.includes('--verify')));
    assert.ok(parseArgs([ORIGIN, '--competitors=a.test']).warnings.some((w) => w.includes('--competitors')));
    assert.deepEqual(parseArgs([ORIGIN, '--competitors=a.test', '--content-research']).warnings, []);
    assert.deepEqual(parseArgs([ORIGIN, '--verify']).warnings, []);
  });

  void it('keeps accepting the removed --llm-* flags with a warning', () => {
    const parsed = parseArgs([ORIGIN, '--llm-narrative']);
    assert.deepEqual(parsed.errors, []);
    assert.match(parsed.warnings[0], /--llm-narrative was removed/);
  });

  void it('accepts every flag the platform worker, the web form, the lead pipeline and start.ts pass', () => {
    const lists: string[][] = [];
    for (const mode of ['full', 'quick', 'page'] as const) {
      for (const profile of ['standard', 'public'] as const) {
        const options = normalizeRunOptions(mode, {
          preset: 'custom',
          sections: ['seo'],
          perf: true,
          llm: true,
          verify: true,
          contentResearch: true,
          visual: true,
          concurrency: 4,
          limit: 40,
          maxPages: 800,
          evidenceCap: 5,
          pdf: true,
          passive: true,
        });
        const url = mode === 'page' ? 'https://x.test/a' : 'https://x.test';
        lists.push(toCliArgs({ mode, url, profile, options, proceed: true }));
      }
    }
    // web/lib/audit-options.ts (the internal form), every input set.
    lists.push(
      webToCliArgs({
        url: 'https://x.test',
        lead: 'true',
        preset: 'custom',
        sections: 'seo,ux',
        perf: 'true',
        llm: 'true',
        verify: 'true',
        content_research: 'true',
        visual: 'true',
        concurrency: '4',
        limit: '40',
        evidence_cap: '5',
      }),
    );
    lists.push(webToCliArgs({ url: 'https://x.test/a', page: 'true' }));
    // .github/workflows/audit.yml builds its own list; every flag it can add must parse.
    const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/audit.yml'), 'utf8');
    const workflowFlags = [...workflow.matchAll(/args\+?=\("(--[a-z0-9-]+)(=?)/g)].map(([, flag, eq]) =>
      eq
        ? `${flag}=${flag === '--page' || flag === '--origin' ? 'https://x.test/' : flag === '--preset' ? 'quick' : '3'}`
        : flag,
    );
    assert.ok(workflowFlags.length >= 10, `found only ${workflowFlags.length} flags in audit.yml`);
    for (const flag of workflowFlags) lists.push([flag]);
    lists.push([ORIGIN, '--lead', '--limit=10']); // scripts/lead-pipeline.ts
    lists.push([ORIGIN, '--limit=60', '--concurrency=8', '--perf', '--visual', '--passive']); // scripts/audit-companies.ts
    lists.push([ORIGIN, '--visual', '--no-phase2']); // tests/e2e/visual-crawl.e2e.ts
    lists.push([ORIGIN, '--proceed', '--heap-size=4096', '--watch=5', '--ci', '--json']);
    for (const list of lists) {
      const unknown = parseArgs(list).errors.filter((e) => /Unknown option|Unexpected argument|needs a value/.test(e));
      assert.deepEqual(unknown, [], list.join(' '));
    }
  });
});

void describe('start.ts restarts only after a crash', () => {
  void it('restarts after a crash, a signal or an out-of-memory abort', () => {
    assert.equal(shouldRestart(EXIT_CODES.CRASH), true);
    assert.equal(shouldRestart(null), true);
    assert.equal(shouldRestart(134), true);
  });

  void it('does not restart a finished run, bad arguments or a failed --ci gate', () => {
    assert.equal(shouldRestart(EXIT_CODES.OK), false);
    assert.equal(shouldRestart(EXIT_CODES.USAGE), false);
    assert.equal(shouldRestart(EXIT_CODES.CI_FAILED), false);
  });

  void it('never restarts a --sites batch, which has no checkpoint', () => {
    assert.equal(shouldRestart(EXIT_CODES.CRASH, { sites: 'sites.txt' }), false);
    assert.equal(shouldRestart(null, { sites: 'sites.txt' }), false);
    assert.equal(shouldRestart(EXIT_CODES.CRASH, { sites: null }), true);
  });

  void it('a --sites batch exits 4 when a site failed', () => {
    assert.equal(sitesBatchExitCode([{ status: 'ok' }, { status: 'ok' }]), EXIT_CODES.OK);
    assert.equal(sitesBatchExitCode([{ status: 'ok' }, { status: 'error: boom' }]), EXIT_CODES.SITES_FAILED);
    assert.equal(sitesBatchExitCode([{ status: 'error: boom' }]), EXIT_CODES.SITES_FAILED);
  });

  void it('the generated CI workflow runs the real entry point and fails on the exit code', () => {
    const yml = generateWorkflow('https://example.com');
    assert.doesNotMatch(yml, /start\.js/);
    assert.match(yml, /npx tsx start\.ts --origin="\$AUDIT_URL" --ci=70/);
    assert.doesNotMatch(yml, /continue-on-error/);
    assert.match(yml, /Upload Report\n\s+if: always\(\)/);
  });
});

void describe('one flag table for parser, help, completions and README', () => {
  const parserSource = fs.readFileSync(path.join(ROOT, 'lib/args-parser.ts'), 'utf8');
  const parseArgsBody = parserSource.slice(
    parserSource.indexOf('function parseArgs('),
    parserSource.indexOf('/** Flags that would silently do nothing'),
  );
  const tableNames = new Set(CLI_FLAGS.flatMap((f) => [f.flag, ...(f.alias ? [f.alias] : [])]));

  void it('lists every flag parseArgs handles', () => {
    const handled = new Set(
      [...parseArgsBody.matchAll(/arg(?:\.startsWith\(|\s*===\s*)'(-{1,2}[A-Za-z][\w-]*)=?'/g)].map((m) => m[1]),
    );
    assert.ok(handled.size > 40, `found only ${handled.size} flags in parseArgs`);
    for (const flag of handled) assert.ok(tableNames.has(flag), `${flag} is parsed but missing from CLI_FLAGS`);
  });

  void it('parses every flag in the table without an error', () => {
    const sample: Record<string, string> = {
      '--page': 'https://x.test/a',
      '--preset': 'quick',
      '--profile': 'public',
      '--origin': 'https://x.test',
      '--compare': 'https://y.test',
    };
    for (const f of CLI_FLAGS) {
      const arg = f.value ? `${f.flag}=${sample[f.flag] ?? '3'}` : f.flag;
      const errors = parseArgs([arg]).errors.filter((e) => !e.includes('cannot be combined'));
      assert.deepEqual(errors, [], arg);
      if (f.alias) assert.deepEqual(parseArgs([f.alias]).errors, [], f.alias);
    }
  });

  void it('--help shows every flag', () => {
    const help = formatFlagHelp();
    for (const f of CLI_FLAGS) assert.ok(help.includes(flagUsage(f)), `${f.flag} missing from --help`);
  });

  const mentions = (text: string, flag: string) =>
    new RegExp(`(^|[^\\w-])${flag.replace(/[-]/g, '\\-')}(?![\\w-])`).test(text);

  void it('completions.sh offers every flag', () => {
    const completions = fs.readFileSync(path.join(ROOT, 'completions.sh'), 'utf8');
    const opts = completions.match(/local opts="([^"]+)"/)?.[1] ?? '';
    for (const f of CLI_FLAGS) assert.ok(mentions(opts, f.flag), `${f.flag} missing from completions.sh`);
  });

  void it('the README flag table lists every flag', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const start = readme.indexOf('## CLI flags');
    const table = readme.slice(start, readme.indexOf('\n## ', start + 1));
    const rows = table
      .split('\n')
      .filter((l) => l.startsWith('|'))
      .map((l) => l.split('|')[1] ?? '')
      .join(' ');
    for (const f of CLI_FLAGS) assert.ok(mentions(rows, f.flag), `${f.flag} missing from the README flag table`);
  });
});

void describe('config file', () => {
  void it('excludeUrls / includeUrls: "/" patterns match the path, others the whole URL', () => {
    const exclude = { excludeUrls: ['/admin/*', '*.pdf'] };
    assert.equal(urlSelectedByConfig('https://x.test/admin/users', exclude), false);
    assert.equal(urlSelectedByConfig('https://x.test/files/a.pdf', exclude), false);
    assert.equal(urlSelectedByConfig('https://x.test/blog/admin', exclude), true);
    const include = { includeUrls: ['/blog/*'] };
    assert.equal(urlSelectedByConfig('https://x.test/blog/post', include), true);
    assert.equal(urlSelectedByConfig('https://x.test/about', include), false);
    assert.equal(urlSelectedByConfig('https://x.test/blog/post', { ...include, excludeUrls: ['/blog/post'] }), false);
    assert.equal(urlSelectedByConfig('https://x.test/anything', {}), true);
  });

  void it('crawl.timeout, crawl.retryAttempts and crawl.maxDiscoveredUrls reach the crawl settings', () => {
    const constants = {
      THRESHOLDS: { PAGE_TIMEOUT: 30000, RETRY_ATTEMPTS: 3 },
      CRAWL_SETTINGS: { MAX_DISCOVERED_URLS: 100000 },
    };
    applyConfigToConstants({ crawl: { timeout: 45000, retryAttempts: 2, maxDiscoveredUrls: 5000 } }, constants);
    assert.deepEqual(constants, {
      THRESHOLDS: { PAGE_TIMEOUT: 45000, RETRY_ATTEMPTS: 2 },
      CRAWL_SETTINGS: { MAX_DISCOVERED_URLS: 5000 },
    });
    // A threshold set by name still wins.
    applyConfigToConstants({ crawl: { timeout: 45000 }, thresholds: { PAGE_TIMEOUT: 60000 } }, constants);
    assert.equal(constants.THRESHOLDS.PAGE_TIMEOUT, 60000);
  });

  void it('drops crawl.batchSize and a bad retry count, and checks includeUrls patterns', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-options-'));
    const rc = path.join(dir, 'rc.json');
    fs.writeFileSync(
      rc,
      JSON.stringify({ crawl: { batchSize: 50, retryAttempts: 0 }, includeUrls: ['/a/*', 7, '/*/*/*'] }),
    );
    const { config, file } = loadConfigSources(rc);
    assert.equal(file.crawl?.batchSize, undefined);
    assert.equal(file.crawl?.retryAttempts, undefined);
    assert.equal(config.crawl?.retryAttempts, 3);
    assert.deepEqual(config.includeUrls, ['/a/*']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
