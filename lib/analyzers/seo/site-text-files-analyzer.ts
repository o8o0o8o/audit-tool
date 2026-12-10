/**
 * Site text files analyzer: security.txt (RFC 9116) and ads.txt / app-ads.txt (IAB).
 * Each file is fetched once per audit, before the crawl.
 */

import { DEFAULT_USER_AGENT, SEVERITY } from '../../constants';
import { blockedResponseReason } from '../../utils/blocked-fetch';
import { followRedirects } from '../../crawler/home-redirect';
import type { SiteCheckResult } from '../site-checks/site-checks-types';
import type { Issue, PageInfo, SiteTextFileInfo, SiteTextFilesData } from '../../types';

const FETCH_TIMEOUT_MS = 10000;
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export interface TextFileFetch {
  /** true = served, false = absent (4xx, HTML soft-404, cross-host redirect), undefined = not
   *  checked: network error, 5xx, a redirect hop the SSRF guard refused, or a blocked request */
  found: boolean | undefined;
  body: string;
  contentType: string;
  /** Why the request was blocked (refusal or bot challenge), when that is why `found` is undefined. */
  blocked?: string;
}

export function looksLikeHtml(body: string, contentType = ''): boolean {
  if (/text\/html/i.test(contentType)) return true;
  return /^\s*(?:<!doctype|<html)/i.test(body);
}

/** Hosts match when equal after stripping one leading `www.`. */
export function sameSiteHost(a: string, b: string): boolean {
  const norm = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return norm(a) === norm(b);
}

/**
 * Fetch a site text file. Redirects are followed by hand so every hop passes the SSRF guard, with
 * a browser user agent (many firewalls refuse Node's). A refusal or bot challenge says nothing
 * about the file: it is not checked (`blocked`), never "missing"; so is a server error.
 */
export async function fetchTextFile(url: string): Promise<TextFileFetch> {
  const notChecked = (contentType = '', blocked?: string): TextFileFetch => ({
    found: undefined,
    body: '',
    contentType,
    ...(blocked ? { blocked } : {}),
  });
  let final: Awaited<ReturnType<typeof followRedirects>>;
  let requested: URL;
  try {
    requested = new URL(url);
    final = await followRedirects(requested, requested.hostname, fetch, {
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'text/plain,*/*;q=0.8' },
      timeoutMs: FETCH_TIMEOUT_MS,
    });
  } catch {
    return notChecked();
  }
  if (!final) return notChecked();
  const { response } = final;
  const contentType = response.headers.get('content-type') ?? '';
  const blocked = blockedResponseReason(response.status, response.headers);
  if (blocked || response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    return notChecked(contentType, blocked ?? undefined);
  }
  if (!response.ok || !sameSiteHost(final.url.hostname, requested.hostname)) {
    await response.body?.cancel().catch(() => undefined);
    return { found: false, body: '', contentType };
  }
  let body: string;
  try {
    body = await response.text();
  } catch {
    return notChecked(contentType);
  }
  if (looksLikeHtml(body, contentType)) {
    // Only an HTML answer can be a challenge page; a text file naming a bot-protection vendor is not.
    const challenge = blockedResponseReason(response.status, response.headers, body);
    return challenge ? notChecked(contentType, challenge) : { found: false, body: '', contentType };
  }
  return { found: true, body, contentType };
}

/**
 * security.txt at `/.well-known/`, else at the legacy `/security.txt` — tried also when
 * `/.well-known/` was blocked or failed, since the legacy file may still be served. `legacyOnly`
 * needs `/.well-known/` to be known missing, not just unread. Shared with Phase 3's re-check.
 */
export async function fetchSecurityTxt(
  origin: string,
  fetchFile: (url: string) => Promise<TextFileFetch> = fetchTextFile,
): Promise<{ file: TextFileFetch; url: string; legacyOnly: boolean }> {
  const wellKnownUrl = `${origin}/.well-known/security.txt`;
  const wellKnown = await fetchFile(wellKnownUrl);
  if (wellKnown.found === true) return { file: wellKnown, url: wellKnownUrl, legacyOnly: false };
  const legacyUrl = `${origin}/security.txt`;
  const legacy = await fetchFile(legacyUrl);
  if (legacy.found === true) return { file: legacy, url: legacyUrl, legacyOnly: wellKnown.found === false };
  // Neither served: missing only when /.well-known/ is known missing; otherwise its state decides.
  return wellKnown.found === false
    ? { file: legacy, url: legacyUrl, legacyOnly: false }
    : { file: wellKnown, url: wellKnownUrl, legacyOnly: false };
}

