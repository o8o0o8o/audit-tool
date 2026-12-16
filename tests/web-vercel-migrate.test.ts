import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { buildMigrationUrl } from '../web/scripts/vercel-migrate';

void describe('buildMigrationUrl', () => {
  void it('uses the unpooled address on production', () => {
    assert.equal(
      buildMigrationUrl({ VERCEL_ENV: 'production', DATABASE_URL_UNPOOLED: 'direct', DATABASE_URL: 'pooled' }),
      'direct',
    );
  });

  void it('falls back to DATABASE_URL', () => {
    assert.equal(buildMigrationUrl({ VERCEL_ENV: 'production', DATABASE_URL: 'pooled' }), 'pooled');
  });

  void it('throws on production with no address', () => {
    assert.throws(() => buildMigrationUrl({ VERCEL_ENV: 'production' }), /DATABASE_URL/);
  });

  void it('skips preview and local builds', () => {
    assert.equal(buildMigrationUrl({ VERCEL_ENV: 'preview', DATABASE_URL: 'pooled' }), null);
    assert.equal(buildMigrationUrl({ DATABASE_URL: 'pooled' }), null);
  });
});
