/**
 * Optional LLM verification pass for Phase 2.
 *
 * Runs after the deterministic findings are consolidated, ranked and
 * severity-moderated, but BEFORE the final report is written. A senior-auditor
 * persona reviews the whole finding list and returns the subset that should be
 * removed because it is either:
 *   • a duplicate / near-duplicate of another finding already in the list, or
 *   • a likely false positive given the finding text.
 *
 * Dropping that noise is what makes the report "more concise and readable" —
 * the prose tightening is handled by the separate narrative pass — both run
 * under the single `--llm` flag.
 *
 * Design mirrors llm-narrative.ts / llm-anomaly.ts:
 *   • Transport: the shared client in lib/phase4/llm-client.ts. Two transports,
 *     auto-selected so a key is never required: with
 *     `ANTHROPIC_API_KEY` it calls the API; otherwise, if the `claude` CLI is
 *     on PATH it is spawned headless (shared transport in claude-cli.ts).
 *     Returns [] (no-op) when neither is reachable.
 *   • Disk-cached by SHA of (model, system, findings payload) so re-runs are
 *     free (API and CLI replies under distinct keys).
 *   • Returns [] on ANY failure so the caller falls back to the full finding set.
 *   • Conservative authority: only drops what the model explicitly flags, and
 *     every drop is logged with a reason so the suppression is auditable.
 *   • A "false-positive" call is judged from the finding text alone, so it may
 *     drop only a MEDIUM or LOW finding outside the probe-based families
 *     (Domain & Exposure, Analytics & Tags, visual, agentic) that Phase 3 never
 *     refutes either ({@link mayDropAsFalsePositive}). A duplicate goes only
 *     when the finding it repeats stays and, for a CRITICAL / HIGH or probe-based
 *     one, is of the same family and at least the same severity ({@link selectLlmDrops}).
 *
 * Cost: one call per audit over ≤80 findings → ~$0.01–$0.03 at Sonnet pricing.
 */

import { callLlmText } from '../phase4/llm-client';
import { isAgenticFinding } from '../analyzers/agentic/agentic-checks';
import { isAnalyticsFinding, isNeverRefuteCheckFinding } from '../analyzers/site-checks/site-checks-types';
import { isVisualFinding } from './categorize';
import type { IssueDetail } from './types';

/** A single finding handed to the verifier, addressed by stable index. */
export interface VerifyFinding {
  index: number;
  section: string;
  severity: string;
  count: number;
  message: string;
}

export type VerifyDropKind = 'duplicate' | 'false-positive';

/** A verifier decision to remove one finding. */
export interface VerifyDrop {
  index: number;
  kind: VerifyDropKind;
  /** For a duplicate: the index of the finding it repeats, which stays. */
  duplicateOf?: number;
  reason: string;
}

export interface VerifyRequest {
  findings: VerifyFinding[];
  /** Audited domain — context for the reviewer. */
  domain?: string;
  /** Optional cache directory; if set, replies are persisted by payload hash. */
  cacheDir?: string;
  model?: string;
  apiKey?: string;
  verbose?: boolean;
}

const SYSTEM_PROMPT = `You are a senior web-audit reviewer doing a final quality pass on an automated audit before it is sent to a client.

You are given the full list of findings produced by deterministic analyzers, each with a stable index, its report section, severity, and how many pages it affects.

Your ONLY job is to identify findings that should be REMOVED from the report because they are:
  • "duplicate" — the same underlying problem as ANOTHER finding in the list (even if worded differently or split across sections). Keep the clearer/broader one, drop the redundant one.
  • "false-positive" — the finding text describes something that is almost certainly not a real problem, or is internally contradictory / nonsensical.

Be conservative. The deterministic analyzers are usually right. When in doubt, KEEP the finding. Do NOT drop a finding merely because it is low severity, niche, or you personally disagree with its importance — only drop genuine duplicates and genuine false positives.

Never drop BOTH members of a duplicate pair — keep exactly one. For a duplicate, give the index of the finding that stays in "duplicateOf"; keep the one with the higher severity.

Only MEDIUM or LOW findings can be removed as false positives.

Respond with ONLY a JSON object, no prose, in this exact shape:
{"drop":[{"index":<number>,"kind":"duplicate","duplicateOf":<index of the finding that stays>,"reason":"<short reason>"},{"index":<number>,"kind":"false-positive","reason":"<short reason>"}]}
If nothing should be dropped, respond with {"drop":[]}.`;

