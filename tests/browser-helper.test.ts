import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { suppliedBrowserPath } from './helpers/browser';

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
];

const PRODUCTION_LAUNCHES = ['lib/crawler/crawler-engine.ts', 'lib/phase3/live-verifier.ts', 'lib/reports/pdf-renderer.ts'];
const UNSUPPORTED_OPTION = /\b(proxy|downloadsPath|firefoxUserPrefs|tracesDir)\b/;

function testFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'helpers' && dir === TESTS ? [] : testFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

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

void test('production launches pass no option the supplied browser cannot apply', () => {
  for (const file of PRODUCTION_LAUNCHES) {
    const calls = read(file).match(/chromium\s*\.\s*launch\s*\([^)]*\)/g) ?? [];
    assert.ok(calls.length > 0, `${file} launches Chromium`);
    for (const call of calls) assert.doesNotMatch(call, UNSUPPORTED_OPTION, file);
  }
});
