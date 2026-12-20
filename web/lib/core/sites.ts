import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { and, asc, eq, sql } from 'drizzle-orm';
import { parse } from 'tldts';
import { hostNotFound, type HostLookup } from '@model/host-check';
import type { Db } from '../../db/client';
import { audits, siteAliases, sites } from '../../db/schema';
import { CoreError } from './errors';
import { requireInternal, type Principal } from './principal';
import { isPrivateAddress } from './webhooks';

export interface NormalizedTarget {
  /** The URL to audit: origin for site modes, the page URL (no fragment) for `page`. */
  url: string;
  /** Lower-case host, punycode for IDN, no port. */
  host: string;
  /** eTLD+1 from the Public Suffix List, private section included (acme.github.io is its own). */
  registrableDomain: string;
}

/** Parses what a person typed (with or without scheme) into a host and its registrable domain. */
export function normalizeTarget(raw: string, keepPath = false): NormalizedTarget {
  const text = raw.trim();
  if (!text) throw new CoreError('invalid_input', 'url is required');
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text.replace(/^\/\//, '')}`);
  } catch {
    throw new CoreError('invalid_input', 'url is not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new CoreError('invalid_input', 'url must use http or https');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const registrableDomain = registrableDomainOf(host);
  u.hash = '';
  return { url: keepPath ? u.toString() : u.origin, host, registrableDomain };
}

/**
 * A host that names this machine or a private network. By name only: a public name that resolves
 * to a private address is the crawler's check (`isFetchAllowed`).
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return true;
  return isIP(host) !== 0 && isPrivateAddress(host);
}

/**
 * Names reserved for testing (RFC 6761: `.example`, `.test`) never resolve, and platform tests and
 * local fixtures submit them, so DNS is not asked about them unless the caller passes a lookup.
 */
const RESERVED_TEST_NAME = /(^|\.)(example|test)$/;
const defaultLookup: HostLookup = async (h) => (RESERVED_TEST_NAME.test(h) ? undefined : dns.lookup(h));

/** Refuses a host that cannot be a site: no public suffix, or no such name in DNS. */
export async function assertSiteExists(host: string, lookup: HostLookup = defaultLookup): Promise<void> {
  if (await hostNotFound(host, { lookup }))
    throw new CoreError('invalid_input', `The site ${host} could not be found.`);
}

export function registrableDomainOf(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '');
  const info = parse(h, { allowPrivateDomains: true });
  if (info.isIp || h === 'localhost' || !info.domain) return h; // IPs, localhost, unknown suffixes: the host itself
  return info.domain;
}

/** Host as stored: lower-case, punycode, no trailing dot. Accepts a bare domain or a URL. */
export function normalizeHost(domainOrUrl: string): string {
  return normalizeTarget(domainOrUrl).host;
}

/** Finds the site for a host through its aliases, else by host; creates it when missing. */
export async function findOrCreateSite(
  db: Db,
  host: string,
): Promise<{ id: string; host: string; registrableDomain: string }> {
  const found = await findSiteByHost(db, host);
  if (found) return found;
  await db
    .insert(sites)
    .values({ host, registrableDomain: registrableDomainOf(host) })
    .onConflictDoNothing({ target: sites.host });
  const [row] = await db.select().from(sites).where(eq(sites.host, host));
  return { id: row!.id, host: row!.host, registrableDomain: row!.registrableDomain };
}

/**
 * Whether a lookup follows an alias row. A `redirect` alias is followed only when its site has an
 * audit not started by the public site of the site's own host or of one of its `www` / `manual`
 * aliases (no public scan makes those): public scans used to add redirect aliases, so one of
 * those may point someone else's host at the scanned site, and an
 * audit that reached the site through a redirect alias names that host, so it cannot vouch for it.
 */
export const followedAlias = sql`(${siteAliases.reason} <> 'redirect' or exists (
  select 1 from ${audits} va
  join ${sites} vs on vs.id = va.site_id
  where va.site_id = ${siteAliases.siteId} and va.source <> 'public'
    and lower(substring(va.target_url from '^[a-zA-Z]+://([^/:?#]+)')) in (
      select vs.host
      union all
      select vw.host from ${siteAliases} vw
      where vw.site_id = vs.id and vw.reason in ('www', 'manual')
    )
))`;

/**
 * The site of a host: the site whose own host it is, else the site it is a followed alias of. A
 * site's own row comes first, so an alias can never shadow a site that exists in its own right.
 */
export async function findSiteByHost(db: Db, host: string) {
  const [row] = await db
    .select({ id: sites.id, host: sites.host, registrableDomain: sites.registrableDomain })
    .from(sites)
    .where(eq(sites.host, host));
  if (row) return row;
  const [alias] = await db
    .select({ id: sites.id, host: sites.host, registrableDomain: sites.registrableDomain })
    .from(siteAliases)
    .innerJoin(sites, eq(sites.id, siteAliases.siteId))
    .where(and(eq(siteAliases.host, host), followedAlias));
  return alias ?? null;
}

/**
 * Resolves what an API caller calls a "domain" (§5): the host through aliases, then the host
 * itself, then any site with that registrable domain (the apex first, then the oldest).
 */
export async function resolveSites(db: Db, domain: string) {
  const host = normalizeHost(domain);
  const direct = await findSiteByHost(db, host);
  if (direct) return [direct];
  const reg = registrableDomainOf(host);
  return db
    .select({ id: sites.id, host: sites.host, registrableDomain: sites.registrableDomain })
    .from(sites)
    .where(eq(sites.registrableDomain, reg))
    .orderBy(sql`(${sites.host} = ${reg}) desc`, sql`(${sites.host} = ${'www.' + reg}) desc`, asc(sites.firstSeenAt));
}

/**
 * Records `host` as an alias of a site. An alias is only ever added: one that exists is never
 * pointed at another site, and a host that is a site of its own never becomes an alias of another.
 * So whoever can make an audit redirect cannot move a site's audits and results under their own.
 * Returns whether the alias was added.
 */
export async function addAlias(
  db: Db,
  host: string,
  siteId: string,
  reason: 'redirect' | 'www' | 'manual',
): Promise<boolean> {
  const [own] = await db.select({ id: sites.id }).from(sites).where(eq(sites.host, host));
  if (own) return false;
  const added = await db
    .insert(siteAliases)
    .values({ host, siteId, reason })
    .onConflictDoNothing({ target: siteAliases.host })
    .returning({ host: siteAliases.host });
  return added.length > 0;
}

export async function listAliases(db: Db, siteId: string): Promise<string[]> {
  const rows = await db
    .select({ host: siteAliases.host })
    .from(siteAliases)
    .where(and(eq(siteAliases.siteId, siteId), followedAlias));
  return rows.map((r) => r.host);
}

export interface RedirectAliasRow {
  alias_host: string;
  /** The site the alias points at. */
  site_id: string;
  site_host: string;
  /** The alias host's own site, when one exists: its own row wins every lookup. */
  own_site_id: string | null;
  /** Public scans of the site the alias points at. Public scans used to add redirect aliases. */
  public_audits: number;
  /** Whether lookups follow the alias (see `followedAlias`). */
  followed: boolean;
}

/**
 * Redirect aliases for review (read only): before aliases became add-only, a homepage redirect,
 * including one in a public scan, could make someone else's host an alias of the scanned site, or
 * re-point an existing alias. Such a row is ignored at lookup unless a non-public audit of the
 * site's own host (or its www / manual alias) vouches for it. Nothing is changed here; deleting a bad row by hand is cleanup.
 */
export async function listRedirectAliases(db: Db, principal: Principal): Promise<RedirectAliasRow[]> {
  requireInternal(principal);
  return db
    .select({
      alias_host: siteAliases.host,
      site_id: sites.id,
      site_host: sites.host,
      own_site_id: sql<string | null>`(select o.id from ${sites} o where o.host = ${siteAliases.host})`,
      public_audits: sql<number>`(select count(*)::int from ${audits} pa where pa.site_id = ${sites.id} and pa.source = 'public')`,
      followed: sql<boolean>`${followedAlias}`,
    })
    .from(siteAliases)
    .innerJoin(sites, eq(sites.id, siteAliases.siteId))
    .where(eq(siteAliases.reason, 'redirect'))
    .orderBy(asc(sites.host), asc(siteAliases.host));
}
