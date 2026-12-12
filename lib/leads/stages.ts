/**
 * Prospect lifecycle for the lead pipeline. The `stage` column of the companies CSV holds one of
 * these values; `has_audit` is separate and keeps recording full audits.
 * Diagram: docs/gtm/sales-audit-system.md, "Prospect lifecycle and data".
 */

import { DO_NOT_CONTACT, type CompanyRecord } from './csv-store';

export const STAGES = [
  'new',
  'fingerprinted',
  'unreadable',
  'selected',
  'parked',
  'scanned',
  'failed',
  'teaser_ready',
  'no_teaser',
  'approved',
  'rejected',
  'sent',
  'replied',
  'no_reply',
  'call_booked',
  'full_audit',
  DO_NOT_CONTACT,
] as const;

export type Stage = (typeof STAGES)[number];

/** Allowed moves. `do_not_contact` can be reached from anywhere and left from nowhere. */
const MOVES: Record<Stage, Stage[]> = {
  new: ['fingerprinted', 'unreadable'],
  unreadable: ['new', 'fingerprinted', 'unreadable'],
  fingerprinted: ['selected', 'parked', 'fingerprinted', 'unreadable'],
  parked: ['selected', 'parked', 'unreadable'],
  selected: ['scanned', 'failed', 'parked', 'selected', 'unreadable'],
  failed: ['selected', 'parked', 'unreadable'],
  scanned: ['teaser_ready', 'no_teaser', 'scanned', 'unreadable'],
  no_teaser: ['scanned', 'teaser_ready', 'unreadable'],
  teaser_ready: ['approved', 'rejected', 'scanned', 'no_teaser', 'teaser_ready'],
  approved: ['sent', 'scanned', 'teaser_ready', 'rejected'],
  rejected: ['scanned'],
  sent: ['replied', 'no_reply'],
  replied: ['call_booked'],
  no_reply: [],
  call_booked: ['full_audit'],
  full_audit: [],
  do_not_contact: [],
};

export const isStage = (value: string): value is Stage => (STAGES as readonly string[]).includes(value);

export function canMove(from: Stage, to: Stage): boolean {
  if (from === DO_NOT_CONTACT) return false;
  if (to === DO_NOT_CONTACT) return true;
  return MOVES[from].includes(to);
}

/**
 * The stage of a row. Rows written before the `stage` column existed (or by the fingerprint
 * command, which does not set it) are read from what is on the row.
 */
export function stageOf(record: CompanyRecord): Stage {
  const explicit = record.stage?.trim();
  if (explicit && isStage(explicit)) return explicit;
  if (!record.fingerprinted_at?.trim()) return 'new';
  return record.stack_kind === 'unreadable' ? 'unreadable' : 'fingerprinted';
}

/** Stages from which `select` may pick or re-pick a row: nothing has been scanned or sent yet. */
export const SELECTABLE_STAGES: Stage[] = ['fingerprinted', 'parked', 'selected'];

/** A failed scan is retried at most this many times before the row stays `failed`. */
export const MAX_SCAN_RETRIES = 2;

export function stageValues(to: Stage, now: Date = new Date()): Record<string, string> {
  return { stage: to, stage_at: now.toISOString() };
}

/**
 * Stages whose teaser a reviewer has approved (or that went out): its teaser.md and email.md are
 * never rebuilt from a later gate run, and a rerank leaves its facts in their approved order.
 */
export const TEASER_LOCKED_STAGES: Stage[] = ['approved', 'sent', 'replied', 'no_reply', 'call_booked', 'full_audit'];

export const teaserLocked = (stage: Stage): boolean => TEASER_LOCKED_STAGES.includes(stage);

/** Stages a gate run may move: the scan part of the lifecycle, before a reviewer has seen a teaser. */
export const GATE_MOVES_STAGES: Stage[] = [
  'scanned',
  'no_teaser',
  'teaser_ready',
  'selected',
  'failed',
  'fingerprinted',
  'parked',
  'new',
];

/** Gate runs in a row that could not read the site before the row is set aside as `unreadable`. */
export const MAX_INCONCLUSIVE_GATES = 2;

/**
 * Columns for a gate run that concluded nothing (the site could not be read): the attempt is
 * counted with its reason, a disclosure found in the scan data is still recorded, and after
 * `MAX_INCONCLUSIVE_GATES` such runs a scan-part row becomes `unreadable`, so later batches stop
 * asking a site that refuses us (like `scan_attempts` for scans). A re-check does not use this.
 */
export function inconclusiveGateValues(
  record: CompanyRecord,
  note: string,
  opts: { disclosure: boolean; now?: Date },
): Record<string, string> {
  const now = opts.now ?? new Date();
  const attempts = (Number(record.gate_attempts) || 0) + 1;
  const values: Record<string, string> = { gate_attempts: String(attempts), gate_note: note };
  if (opts.disclosure && !record.disclosed?.trim()) values.disclosed = 'pending';
  const stage = stageOf(record);
  if (attempts >= MAX_INCONCLUSIVE_GATES && GATE_MOVES_STAGES.includes(stage) && stage !== 'teaser_ready') {
    Object.assign(values, stageValues('unreadable', now));
  }
  return values;
}

/** Targets of `recheck --abandon`: back to review, or set aside. */
export const ABANDON_TARGETS = ['teaser_ready', 'rejected'] as const;

/**
 * Columns for an approved row whose teaser cannot be rechecked, moved by the operator back to review
 * (`teaser_ready`) or set aside (`rejected`): the approved run and the re-check are cleared, and
 * the reason is kept on the row.
 */
export function abandonValues(
  to: (typeof ABANDON_TARGETS)[number],
  reason: string,
  now: Date = new Date(),
): Record<string, string> {
  return {
    ...stageValues(to, now),
    approved_run: '',
    approved_run_dir: '',
    rechecked_at: '',
    abandoned_at: now.toISOString(),
    abandon_reason: reason,
  };
}
