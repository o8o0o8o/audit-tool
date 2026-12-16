/**
 * Runs as the first step of the Vercel build (web/vercel.json `buildCommand`): applies the
 * migrations to the production database before the new code goes live, so a deploy never serves
 * code that needs a schema the database does not have yet. A failed migration fails the build, and
 * the deploy before it stays live.
 *
 * Only on production builds (`VERCEL_ENV=production`) that have a database address: previews share
 * no database with production, and other Vercel projects built from this repository (the app from
 * before the platform) have none and are skipped. On the platform (`PLATFORM_MODE=production`) a
 * missing database address fails the build. Uses the unpooled address when there is one (DDL and the migrator's lock want a direct session).
 */
import { runMigrations } from '../db/migrate';

const env = process.env.VERCEL_ENV;
const mode = process.env.PLATFORM_MODE;
const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (env !== 'production' || (!url && mode !== 'production')) {
  console.log(
    `deploy-migrate: skipped (VERCEL_ENV=${env ?? 'unset'}, PLATFORM_MODE=${mode ?? 'unset'}, database ${url ? 'set' : 'not set'})`,
  );
  process.exit(0);
}
if (!url) {
  console.error('deploy-migrate: PLATFORM_MODE=production but neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set');
  process.exit(1);
}
runMigrations(url).then(
  () => console.log('deploy-migrate: migrations applied'),
  (err) => {
    console.error('deploy-migrate: failed', err);
    process.exit(1);
  },
);
