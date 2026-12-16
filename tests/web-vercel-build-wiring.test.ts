import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

const readJson = (file: string) => JSON.parse(readFileSync(path.join(__dirname, '../web', file), 'utf8'));

void it('Vercel builds with the migration script before next build', () => {
  assert.equal(readJson('vercel.json').buildCommand, 'yarn vercel-build');
  assert.equal(readJson('package.json').scripts['vercel-build'], 'tsx scripts/vercel-migrate.ts && next build');
});
