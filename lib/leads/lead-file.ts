/**
 * `lead.json`: everything the lead pipeline knows about one prospect after the truth gate.
 * Written to `<run folder>/lead/lead.json`; the teaser and the review page are built from it alone.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomic } from './csv-store';
import { okPages, runScanTime, type RunData } from './run-data';
import type { DroppedCandidate, GateResult, Highlight, Observation } from './truth-gate';
import type { StackProfile } from './types';
import { TECH_TO_PRODUCT } from './versions';

export interface LeadFile {
  domain: string;
  company: string;
  /** The run the facts come from, and whether it was a lead scan or a full audit. */
  runDir: string;
  runKind: 'lead' | 'full';
  scannedAt: string | null;
  checkedAt: string;
  /** Pages that were loaded and read; the number a teaser cites. */
  pagesScanned: number;
  /** Requests sent to the site: by the scan (when it counted them) and by the gate. */
  requestsSent: { scan: number | null; gate: number };
  stack: {
    kind: string;
    cms: string | null;
    cmsSecondary: string | null;
    cmsVersion: string | null;
    /** True when two different kinds of signal agree on the CMS version; only then may it be cited. */
    cmsVersionConfirmed: boolean;
    framework: string | null;
    frameworkVersion: string | null;
    libraries: Array<{ name: string; version: string }>;
    eol: string[];
    confidence: string;
    signals: string[];
  } | null;
  fitScore: number | null;
  control: GateResult['control'];
  highlights: Highlight[];
  causes: string[];
  teaserReady: boolean;
  candidatesDropped: DroppedCandidate[];
  /** Non-empty: a security exposure must be disclosed before any outreach to this company. */
  disclosure: GateResult['disclosure'];
  /** Folder name of this gate run under `lead/evidence/` and file name under `lead/gate-runs/`. */
  runStamp?: string;
  /** What the control requests returned. */
  controlObservations?: Observation[];
  /** The gate run before this one, and what changed since: set when the lead is saved. */
  previous?: { checkedAt: string; file: string; changes: FactChange[] } | null;
  /** Set when the facts were weighed and ordered again from this file, with no new request to the site. */
  rerankedAt?: string;
  /**
   * Set when the run could not look (blocked, no answer, a failed control): its facts are not a
   * result. Kept under gate-runs/ only (lead.json stays the last conclusive run), and never
   * published as the prospect's latest lead summary.
   */
  inconclusive?: string;
}

/** One fact, compared between two gate runs of the same prospect. */
export interface FactChange {
  rootCause: string;
  type: string;
  /** `confirmed`: same fact again. `changed`: still a fact, other values. `new` / `gone`: in one run only. */
  change: 'confirmed' | 'changed' | 'new' | 'gone';
  before?: string;
  after?: string;
  /** For `gone`: why the later run did not pass it, when that run says so. */
  reason?: string;
}

/** `2026-11-18T09-30-00-123Z`: a gate run's time as a file and folder name. */
export const gateRunStamp = (iso: string) => iso.replace(/[:.]/g, '-');

/** A fact's wording without what differs by design on every run (the random address a control asks for). */
const comparable = (fact: string) => fact.replace(/\/lead-check-[a-z0-9]+/gi, '/lead-check');

/** What happened to each fact between two gate runs, in the later run's order, facts that went away last. */
export function compareGateRuns(
  before: Pick<LeadFile, 'highlights'>,
  after: Pick<LeadFile, 'highlights' | 'candidatesDropped'>,
): FactChange[] {
  const earlier = new Map(before.highlights.map((h) => [h.rootCause, h]));
  const changes: FactChange[] = [];
  for (const h of after.highlights) {
    const was = earlier.get(h.rootCause);
    earlier.delete(h.rootCause);
    if (!was) changes.push({ rootCause: h.rootCause, type: h.type, change: 'new', after: h.fact });
    else if (comparable(was.fact) === comparable(h.fact)) {
      changes.push({ rootCause: h.rootCause, type: h.type, change: 'confirmed', after: h.fact });
    } else {
      changes.push({ rootCause: h.rootCause, type: h.type, change: 'changed', before: was.fact, after: h.fact });
    }
  }
  for (const was of earlier.values()) {
    const drop = after.candidatesDropped.find(
      (d) => d.reason !== 'same-root-cause' && (d.rootCause === was.rootCause || d.type === was.type),
    );
    changes.push({
      rootCause: was.rootCause,
      type: was.type,
      change: 'gone',
      before: was.fact,
      reason: drop
        ? `${drop.reason}${drop.detail ? `: ${drop.detail}` : ''}`
        : 'the scan data no longer yields this candidate',
    });
  }
  return changes;
}

