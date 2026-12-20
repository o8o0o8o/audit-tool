const REFUSED_SPAWN = new Set(['EPERM', 'EACCES', 'ENOENT']);

/**
 * Some sandboxes refuse to run `ps` at all; process inspection then returns null, which a test cannot tell
 * from a bug. Only a refused spawn skips; with no spawn error the tests run, so a ps that starts and then
 * fails or hangs must fail them.
 */
export function psSkipReason({ error }: { error?: Error }): string | false {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (!error || !code || !REFUSED_SPAWN.has(code)) return false;
  return `ps cannot run here (${error.message.split('\n')[0]}): process inspection unavailable`;
}
