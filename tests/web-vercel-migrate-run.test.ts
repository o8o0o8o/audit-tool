import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { runVercelMigrate } from '../web/scripts/vercel-migrate';

const PROD = { VERCEL_ENV: 'production', DATABASE_URL_UNPOOLED: 'direct' };

function fakes(opts: { migrateFails?: boolean; lockFails?: boolean } = {}) {
  const calls: string[] = [];
  const errors: unknown[] = [];
  const deps = {
    connect: async (url: string) => {
      calls.push(`connect ${url}`);
      return {
        query: async (sql: string) => {
          calls.push(sql);
          if (opts.lockFails && sql.includes('pg_advisory_lock')) throw new Error('lock timeout');
        },
        end: async () => {
          calls.push('end');
        },
      };
    },
    migrate: async (url: string) => {
      calls.push(`migrate ${url}`);
      if (opts.migrateFails) throw new Error('bad migration');
    },
    log: () => {},
    error: (err: unknown) => {
      errors.push(err);
    },
  };
  return { calls, errors, deps };
}

void describe('runVercelMigrate', () => {
  void it('migrates under the advisory lock on production', async () => {
    const { calls, deps } = fakes();
    assert.equal(await runVercelMigrate(PROD, deps), 0);
    assert.deepEqual(calls, [
      'connect direct',
      "set lock_timeout = '300s'",
      'select pg_advisory_lock($1)',
      'migrate direct',
      'select pg_advisory_unlock($1)',
      'end',
    ]);
  });

  void it('returns 1 when the migration fails and still unlocks and closes', async () => {
    const { calls, errors, deps } = fakes({ migrateFails: true });
    assert.equal(await runVercelMigrate(PROD, deps), 1);
    assert.deepEqual(calls.slice(-2), ['select pg_advisory_unlock($1)', 'end']);
    assert.match(String(errors[0]), /bad migration/);
  });

  void it('returns 1 without migrating when the lock wait times out', async () => {
    const { calls, errors, deps } = fakes({ lockFails: true });
    assert.equal(await runVercelMigrate(PROD, deps), 1);
    assert.ok(!calls.some((c) => c.startsWith('migrate')));
    assert.equal(calls.at(-1), 'end');
    assert.match(String(errors[0]), /lock timeout/);
  });

  void it('opens no connection on a preview build', async () => {
    const { calls, deps } = fakes();
    assert.equal(await runVercelMigrate({ VERCEL_ENV: 'preview', DATABASE_URL: 'x' }, deps), 0);
    assert.deepEqual(calls, []);
  });
});
