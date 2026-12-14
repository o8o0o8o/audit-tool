/**
 * Shared reader/writer for the prospect list (`docs/gtm/companies.csv`).
 *
 * Two scripts write to this file: `scripts/audit-companies.ts` (the batch full audit, column
 * `has_audit`) and `scripts/lead-pipeline.ts` (stack, score and stage columns). A long run in one
 * must not undo a write made by the other, so every write here:
 *
 *   1. takes a lock file next to the CSV,
 *   2. re-reads the CSV from disk,
 *   3. changes only the named columns of the named rows,
 *   4. writes a temp file and renames it over the CSV (atomic on one filesystem).
 *
 * Rows are addressed by the `website` column. Unknown columns are appended to the header.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { orgDomain } from '../analyzers/site-checks/site-checks-types';

export const DEFAULT_COMPANIES_CSV = 'docs/gtm/companies.csv';
export const KEY_COLUMN = 'website';
/** Permanent stage: no pipeline command acts on such a row. */
export const DO_NOT_CONTACT = 'do_not_contact';

export type CompanyRecord = Record<string, string>;

export interface CompaniesTable {
  header: string[];
  /** Data rows, each padded to the header length; a blank line of the file is an empty array. */
  rows: string[][];
  eol: '\n' | '\r\n';
  /** The file started with a byte-order mark; it is written back. */
  bom?: boolean;
}

export interface CsvParse {
  rows: string[][];
  /** 1-based line on which each row starts. */
  lines: number[];
  /** The text ended inside a quoted field: everything after the opening quote was swallowed. */
  unterminated: boolean;
}

/**
 * RFC 4180: a quote opens a quoted field only at the start of a field; inside one, `""` is a quote.
 * A quote anywhere else is an ordinary character (`12" screens`), so it cannot swallow the rows after it.
 */
export function parseCsvDetailed(text: string): CsvParse {
  const rows: string[][] = [];
  const lines: number[] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let fieldStart = true;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else {
        if (c === '\n' || (c === '\r' && text[i + 1] !== '\n')) line++;
        field += c;
      }
    } else if (c === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else if (c === ',') {
      row.push(field);
      field = '';
      fieldStart = true;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      lines.push(rowLine);
      row = [];
      field = '';
      fieldStart = true;
      rowLine = ++line;
    } else {
      field += c;
      fieldStart = false;
    }
  }
  if (field || row.length || quoted) {
    row.push(field);
    rows.push(row);
    lines.push(rowLine);
  }
  return { rows, lines, unterminated: quoted };
}

export function parseCsv(text: string): string[][] {
  return parseCsvDetailed(text).rows;
}

const escapeField = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** An empty array is written as a blank line. */
export function serializeCsv(rows: string[][], eol: string = '\n'): string {
  return rows.map((r) => r.map(escapeField).join(',')).join(eol) + eol;
}

const isBlankLine = (r: string[]) => r.length === 0 || (r.length === 1 && r[0] === '');

/**
 * Reads the table and refuses one whose shape shows it was not read as written: a quote left open
 * at the end, or a row with more or fewer cells than the header. Reading such a file could hide rows
 * (a do_not_contact row among them) and writing it back would lose them, so both stop here.
 */
export function parseTable(text: string, source = 'CSV'): CompaniesTable {
  const bom = text.charCodeAt(0) === 0xfeff;
  const parsed = parseCsvDetailed(bom ? text.slice(1) : text);
  const header = parsed.rows[0] ?? [];
  const problems: string[] = [];
  if (parsed.unterminated) {
    problems.push(`a quoted field opened on line ${parsed.lines[parsed.lines.length - 1]} is never closed`);
  }
  const rows = parsed.rows.slice(1).map((r, i) => {
    if (isBlankLine(r)) return [];
    if (r.length !== header.length && problems.length < 5) {
      problems.push(`line ${parsed.lines[i + 1]} has ${r.length} cells, the header ${header.length}`);
    }
    const padded = r.slice();
    while (padded.length < header.length) padded.push('');
    return padded;
  });
  if (problems.length) {
    throw new Error(
      `${source} cannot be read safely (${problems.join('; ')}). Fix the file by hand; nothing was written.`,
    );
  }
  return { header, rows, eol: text.includes('\r\n') ? '\r\n' : '\n', bom };
}

