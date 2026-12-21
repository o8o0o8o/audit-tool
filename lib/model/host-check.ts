/**
 * Whether a typed host can be a site at all: it has a public suffix and its name is in DNS.
 * Shared by the platform's submit paths and the CLI. No HTTP request is made, so a site that
 * refuses bots (401/403/429, a challenge) is never turned away here.
 */
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { parse } from 'tldts';

export type HostLookup = (host: string) => Promise<unknown>;
export type HostResolution = 'ok' | 'not-found' | 'unknown';

const NOT_FOUND_CODES = new Set(['ENOTFOUND', 'ENODATA']);

/** Lower-case, one trailing dot dropped, IDN as punycode. */
function normalizeHost(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '');
  try {
    return new URL(`http://${h}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return h;
  }
}

/** IP literals and `localhost` name no public site and are judged elsewhere. */
export function isLocalOrIpHost(host: string): boolean {
  const h = normalizeHost(host);
  return isIP(h) !== 0 || h === 'localhost' || h.endsWith('.localhost');
}

export function hostHasPublicSuffix(host: string): boolean {
  const h = normalizeHost(host);
  if (isLocalOrIpHost(h)) return true;
  return parse(h, { allowPrivateDomains: true }).domain !== null;
}

/** `not-found` only when DNS says the name does not exist; any other failure or a timeout is `unknown`. */
export async function resolveHost(
  host: string,
  { lookup = (h: string) => dns.lookup(h), timeoutMs = 3000 }: { lookup?: HostLookup; timeoutMs?: number } = {},
): Promise<HostResolution> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<HostResolution>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
  });
  const answer = lookup(normalizeHost(host)).then(
    (): HostResolution => 'ok',
    (err: unknown): HostResolution =>
      NOT_FOUND_CODES.has((err as { code?: string })?.code ?? '') ? 'not-found' : 'unknown',
  );
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** True when the host cannot be a site: no public suffix, or DNS says the name does not exist. */
export async function hostNotFound(
  host: string,
  opts: { lookup?: HostLookup; timeoutMs?: number } = {},
): Promise<boolean> {
  if (isLocalOrIpHost(host)) return false;
  if (!hostHasPublicSuffix(host)) return true;
  return (await resolveHost(host, opts)) === 'not-found';
}