function buildUserPrompt(req: VerifyRequest): string {
  const sev = (s: string) => (s ?? 'medium').toUpperCase().padEnd(8);
  const list = req.findings
    .map((f) => `[${f.index}] (${f.section}, ${sev(f.severity)}, ${f.count}×) ${f.message}`)
    .join('\n');
  const ctx = req.domain ? `Site: ${req.domain}\n\n` : '';
  return `${ctx}Findings:\n${list}\n\nReturn the JSON object listing only the findings to remove.`;
}

/**
 * Parse the model's reply into validated drop decisions. Pure and defensive:
 *   • tolerates prose / code fences around the JSON object,
 *   • keeps only entries whose index is in `validIndices`,
 *   • skips an entry whose `kind` is missing or unknown (never guessed),
 *   • keeps `duplicateOf` only when it is another valid index,
 *   • de-duplicates repeated indices,
 *   • returns [] on any structural problem.
 * Whether a drop is applied is decided by {@link selectLlmDrops}.
 * Exported for unit testing.
 */
export function parseVerifyResult(raw: string, validIndices: number[]): VerifyDrop[] {
  if (!raw) return [];
  // Pull the first {...} object out of the reply, ignoring fences/prose.
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  const drops = (parsed as { drop?: unknown })?.drop;
  if (!Array.isArray(drops)) return [];
  const valid = new Set(validIndices);
  const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && valid.has(v);
  const seen = new Set<number>();
  const out: VerifyDrop[] = [];
  for (const d of drops) {
    const entry = (d ?? {}) as { index?: unknown; kind?: unknown; duplicateOf?: unknown; reason?: unknown };
    const idx = entry.index;
    if (!isIndex(idx) || seen.has(idx)) continue;
    if (entry.kind !== 'duplicate' && entry.kind !== 'false-positive') continue;
    const kind: VerifyDropKind = entry.kind;
    const reason = typeof entry.reason === 'string' ? entry.reason.trim() : '';
    seen.add(idx);
    out.push({
      index: idx,
      kind,
      ...(kind === 'duplicate' && isIndex(entry.duplicateOf) && entry.duplicateOf !== idx
        ? { duplicateOf: entry.duplicateOf }
        : {}),
      reason: reason || (kind === 'duplicate' ? 'duplicate of another finding' : 'likely false positive'),
    });
  }
  return out;
}

/**
 * Ask Claude which findings to drop. Returns [] on no findings / any failure,
 * so the caller keeps the full deterministic set unchanged.
 *
 * Transport priority: the Anthropic API when a key is present, otherwise the
 * keyless `claude` CLI when it is available (shared with the narrative/anomaly
 * passes). Returns [] when neither is reachable. API and CLI replies are
 * cached under distinct keys.
 */
export async function verifyFindings(req: VerifyRequest): Promise<VerifyDrop[]> {
  if (!req.findings || req.findings.length === 0) return [];
  const text = await callLlmText({
    system: SYSTEM_PROMPT,
    user: buildUserPrompt(req),
    category: 'verify',
    cacheDir: req.cacheDir,
    cacheTag: 'verify',
    cacheExt: 'json',
    model: req.model,
    apiKey: req.apiKey,
    verbose: req.verbose,
  });
  if (!text) return [];
  return parseVerifyResult(
    text,
    req.findings.map((f) => f.index),
  );
}

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const severityRank = (severity: string | undefined) => SEVERITY_RANK[(severity ?? 'medium').toLowerCase()] ?? 2;
const HIGH_RANK = 3;