export function readTable(csvPath: string = DEFAULT_COMPANIES_CSV): CompaniesTable {
  return parseTable(fs.readFileSync(csvPath, 'utf8'), csvPath);
}

export function toRecords(table: CompaniesTable): CompanyRecord[] {
  return table.rows
    .filter((row) => row.length)
    .map((row) => {
      const record: CompanyRecord = {};
      table.header.forEach((name, i) => (record[name] = row[i] ?? ''));
      return record;
    });
}

export function readCompanies(csvPath: string = DEFAULT_COMPANIES_CSV): CompanyRecord[] {
  return toRecords(readTable(csvPath));
}

/** `https://www.Example.com/path` → `example.com`. The value used for result folders. */
export function domainOf(website: string): string {
  return website
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '');
}

/**
 * `https://shop.Example.co.uk/` → `example.co.uk`: the company a do_not_contact mark belongs to, as
 * the platform's registrable domain (a built-in rule, so it may group more hosts, never fewer).
 */
export const companyDomainOf = (website: string): string => orgDomain(domainOf(website));

/** `example.com` → `https://example.com`; a value that already has a scheme is kept. */
export function originOf(website: string): string {
  const trimmed = website.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed.replace(/\/+$/, '') : `https://${trimmed.replace(/\/+$/, '')}`;
}

export const isDoNotContact = (record: CompanyRecord): boolean => record.stage?.trim() === DO_NOT_CONTACT;

/**
 * Company domains with at least one row marked do_not_contact. The mark belongs to the company, not
 * to the row: another row of it (another spelling of the website, a subdomain) is off limits too.
 */
export function doNotContactDomains(records: CompanyRecord[]): Set<string> {
  const out = new Set<string>();
  for (const r of records) if (r[KEY_COLUMN]?.trim() && isDoNotContact(r)) out.add(companyDomainOf(r[KEY_COLUMN]));
  return out;
}

/** The rows whose website normalises to this domain, in file order. */
export function rowsOfDomain(records: CompanyRecord[], domain: string): CompanyRecord[] {
  const want = domainOf(domain);
  return records.filter((r) => r[KEY_COLUMN]?.trim() && domainOf(r[KEY_COLUMN]) === want);
}

/**
 * Rows a pipeline command may act on: they have a website, and no row of their domain is marked
 * do-not-contact. Pass the whole list: a single row cannot show that another row of its domain is marked.
 */
export function actionable(records: CompanyRecord[]): CompanyRecord[] {
  const blocked = doNotContactDomains(records);
  return records.filter((r) => r[KEY_COLUMN]?.trim() && !blocked.has(companyDomainOf(r[KEY_COLUMN])));
}

/**
 * The row a one-domain command (`approve`, `mark`, `disclosed`…) acts on: the first row of the
 * domain, refused when any row of its company domain is marked do-not-contact. With `allowDoNotContact`
 * (for the mark itself) a partly marked domain is returned, with its first row not yet marked.
 */
export function findProspect(
  records: CompanyRecord[],
  domain: string | undefined,
  opts: { allowDoNotContact?: boolean } = {},
): { record: CompanyRecord; rows: CompanyRecord[] } | { error: string } {
  if (!domain?.trim()) return { error: 'A domain is required.' };
  const rows = rowsOfDomain(records, domain);
  if (!rows.length) return { error: `No row for ${domain}` };
  const unmarked = rows.find((r) => !isDoNotContact(r));
  if (opts.allowDoNotContact && unmarked) return { record: unmarked, rows };
  if (doNotContactDomains(records).has(companyDomainOf(domain)))
    return { error: `${domainOf(domain)} is marked do_not_contact; nothing is done for it.` };
  return { record: rows[0]!, rows };
}

