import { validateURL, isFetchAllowed, toSiteOrigin } from '../validators';
import { hostNotFound, type HostLookup } from './model/host-check';

/**
 * The `--sites` lines that can be audited, each checked as `--origin` is: a valid URL, a host
 * the audit may fetch, and a host that exists. Every dropped line is reported with a warning.
 */
export async function selectBatchSites(rawLines: string[], opts: { lookup?: HostLookup } = {}): Promise<string[]> {
  const urls: string[] = [];
  for (const rawLine of rawLines) {
    const line = toSiteOrigin(rawLine);
    const v = validateURL(line);
    if (!v.valid) {
      console.warn(`Skipping invalid site line: ${line} — ${v.error?.split('\n')[0]}`);
      continue;
    }
    const gate = isFetchAllowed(line);
    if (!gate.allowed) {
      console.warn(`Skipping blocked site line: ${line} — ${gate.reason}`);
      continue;
    }
    const host = new URL(line).hostname;
    if (await hostNotFound(host, opts)) {
      console.warn(`Skipping site line: ${line} — the site ${host} could not be found`);
      continue;
    }
    urls.push(line);
  }
  return urls;
}
