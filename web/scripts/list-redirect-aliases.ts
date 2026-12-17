/**
 * Lists site aliases made by homepage redirects, for review (read only; nothing is changed).
 *   yarn --cwd web tsx scripts/list-redirect-aliases.ts [--json]
 *
 * Before aliases became add-only, a redirect, including one seen by a public scan, could make
 * another site's host an alias of the scanned site. A row no non-public audit of the site's own
 * host vouches for is ignored at lookup. Look hardest at rows whose host has a site of its own, or
 * whose target site has public scans. To remove one (optional cleanup):
 *   delete from site_aliases where host = '<alias host>';
 */
import { closeDb, getDb } from '../db/client';
import { internalPrincipal } from '../lib/core/principal';
import { listRedirectAliases } from '../lib/core/sites';

async function main(): Promise<void> {
  const rows = await listRedirectAliases(getDb(), internalPrincipal('cli'));
  if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 2));
  else if (!rows.length) console.log('No redirect aliases.');
  else {
    console.log('alias host -> site host (site id) | own site of the alias host | public scans of the site');
    for (const r of rows)
      console.log(
        `${r.alias_host} -> ${r.site_host} (${r.site_id}) | ${r.own_site_id ?? '-'} | ${r.public_audits}` +
          (r.followed ? '' : '   (ignored at lookup)') +
          (r.own_site_id || r.public_audits ? '   <- review' : ''),
      );
    console.log(`${rows.length} redirect alias(es).`);
  }
  await closeDb();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await closeDb();
  process.exit(1);
});
