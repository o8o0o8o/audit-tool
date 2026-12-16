/**
 * Review log and the precision loop.
 *
 * `docs/gtm/review-log.csv` holds one row per highlight verdict: the reviewer approves or rejects each
 * highlight, not the prospect as a whole, so the precision of every finding type can be read off it.
 *
 * `docs/gtm/gate-suspended.json` lists finding types taken off the allowlist. During the pilot a
 * rejection on factual grounds suspends the type until someone finds the cause and resumes it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseCsv, serializeCsv, withFileLock, writeFileAtomic } from './csv-store';

export const DEFAULT_REVIEW_LOG = 'docs/gtm/review-log.csv';
export const DEFAULT_SUSPENDED = 'docs/gtm/gate-suspended.json';

export const REVIEW_LOG_HEADER = [
  'reviewed_at',
  'domain',
  'highlight',
  'type',
  'root_cause',
  'verdict',
  'factual',
  'reason',
  'fact',
];

export interface ReviewRow {
  reviewedAt: string;
  domain: string;
  /** 1-based position on the teaser. */
  highlight: number;
  type: string;
  rootCause: string;
  verdict: 'approve' | 'reject';
  /** A rejection because the fact is wrong (not because of tone, relevance or timing). */
  factual: boolean;
  reason: string;
  fact: string;
}

export function appendReviewRows(rows: ReviewRow[], file: string = DEFAULT_REVIEW_LOG): void {
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withFileLock(file, () => {
    const existing = fs.existsSync(file) ? parseCsv(fs.readFileSync(file, 'utf8')) : [REVIEW_LOG_HEADER];
    for (const r of rows) {
      existing.push([
        r.reviewedAt,
        r.domain,
        String(r.highlight),
        r.type,
        r.rootCause,
        r.verdict,
        r.factual ? 'yes' : '',
        r.reason,
        r.fact,
      ]);
    }
    writeFileAtomic(file, serializeCsv(existing));
  });
}

export function readReviewRows(file: string = DEFAULT_REVIEW_LOG): ReviewRow[] {
  if (!fs.existsSync(file)) return [];
  return parseCsv(fs.readFileSync(file, 'utf8'))
    .slice(1)
    .filter((r) => r.length >= 6)
    .map((r) => ({
      reviewedAt: r[0],
      domain: r[1],
      highlight: Number(r[2]),
      type: r[3],
      rootCause: r[4],
      verdict: r[5] === 'reject' ? 'reject' : 'approve',
      factual: r[6] === 'yes',
      reason: r[7] ?? '',
      fact: r[8] ?? '',
    }));
}

/** Approval rate per finding type: the measured precision of the gate. */
export function precisionByType(
  rows: ReviewRow[],
): Array<{ type: string; approved: number; rejected: number; factual: number; rate: number }> {
  const byType = new Map<string, { approved: number; rejected: number; factual: number }>();
  for (const r of rows) {
    const t = byType.get(r.type) ?? { approved: 0, rejected: 0, factual: 0 };
    if (r.verdict === 'approve') t.approved++;
    else {
      t.rejected++;
      if (r.factual) t.factual++;
    }
    byType.set(r.type, t);
  }
  return [...byType].map(([type, t]) => ({ type, ...t, rate: t.approved / Math.max(t.approved + t.rejected, 1) }));
}

export type SuspendedTypes = Record<string, { since: string; domain: string; reason: string }>;

/**
 * The suspended finding types. Fails closed: a file that exists but cannot be read throws, because
 * reading it as empty would put every suspended type back on the allowlist (and the next suspension
 * would overwrite the rest).
 */
export function readSuspended(file: string = DEFAULT_SUSPENDED): SuspendedTypes {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot read the suspended finding types in ${file}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${file} is not valid JSON (${(error as Error).message}). Fix it by hand: the gate does not run while the suspended finding types are unknown.`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must hold an object of suspended finding types; fix it by hand before the gate runs.`);
  }
  return parsed as SuspendedTypes;
}

export function suspendType(type: string, domain: string, reason: string, file: string = DEFAULT_SUSPENDED): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withFileLock(file, () => {
    const all = readSuspended(file);
    all[type] ??= { since: new Date().toISOString().slice(0, 10), domain, reason };
    writeFileAtomic(file, `${JSON.stringify(all, null, 2)}\n`);
  });
}

export function resumeType(type: string, file: string = DEFAULT_SUSPENDED): boolean {
  if (!fs.existsSync(file)) return false;
  return withFileLock(file, () => {
    const all = readSuspended(file);
    if (!(type in all)) return false;
    delete all[type];
    writeFileAtomic(file, `${JSON.stringify(all, null, 2)}\n`);
    return true;
  });
}
