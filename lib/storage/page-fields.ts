/**
 * Page fields set after the crawl (by the site-wide pass, over all pages). A page's batch file is
 * written once, during the crawl, before these are known, so a checkpoint keeps them in a side map
 * (`PAGE_FIELDS_FILE`, named in the manifest as `files.pageFields`) that every reader of the page
 * batches lays over the batch records.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

export const PAGE_FIELDS_FILE = 'page-fields.json.gz';

/** The fields kept: page segment, link depth and incoming-link counts. */
export const POST_CRAWL_PAGE_FIELDS = ['segment', 'linkDepth', 'incomingLinksCount', 'hasIncomingLinks'] as const;

export type PageFields = Record<string, Partial<Record<(typeof POST_CRAWL_PAGE_FIELDS)[number], unknown>>>;

/** Adds to `into` the post-crawl fields the pages carry now (a later value replaces an earlier one). */
export function collectPageFields(pages: Record<string, object | undefined>, into: PageFields): PageFields {
  for (const [url, page] of Object.entries(pages)) {
    if (!page) continue;
    const record = page as Record<string, unknown>;
    let fields: PageFields[string] | undefined;
    for (const key of POST_CRAWL_PAGE_FIELDS) {
      if (record[key] === undefined) continue;
      fields ??= into[url] ?? {};
      fields[key] = record[key];
    }
    if (fields) into[url] = fields;
  }
  return into;
}

/** Lays the side map over page records (keyed by URL); returns how many pages got fields. */
export function applyPageFields(pages: Record<string, object | undefined>, fields: PageFields | null): number {
  if (!fields) return 0;
  let applied = 0;
  for (const [url, values] of Object.entries(fields)) {
    const page = pages[url];
    if (!page || typeof values !== 'object' || values === null) continue;
    for (const key of POST_CRAWL_PAGE_FIELDS) {
      if (key in values) (page as Record<string, unknown>)[key] = values[key];
    }
    applied++;
  }
  return applied;
}

/** The run's side map, when its manifest names one; null otherwise or when it cannot be read. */
export function readPageFields(
  runDir: string,
  manifest: { files?: { pageFields?: unknown } } | null,
): PageFields | null {
  const name = manifest?.files?.pageFields;
  if (typeof name !== 'string') return null;
  const file = path.join(runDir, name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as PageFields;
  } catch {
    return null;
  }
}
