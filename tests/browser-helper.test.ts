import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACCEPTED_OPTIONS, suppliedBrowserPath } from './helpers/browser';

const TESTS = __dirname;
const ROOT = path.join(TESTS, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// A stub assigned to chromium.launch is allowed; calling or binding the real one is not.
const DIRECT_LAUNCH = /chromium\s*\.\s*launch\s*(\(|\.\s*(bind|call|apply)\b)/;
const DESTRUCTURED_LAUNCH = /\{[^}]*\blaunch\b[^}]*\}\s*=\s*chromium/;

const ROUTED = [
  'tests/a11y-perf-accuracy.test.ts',
  'tests/lead-page-budget.test.ts',
  'tests/safe-link.test.ts',
  'tests/print-report-rebuild.test.ts',
  'tests/verify-blocked-evidence.test.ts',
  'tests/accuracy-followups.test.ts',
  'tests/home-domain-move.test.ts',
  'tests/print-report.test.ts',
  'tests/cli-options.test.ts',
  'tests/analyzer-false-positives.test.ts',
];

const PRODUCTION_LAUNCHES = [
  'lib/analyzers/site-checks/site-probes.ts',
  'lib/phase4/competitor-crawl.ts',
  'lib/leads/fingerprint.ts',
  'lib/leads/gate-browser.ts',
  'lib/phase3/live-verifier.ts',
  'lib/crawler/crawler-engine.ts',
  'lib/crawler/browser-fetch.ts',
  'lib/reports/pdf-renderer.ts',
  'scripts/lead-pipeline.ts',
  'scripts/probe-ui.ts',
];
const LAUNCH_CALL = /chromium\s*\.\s*(launch|launchPersistentContext)\s*\(/g;
const ALIASED_BROWSER_TYPE = /[=(,]\s*chromium\b(?!\s*\.)/g;
const RENAMED_IMPORT = /import\s*\{[^}]*\bchromium\s+as\b[^}]*\}\s*from\s*'playwright'/g;

function testFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'helpers' && dir === TESTS ? [] : testFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** The call's arguments split at top-level commas, `open` being the index just past its `(`. */
function callArguments(src: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = open;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch) && depth > 0) depth--;
    else if ((ch === ',' && depth === 0) || ch === ')') {
      args.push(src.slice(start, i).trim());
      if (ch === ')') break;
      start = i + 1;
    }
  }
  return args.filter((arg, index) => arg !== '' || index === 0);
}

/** What is wrong with a launch options argument, or undefined when it is empty or an object literal of accepted keys. */
function optionsProblem(arg: string | undefined): string | undefined {
  if (!arg) return undefined;
  if (!arg.startsWith('{') || !arg.endsWith('}')) return `options are not an object literal: ${arg}`;
  const keys = callArguments(`${arg.slice(1, -1)})`, 0).filter((entry) => entry !== '');
  const refused = keys.filter((entry) => !ACCEPTED_OPTIONS.has(/^(\w+)\s*(:|$)/.exec(entry)?.[1] ?? ''));
  return refused.length > 0 ? `options the supplied browser cannot apply: ${refused.join(', ')}` : undefined;
}

const lineOf = (src: string, index: number) => src.slice(0, index).split('\n').length;
void test('tests start Chromium only through tests/helpers/browser.ts', () => {
  const direct = testFiles(TESTS).filter((file) => {
    const src = fs.readFileSync(file, 'utf8');
    return DIRECT_LAUNCH.test(src) || DESTRUCTURED_LAUNCH.test(src);
  });
  assert.deepEqual(direct.map((file) => path.relative(ROOT, file)), []);
});

void test('every test file that needs Chromium imports the browser helper', () => {
  assert.deepEqual(ROUTED.filter((file) => !/from '\.\/helpers\/browser'/.test(read(file))), []);
});

void test('suppliedBrowserPath prefers CHROME_PATH, then PUPPETEER_EXECUTABLE_PATH, and treats empty as unset', () => {
  const saved = { CHROME_PATH: process.env.CHROME_PATH, PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH };
  const setEnv = (chrome: string | undefined, puppeteer: string | undefined) => {
    for (const [key, value] of [['CHROME_PATH', chrome], ['PUPPETEER_EXECUTABLE_PATH', puppeteer]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    setEnv('/chrome', '/puppeteer');
    assert.equal(suppliedBrowserPath(), '/chrome');
    setEnv(undefined, '/puppeteer');
    assert.equal(suppliedBrowserPath(), '/puppeteer');
    setEnv('', '/puppeteer');
    assert.equal(suppliedBrowserPath(), '/puppeteer');
    setEnv('', '');
    assert.equal(suppliedBrowserPath(), undefined);
    setEnv(undefined, undefined);
    assert.equal(suppliedBrowserPath(), undefined);
  } finally {
    setEnv(saved.CHROME_PATH, saved.PUPPETEER_EXECUTABLE_PATH);
  }
});

void test('every production launch passes only options the supplied browser accepts', () => {
  const sources = [...testFiles(path.join(ROOT, 'lib')), ...testFiles(path.join(ROOT, 'scripts'))];
  const launching: string[] = [];
  const problems: string[] = [];
  for (const file of sources) {
    const rel = path.relative(ROOT, file);
    const src = fs.readFileSync(file, 'utf8');
    for (const pattern of [ALIASED_BROWSER_TYPE, RENAMED_IMPORT]) {
      for (const m of src.matchAll(pattern)) problems.push(`${rel}:${lineOf(src, m.index)} aliases chromium`);
    }
    for (const m of src.matchAll(LAUNCH_CALL)) {
      if (!launching.includes(rel)) launching.push(rel);
      const args = callArguments(src, m.index + m[0].length);
      const problem = optionsProblem(m[1] === 'launch' ? args[0] : args[1]);
      if (problem) problems.push(`${rel}:${lineOf(src, m.index)} ${problem}`);
    }
  }
  assert.deepEqual(PRODUCTION_LAUNCHES.filter((file) => !launching.includes(file)), []);
  assert.deepEqual(problems, []);
});

void test('a failed supplied browser start leaves no timer running', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-start-'));
  const exiting = path.join(dir, 'exiting-browser');
  fs.writeFileSync(exiting, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
  const fixture = path.join(TESTS, 'fixtures/browser-helper/failed-start.ts');
  const run = (chromePath: string) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', fixture], {
        env: { ...process.env, CHROME_PATH: chromePath },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`still running after 5 s with CHROME_PATH=${chromePath}: ${out}`));
      }, 5_000);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve(out);
      });
    });
  try {
    for (const chromePath of [path.join(dir, 'missing-browser'), exiting]) {
      const out = await run(chromePath);
      assert.match(out, /^REJECTED: /m, chromePath);
      assert.doesNotMatch(out, /RESOLVED/, chromePath);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
