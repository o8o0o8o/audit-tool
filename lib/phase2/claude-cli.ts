/**
 * Shared keyless transport — spawn the Claude Code CLI (`claude -p`) instead of
 * the Anthropic API. Lets the optional LLM passes (`--verify` and the `--llm`
 * pass set) reason WITHOUT an `ANTHROPIC_API_KEY`, using the user's
 * existing `claude` login.
 *
 * Same contract everywhere it is used: it degrades silently. No binary / spawn
 * failure / timeout / bad output → null, and the caller keeps its non-LLM result
 * unchanged. The CLI path is text-only (no vision) and inherits the user's
 * default model (no `--model` passed unless one is requested).
 *
 * Prompts carry crawled page text, which a site can fill with instructions, so
 * the CLI runs as a plain text model ({@link buildClaudeCliArgs}): lowest
 * effort, no tools, no MCP servers, no saved session, user settings only
 * (no project or local settings), in a private empty folder made once per
 * process so no CLAUDE.md or `.claude/` of a shared folder is picked up. The
 * user's own settings (`~/.claude`, including its hooks) and managed settings
 * still apply. A CLI too old for those flags is reported once and then treated
 * as unavailable.
 *
 * Disabled entirely by `SEO_AUDIT_SKIP_CLAUDE_CLI=1`; binary overridable via
 * `SEO_AUDIT_CLAUDE_CLI_BIN`.
 */

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { recordCliUsage, type ApiUsage, type LlmCategory } from '../utils/llm-usage-tracker';

/** The CLI binary to spawn; overridable for tests / non-standard installs. */
const CLAUDE_CLI_BIN = process.env.SEO_AUDIT_CLAUDE_CLI_BIN || 'claude';
/** Default per-call wall-clock cap so a hung/interactive CLI can never stall the run. */
export const DEFAULT_CLI_TIMEOUT_MS = 180_000;

let claudeCliCached: boolean | null = null;

/**
 * The argv of one headless call: lowest effort, no built-in tools, no MCP
 * servers, no saved session. Not `--bare`, which skips the OAuth / keychain
 * login the keyless path relies on. Pure; exported for tests.
 */
export function buildClaudeCliArgs(model?: string): string[] {
  const argv = [
    '-p',
    '--output-format',
    'json',
    '--effort',
    'low',
    '--tools',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--setting-sources',
    'user',
  ];
  if (model) argv.push('--model', model);
  return argv;
}

let privateCwd: string | null = null;

/**
 * An empty folder only this user can write (`mkdtemp`, mode 0700), made once per
 * process and removed at exit. Not the shared temp folder itself: on Linux that
 * is world-writable, and the CLI reads CLAUDE.md and `.claude/` from its working
 * folder and the folders above it.
 */
