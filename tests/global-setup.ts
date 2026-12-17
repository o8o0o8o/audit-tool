/**
 * Runs once before the test files. Without DATABASE_URL_TEST it starts a throwaway Postgres cluster
 * (initdb + pg_ctl) so the platform tests run, and sets DATABASE_URL_TEST for every test file.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type * as DbHarness from './platform/db-harness';

const START_ATTEMPTS = 3;
// macOS limits a Unix socket path to 103 bytes.
const MAX_SOCKET_PATH = 100;

let dataDir: string | undefined;
let socketDir: string | undefined;
let started = false;

function onPath(bin: string): boolean {
  return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, 'localhost', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function serverLogTail(): string {
  try {
    return readFileSync(path.join(dataDir!, 'log'), 'utf8').split('\n').slice(-20).join('\n');
  } catch {
    return '';
  }
}

function cleanup(): void {
  if (started && dataDir) spawnSync('pg_ctl', ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
  started = false;
  for (const dir of [dataDir, socketDir]) if (dir) rmSync(dir, { recursive: true, force: true });
  dataDir = socketDir = undefined;
}

function onSignal(signal: NodeJS.Signals): void {
  cleanup();
  process.kill(process.pid, signal);
}

function run(bin: string, args: string[]): void {
  const res = spawnSync(bin, args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${bin} failed: ${res.stderr || res.stdout}\n${serverLogTail()}`);
}

async function startCluster(password: string): Promise<number> {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'pgt-'));
  socketDir = mkdtempSync('/tmp/pg-');
  // TCP on localhost is open to every local account, so only the private socket dir is trusted.
  const pwFile = path.join(socketDir, 'pw');
  writeFileSync(pwFile, password, { mode: 0o600 });
  try {
    run('initdb', ['-D', dataDir, '-U', 'postgres', '--auth-local=trust', '--auth-host=scram-sha-256', `--pwfile=${pwFile}`]);
  } finally {
    rmSync(pwFile, { force: true });
  }
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const sock = `${socketDir}/.s.PGSQL.${port}`.length > MAX_SOCKET_PATH ? "''" : socketDir;
    const opts = `-p ${port} -k ${sock} -c listen_addresses=localhost`;
    const res = spawnSync('pg_ctl', ['-D', dataDir, '-l', path.join(dataDir, 'log'), '-o', opts, '-w', '-t', '30', 'start'], {
      encoding: 'utf8',
    });
    if (res.status === 0) {
      started = true;
      return port;
    }
    if (attempt >= START_ATTEMPTS || !/address already in use/i.test(serverLogTail())) {
      throw new Error(`pg_ctl start failed: ${res.stderr || res.stdout}\n${serverLogTail()}`);
    }
  }
}

// Node loads this file without tsx's loader, so the harness goes through tsx's own require.
function loadHarness(): typeof DbHarness {
  const harnessFile = path.resolve('tests/platform/db-harness.ts');
  const tsx = createRequire(harnessFile)('tsx/cjs/api') as { require: (id: string, from: string) => unknown };
  return tsx.require(harnessFile, harnessFile) as typeof DbHarness;
}

export async function globalSetup(): Promise<void> {
  process.env.AUDIT_TEST_GLOBAL_SETUP = '1';
  const { testDatabaseUrl } = loadHarness();
  if (testDatabaseUrl()) return;
  if (!onPath('initdb') || !onPath('pg_ctl')) {
    console.log('Platform tests: install Postgres (initdb/pg_ctl) or set DATABASE_URL_TEST');
    return;
  }
  if (process.getuid?.() === 0) {
    console.log('Platform tests: initdb refuses to run as root; run as another user or set DATABASE_URL_TEST');
    return;
  }
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, onSignal);
  try {
    const password = randomBytes(24).toString('hex');
    const port = await startCluster(password);
    process.env.DATABASE_URL_TEST = `postgres://postgres:${password}@localhost:${port}/postgres`;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function globalTeardown(): void {
  cleanup();
}
