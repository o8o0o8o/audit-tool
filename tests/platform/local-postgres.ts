/** Test-only: a throwaway Postgres in a temporary folder, reachable only over a unix socket in that folder. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

export interface LocalPostgres {
  url: string;
  binDir: string;
  stop(): void;
}

// The socket lives in the server's own folder, so no other server can hold this port.
const PORT = 5432;
// macOS caps a unix socket path at 104 bytes, and $TMPDIR there is too long for it.
const MAX_SOCKET_PATH = 100;

function candidateBinDirs(): string[] {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  try {
    dirs.push(execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim());
  } catch {
    // pg_config is not installed; the fixed locations below may still hold the binaries.
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  const debian = '/usr/lib/postgresql';
  if (existsSync(debian)) dirs.push(...readdirSync(debian).map((v) => path.join(debian, v, 'bin')));
  return dirs;
}

function findBinDir(binDirs: string[]): string {
  const dir = binDirs.find((d) => existsSync(path.join(d, 'initdb')) && existsSync(path.join(d, 'pg_ctl')));
  if (!dir)
    throw new Error('No test database: set DATABASE_URL_TEST, or install Postgres (initdb and pg_ctl not found)');
  return dir;
}

function run(bin: string, args: string[], logFile?: string): void {
  const r = spawnSync(bin, args, { encoding: 'utf8' });
  if (r.status === 0) return;
  const log = logFile && existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  throw new Error(`${path.basename(bin)} failed: ${r.stderr || r.stdout}${log}`);
}

export function startLocalPostgres(binDirs = candidateBinDirs(), tmpPrefix = '/tmp/pgt-'): LocalPostgres {
  const binDir = findBinDir(binDirs);
  const dir = mkdtempSync(tmpPrefix);
  if (`${dir}/.s.PGSQL.${PORT}`.length > MAX_SOCKET_PATH) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`socket path under ${dir} is too long`);
  }
  const data = path.join(dir, 'data');
  const log = path.join(dir, 'log');
  const pgCtl = path.join(binDir, 'pg_ctl');

  let stopped = false;
  const stop = (mode: 'fast' | 'immediate') => {
    if (stopped) return;
    stopped = true;
    spawnSync(pgCtl, ['-D', data, '-m', mode, 'stop']);
    rmSync(dir, { recursive: true, force: true });
  };
  const onExit = () => stop('immediate');
  const onSignal = (signal: NodeJS.Signals) => {
    onExit();
    process.kill(process.pid, signal);
  };
  process.once('exit', onExit);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    run(path.join(binDir, 'initdb'), ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-sync']);
    run(pgCtl, ['-D', data, '-l', log, '-w', '-o', `-k ${dir} -p ${PORT} -c listen_addresses=''`, 'start'], log);
  } catch (e) {
    process.off('exit', onExit);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stop('immediate');
    throw e;
  }

  return {
    url: `postgres://postgres@/postgres?host=${encodeURIComponent(dir)}&port=${PORT}`,
    binDir,
    stop() {
      process.off('exit', onExit);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      stop('fast');
    },
  };
}

/** Starts a throwaway Postgres, or says why none could be found or started; errors after the start are the caller's. */
export function tryStartLocalPostgres(
  binDirs = candidateBinDirs(),
  tmpPrefix?: string,
): { local: LocalPostgres } | { skipReason: string } {
  try {
    return { local: startLocalPostgres(binDirs, tmpPrefix) };
  } catch (e) {
    return { skipReason: `no local Postgres: ${e instanceof Error ? e.message : String(e)}` };
  }
}
