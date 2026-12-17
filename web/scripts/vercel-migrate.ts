import pg from 'pg';
import { runMigrations } from '../db/migrate';

/** Any fixed number shared by every deploy; two production builds close together migrate in turn. */
const MIGRATION_LOCK_KEY = 4_217_013;

interface LockClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
}

interface MigrateDeps {
  connect: (url: string) => Promise<LockClient>;
  migrate: (url: string) => Promise<void>;
  log: (message: string) => void;
  error: (err: unknown) => void;
}

type Env = Record<string, string | undefined>;

/** The address to migrate over on a production deploy (direct, not pooled), or null to skip. */
export function buildMigrationUrl(env: Env): string | null {
  if (env.VERCEL_ENV !== 'production') return null;
  const url = env.DATABASE_URL_UNPOOLED || env.DATABASE_URL;
  if (!url) throw new Error('production build: neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set');
  return url;
}

const defaultDeps: MigrateDeps = {
  connect: async (url) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    return client;
  },
  migrate: runMigrations,
  log: console.log,
  error: console.error,
};

export async function runVercelMigrate(env: Env, deps: MigrateDeps = defaultDeps): Promise<number> {
  let client: LockClient | undefined;
  try {
    const url = buildMigrationUrl(env);
    if (!url) {
      deps.log(`migrations skipped (VERCEL_ENV=${env.VERCEL_ENV ?? 'unset'})`);
      return 0;
    }
    client = await deps.connect(url);
    // Postgres applies lock_timeout to advisory-lock waits, so a hung deploy holding the lock fails this build.
    await client.query("set lock_timeout = '300s'");
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await deps.migrate(url);
    } finally {
      await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
    deps.log('migrations applied');
    return 0;
  } catch (err) {
    deps.error(err);
    return 1;
  } finally {
    await client?.end();
  }
}

if (require.main === module) {
  runVercelMigrate(process.env).then((code) => process.exit(code));
}
