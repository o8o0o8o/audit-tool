/**
 * Runs as the first step of the Vercel build (web/vercel.json `buildCommand`): applies the
 * migrations to the production database before the new code goes live, so a deploy never serves
 * code that needs a schema the database does not have yet. A failed migration fails the build, and
 * the deploy before it stays live.
 *
 * Only on production builds (`VERCEL_ENV=production`): previews share no database with production.
 * Uses the unpooled address when there is one (DDL and the migrator's lock want a direct session).
 */
import { runMigrations } from '../db/migrate';

const env = process.env.VERCEL_ENV;
if (env !== 'production') {
  console.log(`deploy-migrate: skipped (VERCEL_ENV=${env ?? 'unset'})`);
  process.exit(0);
}
const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!url) {
  console.error('deploy-migrate: neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set');
  process.exit(1);
}
runMigrations(url).then(
  () => console.log('deploy-migrate: migrations applied'),
  (err) => {
    console.error('deploy-migrate: failed', err);
    process.exit(1);
  },
);
