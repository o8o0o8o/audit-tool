/**
 * Dev seed: a succeeded audit with a fixed id that stores both the print report and its PDF, so its run
 * page can be opened at /internal/audits/00000000-0000-4000-8000-0000000000a2. Safe to run again.
 *   yarn --cwd web seed:print-audit
 */
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from '../db/client';
import { artifacts, audits } from '../db/schema';
import { findOrCreateSite } from '../lib/core/sites';

const AUDIT_ID = '00000000-0000-4000-8000-0000000000a2';
const DOMAIN = 'print-seed.example';

async function main(): Promise<void> {
  const db = getDb();
  const site = await findOrCreateSite(db, DOMAIN);
  await db
    .insert(audits)
    .values({
      id: AUDIT_ID,
      siteId: site.id,
      mode: 'full',
      targetUrl: `https://${DOMAIN}`,
      profile: 'standard',
      profileHash: 'seed-print-audit',
      comparableKey: 'seed-print-audit',
      status: 'succeeded',
      source: 'internal',
      currentAttempt: 1,
      finishedAt: new Date(),
    })
    .onConflictDoUpdate({ target: audits.id, set: { status: 'succeeded' } });
  await db.delete(artifacts).where(eq(artifacts.auditId, AUDIT_ID));
  for (const kind of ['report_print_html', 'report_print_pdf'] as const) {
    const blobKey = `audits/${AUDIT_ID}/1/${kind === 'report_print_html' ? 'audit-report.print.html' : 'audit-report.print.pdf'}`;
    await db.insert(artifacts).values({ auditId: AUDIT_ID, kind, blobKey, bytes: 1, sha256: '0'.repeat(64) });
  }
  console.log(`seeded /internal/audits/${AUDIT_ID}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
