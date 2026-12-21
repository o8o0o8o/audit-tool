/**
 * Runs the browser test files and proves they leave nothing behind: no new `test-browser-*` profile folder
 * in the OS temp dir, and no browser process the helper started still alive.
 *
 *   yarn tsx scripts/check-test-browser-leftovers.ts
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { psSkipReason } from '../tests/helpers/ps-skip';
import { suppliedBrowserPath } from '../tests/helpers/browser';

const TEST_FILES = [
  'a11y-perf-accuracy',
  'accuracy-followups',
  'cli-options',
  'home-domain-move',
  'lead-page-budget',
  'print-report-rebuild',
  'print-report',
  'safe-link',
  'verify-blocked-evidence',
  'view-print',
].map((name) => `tests/${name}.test.ts`);

const listProfiles = (): string[] =>
  fs
    .readdirSync(os.tmpdir())
    .filter((entry) => entry.startsWith('test-browser-'))
    .sort();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function main(): number {
  const failures: string[] = [];
  const before = listProfiles();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-pids-'));
  const pidLog = path.join(logDir, 'pids.log');
  fs.writeFileSync(pidLog, '');

  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...TEST_FILES], {
    stdio: 'inherit',
    env: { ...process.env, TEST_BROWSER_PID_LOG: pidLog },
  });
  if (run.status !== 0) failures.push(`tests exited with ${run.status ?? run.signal}`);

  const after = listProfiles();
  const added = after.filter((entry) => !before.includes(entry));
  console.log(`\n${os.tmpdir()} test-browser-* before (${before.length}): ${before.join(' ') || '-'}`);
  console.log(`${os.tmpdir()} test-browser-* after (${after.length}): ${after.join(' ') || '-'}`);
  if (added.length > 0) failures.push(`new profile folders left: ${added.join(' ')}`);

  const started = fs
    .readFileSync(pidLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => Number(line.split(' ')[0]));
  fs.rmSync(logDir, { recursive: true, force: true });
  const alive = started.filter(isAlive);
  console.log(`browsers started by the helper: ${started.length}; still alive: ${alive.join(' ') || 'none'}`);
  if (started.length === 0 && suppliedBrowserPath()) failures.push('no browser start was logged although CHROME_PATH is set');
  if (alive.length > 0) failures.push(`browser processes still alive: ${alive.join(' ')}`);

  const pgrep = spawnSync('pgrep', ['-fl', 'user-data-dir=.*test-browser-'], { encoding: 'utf8' });
  // macOS sandboxes let pgrep start but deny it the process list (exit 3); the PID check above still stands.
  const listRefused = pgrep.status === 3 && /Cannot get process list/.test(pgrep.stderr);
  const skip = psSkipReason(pgrep) || (listRefused && `process list refused (${pgrep.stderr.trim().split('\n')[0]})`);
  if (skip) {
    console.log(`pgrep check skipped: ${skip}`);
  } else if (pgrep.status === 0) {
    failures.push(`pgrep found browsers on a test profile:\n${pgrep.stdout.trim()}`);
  } else if (pgrep.status === 1) {
    console.log('pgrep: no process with a test-browser- profile');
  } else {
    failures.push(`pgrep failed (${pgrep.status}): ${pgrep.stderr.trim()}`);
  }

  for (const failure of failures) console.error(`FAIL: ${failure}`);
  if (failures.length === 0) console.log('OK: tests passed, no profile folder or browser process left');
  return failures.length === 0 ? 0 : 1;
}

process.exit(main());