/** Where a site text file is looked for, and the label of its row in the Domain & Exposure table. */
const TEXT_FILE_ROWS: Array<[keyof SiteTextFilesData, string, string]> = [
  ['securityTxt', 'security-txt', 'security.txt'],
  ['adsTxt', 'ads-txt', 'ads.txt'],
  ['appAdsTxt', 'app-ads-txt', 'app-ads.txt'],
];

/**
 * The first crawled page with a detected ad network, or undefined. ads.txt matters only then:
 * the same rule decides the "ads.txt missing" finding and whether its row is shown.
 * `totalAds` alone is ignored: its generic selectors match ad-free markup.
 */
export function firstAdNetworkPage(pages: Record<string, PageInfo>): [string, PageInfo] | undefined {
  return Object.entries(pages).find(([, p]) => (p.adDensityData?.adNetworks?.length ?? 0) > 0);
}

/**
 * "Not checked" rows for the site text files whose fetch gave no answer, so a blocked or failed
 * fetch is shown rather than read as "no finding, so fine". Files that were read add no row, and
 * ads.txt / app-ads.txt get one only on a site with a detected ad network. These rows never make
 * the scan partial (see `countRefusedProbes`): a static host that answers 403 for every missing
 * file is not refusing the audit.
 */
export function siteTextFileChecks(
  files: SiteTextFilesData | null | undefined,
  pages: Record<string, PageInfo>,
): SiteCheckResult[] {
  const rows: SiteCheckResult[] = [];
  const showsAds = firstAdNetworkPage(pages) !== undefined;
  for (const [key, id, label] of TEXT_FILE_ROWS) {
    const info = files?.[key];
    if (!info || info.found !== undefined) continue;
    if (key !== 'securityTxt' && !showsAds) continue;
    rows.push({
      id,
      label,
      status: 'skipped',
      note: info.blocked ? `Not checked (blocked): ${info.blocked}` : 'Not checked: the file could not be fetched',
    });
  }
  return rows;
}

/** Strip an OpenPGP cleartext-signature wrapper (RFC 4880 §7); the signature is not verified. */
export function stripPgpCleartext(body: string): string {
  if (!/^\s*-----BEGIN PGP SIGNED MESSAGE-----/.test(body)) return body;
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let i = lines.findIndex((l) => l.startsWith('-----BEGIN PGP SIGNED MESSAGE-----')) + 1;
  while (i < lines.length && lines[i].trim() !== '') i++;
  i++;
  const out: string[] = [];
  for (; i < lines.length; i++) {
    if (lines[i].startsWith('-----BEGIN PGP SIGNATURE-----')) break;
    out.push(lines[i].startsWith('- ') ? lines[i].slice(2) : lines[i]);
  }
  return out.join('\n');
}

export interface ParsedSecurityTxt {
  fields: Record<string, string[]>;
}

export function parseSecurityTxt(body: string): ParsedSecurityTxt {
  const fields: Record<string, string[]> = {};
  for (const raw of stripPgpCleartext(body).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    (fields[key] ??= []).push(m[2].trim());
  }
  return { fields };
}

