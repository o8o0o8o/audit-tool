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
} as const;

/** Codes that mean the run ended on purpose. */
const FINAL_EXIT_CODES: ReadonlySet<number> = new Set([EXIT_CODES.OK, EXIT_CODES.USAGE, EXIT_CODES.CI_FAILED]);

/**
 * Whether `start.ts` should resume the child with `--proceed`: after a crash, a signal (code null)
 * or an out-of-memory abort, never after a finished run, bad arguments or a failed `--ci` gate.
 */
export function shouldRestart(code: number | null): boolean {
  return code === null || !FINAL_EXIT_CODES.has(code);
}