function claudeCliCwd(): string {
  if (privateCwd && fs.existsSync(privateCwd)) return privateCwd;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-audit-llm-'));
  privateCwd = dir;
  process.once('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

/** Spawn options of one call: a private empty folder, so no repo files, project settings or CLAUDE.md are in reach. */
export function claudeCliSpawnOptions(): { cwd: string; stdio: ['pipe', 'pipe', 'pipe'] } {
  return { cwd: claudeCliCwd(), stdio: ['pipe', 'pipe', 'pipe'] };
}

/**
 * Stop reasons of a complete reply, shared by the API and CLI paths. Anything
 * else (max_tokens, refusal, pause_turn…) is a failed reply: not used, not cached.
 * An absent reason (an older CLI envelope) counts as complete.
 */
export function isCompleteStopReason(reason: unknown): boolean {
  return reason === undefined || reason === null || reason === 'end_turn' || reason === 'stop_sequence';
}

/** True when the CLI refused an argument we passed (an older CLI without one of our flags). */
export function isUnknownOptionError(stderr: string): boolean {
  return /\b(unknown|unrecognized) (option|argument)|error: option\b/i.test(stderr ?? '');
}

/**
 * Why the `--output-format json` envelope reports a failed reply, or null when
 * it does not (or is not an envelope). A failed reply must not be used or cached:
 * `is_error`, or a stop reason other than a normal end ({@link isCompleteStopReason}).
 * Pure; exported for tests.
 */
export function cliEnvelopeError(stdout: string): string | null {
  const s = (stdout ?? '').trim();
  const brace = s.indexOf('{');
  if (brace === -1) return null;
  try {
    const env = JSON.parse(s.slice(brace)) as { is_error?: unknown; stop_reason?: unknown; subtype?: unknown };
    if (env.is_error === true) return `is_error (${typeof env.subtype === 'string' ? env.subtype : 'error'})`;
    if (!isCompleteStopReason(env.stop_reason)) return `stop_reason ${String(env.stop_reason)}`;
    return null;
  } catch {
    return null;
  }
}

/**
 * Is the Claude CLI present and runnable? Probed once (via `--version`) and
 * memoised. Returns false on any error so detection itself never throws.
 */
export function isClaudeCliAvailable(): boolean {
  if (claudeCliCached !== null) return claudeCliCached;
  if (process.env.SEO_AUDIT_SKIP_CLAUDE_CLI) {
    claudeCliCached = false;
    return false;
  }
  try {
    const res = spawnSync(CLAUDE_CLI_BIN, ['--version'], { encoding: 'utf8', timeout: 15_000 });
    claudeCliCached = res.status === 0;
  } catch {
    claudeCliCached = false;
  }
  return claudeCliCached;
}

/**
 * Pull the assistant text out of the CLI reply. `--output-format json` wraps it
 * in `{ "result": "<text>", ... }`; we also accept a raw text reply. Pure and
 * defensive (exported for unit testing) — returns '' on anything unparseable.
 */
export function extractCliResult(stdout: string): string {
  const s = (stdout ?? '').trim();
  if (!s) return '';
  // JSON envelope first (the `--output-format json` shape).
  const brace = s.indexOf('{');
  if (brace !== -1) {
    try {
      const env = JSON.parse(s.slice(brace)) as { result?: unknown };
      if (typeof env.result === 'string') return env.result.trim();
    } catch {
      // fall through — maybe the model emitted bare JSON as text
    }
  }
  return s;
}

/**
 * Pull token usage + the REAL dollar cost out of the `--output-format json`
 * envelope (`{ result, total_cost_usd, usage: {...} }`). Pure and defensive —
 * returns an empty object on anything unparseable, so usage accounting never
 * throws or blocks the call. Exported for unit testing.
 */
export function extractCliUsage(stdout: string): { usage?: ApiUsage; costUsd?: number } {
  const s = (stdout ?? '').trim();
  const brace = s.indexOf('{');
  if (brace === -1) return {};
  try {
    const env = JSON.parse(s.slice(brace)) as { total_cost_usd?: unknown; usage?: unknown };
    const out: { usage?: ApiUsage; costUsd?: number } = {};
    if (typeof env.total_cost_usd === 'number') out.costUsd = env.total_cost_usd;
    if (env.usage && typeof env.usage === 'object') out.usage = env.usage as ApiUsage;
    return out;
  } catch {
    return {};
  }
}

/**
 * Spawn one CLI call, feeding the prompt on stdin. Resolves the result text, or
 * null on spawn failure / non-zero exit / timeout. Never rejects.
 *
 * When `category` is supplied, the envelope's token usage + real `total_cost_usd`
 * are recorded against that category in the shared usage tracker on success.
 */
export function callClaudeCli(
  prompt: string,
  model: string | undefined,
  verbose: boolean,
  timeoutMs: number = DEFAULT_CLI_TIMEOUT_MS,
  category?: LlmCategory,
): Promise<string | null> {
  if (claudeCliCached === false) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(CLAUDE_CLI_BIN, buildClaudeCliArgs(model), claudeCliSpawnOptions());
    } catch (error: unknown) {
      if (verbose) console.warn(`claude CLI spawn failed: ${(error as Error).message}`);
      return resolve(null);
    }
    let out = '';
    let err = '';
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      if (verbose) console.warn('claude CLI timed out');
      done(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (err.length < 4000) err += d.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (verbose) console.warn(`claude CLI error: ${error.message}`);
      done(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        if (isUnknownOptionError(err)) {
          // Not silent: an old CLI would fail every call the same way. Warn once
          // and stop using it rather than retrying without the safety flags.
          if (claudeCliCached !== false) {
            console.warn(
              `⚠️  The installed claude CLI does not accept the flags the audit needs (${err.trim().split('\n')[0]}). ` +
                'Update Claude Code to run the LLM passes without an API key; skipping them for this run.',
            );
          }
          claudeCliCached = false;
        } else if (verbose) console.warn(`claude CLI exited ${code}`);
        return done(null);
      }
      if (category) {
        const { usage, costUsd } = extractCliUsage(out);
        recordCliUsage(category, usage, costUsd);
      }
      const failed = cliEnvelopeError(out);
      if (failed) {
        if (verbose) console.warn(`claude CLI reply not used: ${failed}`);
        return done(null);
      }
      done(extractCliResult(out));
    });
    // The stdin stream emits its OWN async 'error' (e.g. EPIPE if the child
    // already exited) — a different emitter from child.on('error') above. Without
    // a listener that becomes an uncaught exception and crashes the audit, which
    // would defeat the silent-degradation contract.
    child.stdin.on('error', (error) => {
      clearTimeout(timer);
      if (verbose) console.warn(`claude CLI stdin error: ${error.message}`);
      done(null);
    });
    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch {
      clearTimeout(timer);
      done(null);
    }
  });
}