/** The check family a finding belongs to, for matching a duplicate with the finding it repeats. */
function findingFamily(message: string, detail: Pick<IssueDetail, 'kind'>): string {
  if (isVisualFinding(message, detail.kind)) return 'visual';
  if (isAgenticFinding(message, detail.kind)) return 'agentic';
  if (isAnalyticsFinding(message)) return 'analytics';
  if (isNeverRefuteCheckFinding(message)) return 'site-checks';
  return 'other';
}

/** CRITICAL / HIGH findings and the probe-based families Phase 3 never refutes. */
function isProtectedFinding(message: string, detail: Pick<IssueDetail, 'severity' | 'kind'>): boolean {
  return severityRank(detail.severity) >= HIGH_RANK || findingFamily(message, detail) !== 'other';
}

/**
 * May the AI review drop this finding as a false positive? Only a MEDIUM or LOW
 * finding from a check Phase 3 could re-check: never a CRITICAL / HIGH one, and
 * never one from the probe-based families (Domain & Exposure, Analytics & Tags,
 * visual, agentic) — their evidence is not in the finding text the model sees.
 */
export function mayDropAsFalsePositive(message: string, detail: Pick<IssueDetail, 'severity' | 'kind'>): boolean {
  return !isProtectedFinding(message, detail);
}

type DropRow = { message: string; detail: IssueDetail; drop: VerifyDrop };

/** The verifier's drops split into the ones applied and the ones refused, each refusal with its cause. */
export interface LlmDropSelection {
  applied: Array<DropRow & { keptMessage?: string }>;
  refused: Array<DropRow & { why: string }>;
}

/**
 * Map each drop back to its finding (`entries[drop.index]`) and keep only the
 * allowed ones. Pure.
 *   • false positive: only when {@link mayDropAsFalsePositive};
 *   • duplicate: only with a `duplicateOf` naming another finding that stays —
 *     not itself dropped — and, when the dropped one is CRITICAL / HIGH or from a
 *     probe-based family, a kept finding of the same family and at least the same
 *     severity. A finding kept for one duplicate is never dropped later, so of a
 *     pair naming each other only the first drop is applied.
 */
export function selectLlmDrops(drops: VerifyDrop[], entries: ReadonlyArray<[string, IssueDetail]>): LlmDropSelection {
  const out: LlmDropSelection = { applied: [], refused: [] };
  const dropped = new Set<number>();
  const keepers = new Set<number>();
  const rows = drops.flatMap((drop) => {
    const entry = entries[drop.index];
    return entry ? [{ message: entry[0], detail: entry[1], drop }] : [];
  });
  // False positives first: a duplicate whose kept finding is removed as a false positive is refused.
  for (const row of rows.filter((r) => r.drop.kind === 'false-positive')) {
    if (mayDropAsFalsePositive(row.message, row.detail)) {
      dropped.add(row.drop.index);
      out.applied.push(row);
    } else out.refused.push({ ...row, why: 'AI called a CRITICAL / HIGH or probe-based finding a false positive' });
  }
  for (const row of rows.filter((r) => r.drop.kind === 'duplicate')) {
    const { index, duplicateOf } = row.drop;
    const kept = duplicateOf !== undefined ? entries[duplicateOf] : undefined;
    if (duplicateOf === undefined || !kept || duplicateOf === index) {
      out.refused.push({ ...row, why: 'duplicate without the finding it repeats' });
      continue;
    }
    let why: string | null = null;
    if (dropped.has(duplicateOf)) why = 'the finding it repeats is removed too';
    else if (keepers.has(index)) why = 'another removed duplicate repeats this finding';
    else if (
      isProtectedFinding(row.message, row.detail) &&
      (findingFamily(kept[0], kept[1]) !== findingFamily(row.message, row.detail) ||
        severityRank(kept[1].severity) < severityRank(row.detail.severity))
    )
      why = 'the finding it repeats is a different check family or lower severity';
    if (why) {
      out.refused.push({ ...row, why });
      continue;
    }
    dropped.add(index);
    keepers.add(duplicateOf);
    out.applied.push({ ...row, keptMessage: kept[0] });
  }
  return out;
}