/** Findings for a served security.txt body. */
export function securityTxtIssues(body: string, contentType: string, now: Date, legacyOnly: boolean): Issue[] {
  const issues: Issue[] = [];
  const { fields } = parseSecurityTxt(body);
  if (!fields.contact?.length) {
    issues.push({
      message: 'security.txt has no Contact field',
      detail: 'RFC 9116 requires at least one Contact field (mailto: or https: URL) so researchers can report vulnerabilities.',
      severity: SEVERITY.MEDIUM,
    });
  }
  const expiresRaw = fields.expires?.[0];
  const expires = expiresRaw ? Date.parse(expiresRaw) : NaN;
  if (Number.isNaN(expires) || expires <= now.getTime()) {
    issues.push({
      message: 'security.txt Expires field is missing, invalid or in the past',
      detail: expiresRaw
        ? `Expires is "${expiresRaw}". RFC 9116 requires a valid future ISO 8601 date.`
        : 'RFC 9116 requires an Expires field with a future ISO 8601 date.',
      severity: SEVERITY.MEDIUM,
    });
  } else if (expires - now.getTime() > ONE_YEAR_MS) {
    issues.push({
      message: 'security.txt Expires is more than a year ahead',
      detail: `Expires is "${expiresRaw}". RFC 9116 recommends an Expires less than a year in the future.`,
      severity: SEVERITY.LOW,
    });
  }
  if (!/^text\/plain/i.test(contentType.trim())) {
    issues.push({
      message: 'security.txt is not served as text/plain',
      detail: `Content-Type is "${contentType || '(none)'}"; RFC 9116 requires text/plain.`,
      severity: SEVERITY.LOW,
    });
  }
  if (legacyOnly) {
    issues.push({
      message: 'security.txt found only at the legacy /security.txt location',
      detail: 'Serve it at /.well-known/security.txt; the root location is legacy only.',
      severity: SEVERITY.LOW,
    });
  }
  return issues;
}

const ADS_VARIABLE = /^[A-Za-z_-]+\s*=/;
const ADS_RECORD = /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\s*,\s*[^,\s]+\s*,\s*(?:DIRECT|RESELLER)\s*(?:,\s*[^,\s]+\s*)?$/i;

/** Returns the 1-based numbers and text of invalid record lines. */
export function validateAdsTxtLines(body: string): { line: number; text: string }[] {
  const invalid: { line: number; text: string }[] = [];
  body.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line || ADS_VARIABLE.test(line)) return;
    if (!ADS_RECORD.test(line)) invalid.push({ line: idx + 1, text: raw.trim() });
  });
  return invalid;
}

function adsIssue(file: 'ads.txt' | 'app-ads.txt', invalid: { line: number; text: string }[]): Issue {
  const sample = invalid
    .slice(0, 5)
    .map((l) => `line ${l.line}: ${l.text}`)
    .join('; ');
  return {
    message: `${file} has invalid record lines`,
    detail: `${invalid.length} line(s) do not match "domain, publisher-id, DIRECT|RESELLER[, cert-id]": ${sample}`,
    severity: SEVERITY.LOW,
  };
}

export class SiteTextFilesAnalyzer {
  static async analyzeSecurityTxt(origin: string, now: Date = new Date()) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const info: SiteTextFileInfo = { found: undefined };

    const { file, url, legacyOnly } = await fetchSecurityTxt(origin);
    info.found = file.found;
    if (file.found === true) info.url = url;
    if (file.blocked) info.blocked = file.blocked;

    if (file.found === false) {
      issues.push({
        message: 'security.txt missing',
        detail: 'No /.well-known/security.txt found. RFC 9116 security.txt tells researchers how to report vulnerabilities.',
        severity: SEVERITY.LOW,
      });
    } else if (file.found === true) {
      issues.push(...securityTxtIssues(file.body, file.contentType, now, legacyOnly));
    }
    return { issues, warnings, info };
  }

  static async analyzeAdsTxt(origin: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const [ads, appAds] = await Promise.all([
      fetchTextFile(`${origin}/ads.txt`),
      fetchTextFile(`${origin}/app-ads.txt`),
    ]);
    const adsTxt: SiteTextFileInfo = { found: ads.found, ...(ads.blocked ? { blocked: ads.blocked } : {}) };
    const appAdsTxt: SiteTextFileInfo = {
      found: appAds.found,
      ...(appAds.blocked ? { blocked: appAds.blocked } : {}),
    };
    if (ads.found) {
      const invalid = validateAdsTxtLines(ads.body);
      adsTxt.invalidLines = invalid.length;
      if (invalid.length) issues.push(adsIssue('ads.txt', invalid));
    }
    if (appAds.found) {
      const invalid = validateAdsTxtLines(appAds.body);
      appAdsTxt.invalidLines = invalid.length;
      if (invalid.length) issues.push(adsIssue('app-ads.txt', invalid));
    }
    return { issues, warnings, info: { adsTxt, appAdsTxt } };
  }
}