export interface RowUpdate {
  website: string;
  values: Record<string, string>;
}

/**
 * Applies the updates to a table read from disk under the lock. A row marked do_not_contact, or any
 * row of a domain that has such a row, is not written at all (no column, not only `stage`): the mark
 * may have been set by hand or by another command after the caller read the list. The one write
 * such a domain still takes is the mark itself, so `mark <domain> do_not_contact` reaches every row.
 */
export function applyUpdates(
  table: CompaniesTable,
  updates: RowUpdate[],
): { table: CompaniesTable; missing: string[]; refused: string[] } {
  const header = table.header.slice();
  const rows = table.rows.map((r) => r.slice());
  const keyIndex = header.indexOf(KEY_COLUMN);
  if (keyIndex < 0) throw new Error(`CSV has no "${KEY_COLUMN}" column`);
  let stageIndex = header.indexOf('stage');
  const missing: string[] = [];
  const refused: string[] = [];
  const domainOfRow = (r: string[]) => companyDomainOf(r[keyIndex] ?? '');
  const isMarked = (r: string[]) => stageIndex >= 0 && r[stageIndex]?.trim() === DO_NOT_CONTACT;
  const blocked = new Set(rows.filter((r) => r[keyIndex]?.trim() && isMarked(r)).map(domainOfRow));

  for (const update of updates) {
    const matching = rows.filter((r) => r.length && r[keyIndex] === update.website);
    if (!matching.length) {
      missing.push(update.website);
      continue;
    }
    const marks = update.values.stage?.trim() === DO_NOT_CONTACT;
    const targets = matching.filter((r) => !isMarked(r) && (marks || !blocked.has(domainOfRow(r))));
    if (!targets.length) {
      refused.push(update.website);
      continue;
    }
    for (const [column, value] of Object.entries(update.values)) {
      let index = header.indexOf(column);
      if (index < 0) {
        header.push(column);
        index = header.length - 1;
        if (column === 'stage') stageIndex = index;
        for (const r of rows) if (r.length) r.push(''); // a blank line stays blank
      }
      for (const row of targets) row[index] = value;
    }
    if (marks) for (const row of targets) blocked.add(domainOfRow(row));
  }
  return { table: { header, rows, eol: table.eol, bom: table.bom }, missing, refused };
}

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 60_000;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(lock: string): boolean {
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    return age > LOCK_STALE_MS || (Number.isInteger(pid) && pid > 0 && !processAlive(pid));
  } catch {
    return false; // the holder released it between our two calls: just retry
  }
}

/** Runs `fn` while holding `<file>.lock`. A lock left by a dead process, or older than a minute, is taken over. */
export function withFileLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (lockIsStale(lock)) {
        fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Could not lock ${file}: another process holds ${lock}`, { cause: error });
      }
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Writes a temp file next to the target and renames it over the target (atomic on one filesystem),
 * so a crash mid-write leaves the old file, never half of the new one.
 */
export function writeFileAtomic(file: string, data: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeTableAtomic(csvPath: string, table: CompaniesTable): void {
  writeFileAtomic(csvPath, (table.bom ? '\ufeff' : '') + serializeCsv([table.header, ...table.rows], table.eol));
}

/**
 * Sets the given columns on the given rows and leaves everything else as it is on disk at the
 * moment of the write. Returns the websites that were not found.
 */
export function updateCompanies(csvPath: string, updates: RowUpdate[]): string[] {
  return writeCompanies(csvPath, updates).missing;
}

/** Websites an update did not reach: not in the list, or refused (a do_not_contact row or domain). */
export interface UpdateResult {
  missing: string[];
  refused: string[];
}

/** `updateCompanies`, also returning the websites whose rows refused the write. */
export function writeCompanies(csvPath: string, updates: RowUpdate[]): UpdateResult {
  if (!updates.length) return { missing: [], refused: [] };
  return withFileLock(csvPath, () => {
    const { table, missing, refused } = applyUpdates(readTable(csvPath), updates);
    writeTableAtomic(csvPath, table);
    return { missing, refused };
  });
}
