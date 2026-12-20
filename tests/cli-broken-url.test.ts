import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT_CODES, shouldRestart } from '../lib/exit-codes';

const ROOT = path.join(__dirname, '..');
const TSX = pathToFileURL(path.join(path.dirname(require.resolve('tsx')), 'loader.mjs')).href;

function runCli(args: string[]) {
  const res = spawnSync(process.execPath, ['--import', TSX, path.join(ROOT, 'robots.ts'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

void test('CLI: a site that cannot exist stops the run with exit 2, which start.ts does not restart', () => {
  const res = runCli(['--origin=https://bejamas']);
  assert.equal(res.status, EXIT_CODES.USAGE, res.output);
  assert.match(res.output, /The site bejamas could not be found/);
  assert.equal(shouldRestart(res.status), false);
});

void test('CLI: --page on a site that cannot exist stops the run with exit 2', () => {
  const res = runCli(['--page=https://bejamas/pricing']);
  assert.equal(res.status, EXIT_CODES.USAGE, res.output);
  assert.match(res.output, /The site bejamas could not be found/);
});

void test('CLI: --compare with a site that cannot exist stops the run with exit 2 after the origin passes', () => {
  // localhost is never looked up, so only the compare check can stop this run.
  const res = runCli(['--origin=http://localhost:9', '--compare=https://bejamas']);
  assert.equal(res.status, EXIT_CODES.USAGE, res.output);
  assert.match(res.output, /URL validated: http:\/\/localhost:9/);
  assert.match(res.output, /The site bejamas could not be found/);
});
