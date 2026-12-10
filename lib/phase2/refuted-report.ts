/**
 * `audit-report.refuted.md`: every finding that was in the audit but left out of
 * a report, with the reason. Two sources write it:
 *   • Phase 2's AI review (`--llm`) — duplicates and likely false positives it
 *     removed from `audit-report.md` (persisted in `phase2-state.json` as
 *     `llmDropped`, so Phase 3 keeps them when it rewrites the file);
 *   • Phase 3 (`--verify`) — findings the live or disk pass refuted and dropped
 *     from `audit-report.verified.md`.
 * A Phase 2 run starts the file over ({@link writePhase2DropReport}).
 */

import * as fs from 'fs';
import * as path from 'path';
import { stripHtml } from './strip-html';

/** One dropped finding, for the refuted-findings report. */
export interface RefutedEntry {
  title: string;
  severity?: string;
  /** Live checker kind that drove the refute (live pass), or the AI review's drop kind. */
  kind?: string;
  /** The example URL / signal that was re-checked. */
  exampleUrl?: string;
  /** Why it was dropped (the verdict's reason). */
  reason: string;
}

/** First real http(s) URL across a finding's example strings (skips templated
 *  `{N}` series keys), or undefined. Examples may be markdown/HTML or bare URLs. */
export function firstExampleUrl(examples: string[] | undefined): string | undefined {
  for (const ex of examples ?? []) {
    for (const url of ex.match(/https?:\/\/[^\s)\]<>"']+/g) ?? []) {
      // Strip trailing sentence punctuation a bare URL in prose can pick up
      // ("…available at https://e.com/x." → drop the period).
      if (!/[{}]/.test(url)) return url.replace(/[.,;:]+$/, '');
    }
  }
  return undefined;
}

function entryLines(e: RefutedEntry, heading: string, urlLabel: string): string[] {
  const lines = [`${heading} ${stripHtml(e.title)}`, ''];
  const meta = [e.severity ? e.severity.toUpperCase() : null, e.kind ? `kind: \`${e.kind}\`` : null]
    .filter(Boolean)
    .join(' · ');
  if (meta) lines.push(meta, '');
  if (e.exampleUrl) lines.push(`- **${urlLabel}:** ${e.exampleUrl}`);
  lines.push(`- **Why dropped:** ${stripHtml(e.reason)}`, '');
  return lines;
}

/**
 * Write the dropped findings to `audit-report.refuted.md`. `entries` are the
 * findings the `mode` verification pass refuted; `llmDropped` the ones the AI
 * review removed in Phase 2. Returns the path, or null when both are empty: then
 * no file is written and one left by an earlier run is deleted, so the file never
 * lists drops the current reports did not make. A recurring refute is a
 * candidate analyzer bug.
 */
export function writeRefutedReport(
  runDir: string,
  domain: string,
  mode: 'live' | 'data',
  entries: RefutedEntry[],
  llmDropped: RefutedEntry[] = [],
): string | null {
  const mdPath = path.join(runDir, 'audit-report.refuted.md');
  if (entries.length === 0 && llmDropped.length === 0) {
    fs.rmSync(mdPath, { force: true });
    return null;
  }
  const stamp = `${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC`;
  const intro =
    mode === 'live'
      ? `> **Refuted by the live verification pass** (${stamp}). Each issue below was in the audit report, but a live re-fetch of its first example **contradicted the claim**, so it was DROPPED from \`audit-report.verified.md\`. These are likely already-fixed issues or analyzer false positives. The live site can change, so this reflects a point in time.`
      : `> **Refuted by the deterministic verification pass.** Each issue below was in the audit report, but the crawl data on disk **contradicted the claim**, so it was DROPPED from \`audit-report.verified.md\`. These are candidate analyzer false positives worth investigating.`;
  const lines: string[] = [
    `# ${domain} — refuted findings`,
    '',
    `**${entries.length + llmDropped.length} finding(s) dropped.**`,
    '',
  ];
  // The live pass re-fetches a specific URL; the data pass cross-checks crawl
  // data on disk, so call the URL an "Example" there rather than "Re-checked".
  const urlLabel = mode === 'live' ? 'Re-checked' : 'Example';
  if (llmDropped.length === 0) {
    lines.splice(2, 0, intro, '');
    for (const e of entries) lines.push(...entryLines(e, '##', urlLabel));
  } else {
    if (entries.length > 0) {
      lines.push('## Refuted by verification', '', intro, '');
      for (const e of entries) lines.push(...entryLines(e, '###', urlLabel));
    }
    lines.push(
      '## Removed by the AI review (`--llm`)',
      '',
      '> Each issue below was removed from `audit-report.md` by the AI review, judged from the finding text alone: a duplicate of another finding, or a likely false positive. Only MEDIUM and LOW findings outside the probe-based checks (Domain & Exposure, Analytics & Tags, visual and agentic checks) can be removed as false positives.',
      '',
    );
    for (const e of llmDropped) lines.push(...entryLines(e, '###', 'Example'));
  }
  fs.writeFileSync(mdPath, lines.join('\n'));
  return mdPath;
}

/** Phase 3 outputs of an earlier run; stale once Phase 2 writes the report again. */
const VERIFICATION_OUTPUTS = ['audit-report.verified.md', 'audit-report.verified.pdf', 'audit-report.verified.html'];

/**
 * Phase 2's part of `audit-report.refuted.md`. A verified report and its refutes
 * from an earlier Phase 3 describe the report this run replaced, so they are
 * removed; the file then lists only the AI review's drops (deleted when there
 * are none). Phase 3 (`--verify`) rebuilds all three from `phase2-state.json`,
 * keeping the AI review section. Returns the path written, or null.
 */
export function writePhase2DropReport(runDir: string, domain: string, llmDropped: RefutedEntry[]): string | null {
  for (const name of VERIFICATION_OUTPUTS) fs.rmSync(path.join(runDir, name), { force: true });
  return writeRefutedReport(runDir, domain, 'live', [], llmDropped);
}
