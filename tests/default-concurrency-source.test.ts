import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveConcurrency } from '../lib/args-parser';
import { CRAWL_SETTINGS } from '../lib/constants';

void describe('args parser', () => {
  void it('default concurrency has one source', () => {
    const source = readFileSync(join(__dirname, '../lib/args-parser.ts'), 'utf8');
    assert.doesNotMatch(source, /\bDEFAULT_CONCURRENCY\s*=/);
    const value = resolveConcurrency({ concurrency: 0, concurrencyExplicit: false, lead: false }, { maxSafe: 20 });
    assert.equal(value, CRAWL_SETTINGS.DEFAULT_CONCURRENCY);
  });
});
