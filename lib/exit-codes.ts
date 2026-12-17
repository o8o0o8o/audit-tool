/**
 * Exit codes of the audit (`robots.ts`) and of `start.ts`, which passes them on.
 *
 * `start.ts` resumes a run with `--proceed` only after a crash. A run that ended on purpose is
 * not restarted: running it again would give the same result, and a finished audit run again
 * repeats its history entry, Slack message and webhook call.
 */
export const EXIT_CODES = {
  /** The audit finished. */
  OK: 0,
  /** The audit crashed (an uncaught error); start.ts resumes it from the checkpoint. */
  CRASH: 1,
  /** Bad arguments or config, or a missing input file: nothing was audited. */
  USAGE: 2,
  /** The audit finished, but `--ci` failed: the score is below the threshold. */
  CI_FAILED: 3,
  /** A `--sites` batch finished, but at least one site failed (the others' reports are written). */
  SITES_FAILED: 4,
  /** Stopped by the user (Ctrl+C): `robots.ts` saves progress on SIGINT and exits with this. */
  INTERRUPTED: 130,
} as const;

/** Codes that mean the run ended on purpose. */
const FINAL_EXIT_CODES: ReadonlySet<number> = new Set([
  EXIT_CODES.OK,
  EXIT_CODES.USAGE,
  EXIT_CODES.CI_FAILED,
  EXIT_CODES.SITES_FAILED,
  EXIT_CODES.INTERRUPTED,
]);

/**
 * Whether `start.ts` should resume the child with `--proceed`: after a crash, a signal (code null)
 * or an out-of-memory abort, never after a finished run, bad arguments, a failed `--ci` gate or an interrupt
 * (resume that one by hand with `--proceed`).
 * A `--sites` batch is never restarted: it has no checkpoint of its own, so a restart would audit
 * every site again.
 */
export function shouldRestart(code: number | null, run: { sites?: string | null } = {}): boolean {
  if (run.sites) return false;
  return code === null || !FINAL_EXIT_CODES.has(code);
}

/**
 * Exit code of a crash path: CRASH, or null after Ctrl+C, when the SIGINT handler is still saving
 * progress and exits INTERRUPTED itself (a crash then would make start.ts restart the run).
 */
export function crashExitCode(interrupted: boolean): number | null {
  return interrupted ? null : EXIT_CODES.CRASH;
}

/** Exit code of a finished `--sites` batch: SITES_FAILED when any site failed. */
export function sitesBatchExitCode(results: ReadonlyArray<{ status: string }>): number {
  return results.some((r) => r.status !== 'ok') ? EXIT_CODES.SITES_FAILED : EXIT_CODES.OK;
}
