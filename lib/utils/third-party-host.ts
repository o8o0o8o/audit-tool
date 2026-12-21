/**
 * Substring rule shared by the third-party analyzer and Phase 3: www/apex twins are first-party,
 * an own subdomain only when the origin is the apex, and a look-alike such as `notexample.com`
 * counts as first-party for `example.com`.
 */
export function isThirdPartyHost(host: string, originHost: string): boolean {
  return !host.includes(originHost) && !originHost.includes(host);
}