/**
 * The same fact in a later gate run: the same type, worded the same (apart from the random address
 * a control asks for). The teaser sends the approved wording, so a fact whose wording moved (a page
 * count, a value) is not the approved fact any more, even about the same link: it goes back to review.
 */
export function sameFact(before: Highlight, after: Highlight): boolean {
  return before.type === after.type && comparable(before.fact) === comparable(after.fact);
}

/**
 * Fact types the gate reads from data the scan or the fingerprint stored (real-user figures,
 * software versions). Read again from the same data they always hold, so a re-check confirms them
 * only when it fetched that data anew.
 */
export const STORED_DATA_TYPES: ReadonlySet<string> = new Set(['poor-vitals', 'end-of-life']);

/**
 * The Core Web Vital a real-user speed fact is about: kept in its evidence since the gate records it,
 * read from the gate's fixed wording for runs made before that.
 */
export function vitalsMetric(h: Pick<Highlight, 'fact' | 'evidence'>): 'LCP' | 'INP' | 'CLS' | null {
  if (h.evidence?.metric) return h.evidence.metric;
  if (/main content takes/.test(h.fact)) return 'LCP';
  if (/to respond to a tap/.test(h.fact)) return 'INP';
  if (/layout shift score/.test(h.fact)) return 'CLS';
  return null;
}

/**
 * Does a fact of the new run confirm an approved one? Word for word for every type but real-user
 * speed: CrUX moves daily, and what was approved is "poor for real phone visitors" on that metric,
 * not the decimal. The gate passes a speed fact only while the value is well inside Google's poor
 * band, so the same metric among the new run's facts confirms it (and is sent with today's figure).
 */
export function confirmsFact(before: Highlight, after: Highlight): boolean {
  if (before.type === 'poor-vitals') {
    const metric = vitalsMetric(before);
    return after.type === 'poor-vitals' && metric !== null && vitalsMetric(after) === metric;
  }
  return sameFact(before, after);
}

/** Drop reasons that say the gate could not look, not that the fact went away: never evidence. */
const NOT_CHECKED = new Set(['blocked', 'no-answer', 'control-failed', 'no-second-method-available']);

export interface RecheckVerdict {
  /**
   * `confirmed`: every shown fact holds again and the new run could carry a teaser on its own.
   * `changed`: a fact was observed changed or gone (or the run is no longer teaser-ready, or needs a
   * disclosure): the row goes back to review. `not-checked`: something could not be looked at
   * (blocked, a failed control, a source that did not answer): nothing is concluded.
   */
  outcome: 'confirmed' | 'changed' | 'not-checked';
  pass: boolean;
  /** Facts of the approved teaser the new run did not confirm. */
  unconfirmed: Highlight[];
  /** The shown facts as they are sent: the approved ones, a speed fact with today's figure. */
  send: Highlight[];
  /** Why it did not pass, in words for the console. */
  reasons: string[];
}

/**
 * The same-day re-check before sending. The teaser the reviewer approved is what gets sent, so it is
 * the approved run's shown facts that must hold: each confirmed by the new run (`confirmsFact`),
 * from fresh data (`refreshed` names the stored-data types fetched again; `direct` holds facts the
 * re-check read itself, such as today's speed fact for each metric), the new run teaser-ready,
 * and no security exposure to disclose. Only an observed change sends the row back to review; a
 * fact that could not be checked leaves the outcome open.
 */
export function recheckVerdict(
  shown: Highlight[],
  after: Pick<LeadFile, 'highlights' | 'teaserReady' | 'disclosure' | 'control' | 'candidatesDropped'> | null,
  refreshed: ReadonlySet<string> = new Set(),
  direct: Highlight[] = [],
): RecheckVerdict {
  const notChecked: string[] = [];
  const changed: string[] = [];
  const unconfirmed: Highlight[] = [];
  const send: Highlight[] = [];
  if (!after) {
    return { outcome: 'not-checked', pass: false, unconfirmed: shown, send: [], reasons: ['the gate could not run'] };
  }
  const siteUnreadable = after.control.blocked || after.control.statusUnreliable;
  for (const h of shown) {
    if (STORED_DATA_TYPES.has(h.type) && !refreshed.has(h.type)) {
      unconfirmed.push(h);
      notChecked.push(`its data could not be fetched again: ${h.fact}`);
      continue;
    }
    const match = [...after.highlights, ...direct].find((a) => confirmsFact(h, a));
    if (match) {
      send.push(h.type === 'poor-vitals' ? match : h);
      continue;
    }
    unconfirmed.push(h);
    const drop = after.candidatesDropped.find(
      (d) => (d.rootCause === h.rootCause || d.type === h.type) && NOT_CHECKED.has(d.reason),
    );
    if (drop || siteUnreadable) {
      notChecked.push(
        `could not be checked (${drop ? drop.reason : (after.control.note ?? 'the control failed')}): ${h.fact}`,
      );
      continue;
    }
    const reworded = after.highlights.find((a) => a.type === h.type && a.url === h.url);
    changed.push(reworded ? `changed: ${h.fact} → ${reworded.fact}` : `no longer found: ${h.fact}`);
  }
  if (!changed.length && !notChecked.length) {
    if (!after.teaserReady) changed.push('the new run is not teaser-ready');
    if (after.disclosure.length) changed.push('a security exposure must be disclosed first');
  }
  const outcome = changed.length ? 'changed' : notChecked.length ? 'not-checked' : 'confirmed';
  return { outcome, pass: outcome === 'confirmed', unconfirmed, send, reasons: [...changed, ...notChecked] };
}

const extensionFor = (o: Observation) =>
  o.method !== 'http-get' || /^\s*[[{]/.test(o.body ?? '')
    ? 'json'
    : /html/i.test(o.headers?.['content-type'] ?? '') || /^\s*</.test(o.body ?? '')
      ? 'html'
      : 'txt';

/**
 * Moves each observation's raw answer out of the lead file into `evidence/<stamp>/…`, leaving its
 * path, size and SHA-256 behind. `lead.json` stays small enough to read, and the answer stays
 * byte for byte what was received.
 */
function saveObservations(runDir: string, stamp: string, folder: string, observations: Observation[]): Observation[] {
  return observations.map((o, k) => {
    if (o.body === undefined) return o;
    const { body, ...rest } = o;
    const name = `${String(k + 1).padStart(2, '0')}-${o.method.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.${extensionFor(o)}`;
    const relative = path.join('evidence', stamp, folder, name);
    try {
      fs.mkdirSync(path.dirname(path.join(leadDir(runDir), relative)), { recursive: true });
      fs.writeFileSync(path.join(leadDir(runDir), relative), body);
    } catch {
      return rest; // evidence is best effort; the fact itself is unaffected
    }
    return {
      ...rest,
      file: relative,
      bytes: Buffer.byteLength(body),
      sha256: crypto.createHash('sha256').update(body).digest('hex'),
    };
  });
}

export const leadDir = (runDir: string) => path.join(runDir, 'lead');
export const leadJsonPath = (runDir: string) => path.join(leadDir(runDir), 'lead.json');

/**
 * Copies evidence the scan captured into the lead folder, so that folder is complete on its own.
 * Each gate run gets its own copy under `evidence/<run stamp>/`: a later run never replaces the
 * screenshot an earlier run (and its kept `gate-runs/` file) points at.
 */
function localiseEvidence(runDir: string, runStamp: string, highlights: Highlight[]): Highlight[] {
  const dir = leadDir(runDir);
  return highlights.map((h, i) => {
    const shot = h.evidence.screenshot;
    if (!shot || (shot.startsWith('evidence/') && fs.existsSync(path.join(dir, shot)))) return h;
    const source = path.join(runDir, shot);
    if (!fs.existsSync(source)) return { ...h, evidence: { ...h.evidence, screenshot: null } };
    const target = path.join('evidence', runStamp, `${h.type}-${i + 1}${path.extname(shot) || '.jpg'}`);
    fs.mkdirSync(path.join(dir, path.dirname(target)), { recursive: true });
    fs.copyFileSync(source, path.join(dir, target));
    return { ...h, evidence: { ...h.evidence, screenshot: target } };
  });
}

function versionConfirmed(stack: StackProfile, tech: string | null): boolean {
  const product = tech ? TECH_TO_PRODUCT[tech] : undefined;
  const evidence = product ? stack.versions.find((v) => v.product === product) : undefined;
  return Boolean(evidence && !evidence.conflict && evidence.kinds.length >= 2);
}

export interface LeadFileInput {
  domain: string;
  company: string;
  run: RunData;
  stack: StackProfile | null;
  gate: GateResult;
  fitScore: number | null;
  /** When the scan ran; defaults to the run's own start time (never a stage date of the prospect row). */
  scannedAt?: string | null;
  /** Evidence folder of this gate run; defaults to the gate's own time. */
  runStamp?: string;
}

export function buildLeadFile(input: LeadFileInput): LeadFile {
  const { run, stack, gate } = input;
  const runStamp = input.runStamp ?? gateRunStamp(gate.checkedAt);
  const highlights = localiseEvidence(run.runDir, runStamp, gate.highlights).map((h, i) =>
    h.evidence.observations
      ? {
          ...h,
          evidence: {
            ...h.evidence,
            observations: saveObservations(run.runDir, runStamp, `${i + 1}-${h.type}`, h.evidence.observations),
          },
        }
      : h,
  );
  return {
    domain: input.domain,
    company: input.company,
    runDir: run.runDir,
    runKind: run.kind,
    scannedAt: input.scannedAt ?? runScanTime(run),
    checkedAt: gate.checkedAt,
    pagesScanned: okPages(run).length,
    requestsSent: { scan: run.metadata.leadScan?.requests?.total ?? null, gate: gate.requestsSent },
    stack: stack
      ? {
          kind: stack.kind,
          cms: stack.cms,
          cmsSecondary: stack.cmsSecondary,
          cmsVersion: stack.cmsVersion,
          cmsVersionConfirmed: versionConfirmed(stack, stack.cms),
          framework: stack.framework,
          frameworkVersion: stack.frameworkVersion,
          libraries: stack.libraries,
          eol: stack.eol.map((h) => `${h.label} ${h.version}`),
          confidence: stack.confidence,
          signals: stack.signals.map((s) => `${s.kind}:${s.tech}`),
        }
      : null,
    fitScore: input.fitScore,
    control: gate.control,
    highlights,
    causes: gate.causes,
    teaserReady: gate.teaserReady,
    candidatesDropped: gate.candidatesDropped,
    disclosure: gate.disclosure,
    runStamp,
    controlObservations: saveObservations(run.runDir, runStamp, 'control', gate.controlObservations ?? []),
  };
}

export const gateRunsDir = (runDir: string) => path.join(leadDir(runDir), 'gate-runs');

/** Every gate run kept for a scan, oldest first. */
export function listGateRuns(runDir: string): string[] {
  try {
    return fs
      .readdirSync(gateRunsDir(runDir))
      .filter((f) => f.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Saves a gate run. `lead.json` is always the latest run; every run is also kept under
 * `gate-runs/<stamp>.json` and never overwritten, so a re-check can be compared with what was true
 * before. A `lead.json` from before runs were kept is filed there first. The saved lead records the
 * previous run and what changed since (`previous`). An inconclusive run (`inconclusive`) is only kept
 * under `gate-runs/`, marked; it never replaces lead.json.
 */
export function writeLeadFile(lead: LeadFile): string {
  const file = leadJsonPath(lead.runDir);
  const runs = gateRunsDir(lead.runDir);
  fs.mkdirSync(runs, { recursive: true });
  const before = readLeadFile(lead.runDir);
  let previous: LeadFile['previous'] = null;
  if (before && before.checkedAt !== lead.checkedAt) {
    const name = `${before.runStamp ?? gateRunStamp(before.checkedAt)}.json`;
    if (!fs.existsSync(path.join(runs, name))) writeFileAtomic(path.join(runs, name), JSON.stringify(before, null, 2));
    previous = {
      checkedAt: before.checkedAt,
      file: path.join('gate-runs', name),
      changes: compareGateRuns(before, lead),
    };
  }
  const saved: LeadFile = { ...lead, previous };
  const text = JSON.stringify(saved, null, 2);
  const own = path.join(runs, `${lead.runStamp ?? gateRunStamp(lead.checkedAt)}.json`);
  writeFileAtomic(own, text);
  lead.previous = previous;
  // An inconclusive run is kept (marked) with the other runs, but lead.json stays the latest run
  // that concluded something, so review, teaser and approve never read a run that could not look.
  if (lead.inconclusive) return own;
  writeFileAtomic(file, text);
  return file;
}

/**
 * Saves a lead file whose facts were re-ordered but not re-checked: the same gate run, so it
 * replaces lead.json and that run's own copy, and leaves `previous` as it was.
 */
export function rewriteLeadFile(lead: LeadFile): string {
  const file = leadJsonPath(lead.runDir);
  const text = JSON.stringify(lead, null, 2);
  const own = path.join(gateRunsDir(lead.runDir), `${lead.runStamp ?? gateRunStamp(lead.checkedAt)}.json`);
  if (fs.existsSync(own)) writeFileAtomic(own, text);
  writeFileAtomic(file, text);
  return file;
}

/** The file a gate run is kept in under `gate-runs/`, written now when an older lead has none. */
export function keepGateRun(lead: LeadFile): string {
  const stamp = lead.runStamp ?? gateRunStamp(lead.checkedAt);
  const file = path.join(gateRunsDir(lead.runDir), `${stamp}.json`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(lead, null, 2));
  }
  return stamp;
}

/** A kept gate run by its stamp (the run a reviewer approved), or null. */
export function readGateRun(runDir: string, stamp: string): LeadFile | null {
  if (!/^[\w-]+$/.test(stamp)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(gateRunsDir(runDir), `${stamp}.json`), 'utf8')) as LeadFile;
  } catch {
    return null;
  }
}

export function readLeadFile(runDir: string): LeadFile | null {
  try {
    return JSON.parse(fs.readFileSync(leadJsonPath(runDir), 'utf8')) as LeadFile;
  } catch {
    return null;
  }
}
