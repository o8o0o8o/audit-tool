import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { isUniqueViolation } from '../web/lib/core/audits';

const source = (file: string) => readFileSync(path.join(__dirname, '../web/lib/core', file), 'utf8');

void describe('isUniqueViolation', () => {
  void it('lives in audits.ts and the reaper imports it', () => {
    assert.match(source('audits.ts'), /export (const|function) isUniqueViolation/);
    const reaper = source('reaper.ts');
    assert.match(reaper, /import \{[^}]*\bisUniqueViolation\b[^}]*\} from '\.\/audits'/);
    assert.doesNotMatch(reaper, /const isUniqueViolation/);
  });

  void it('detects 23505 on the error or its cause', () => {
    assert.equal(isUniqueViolation({ code: '23505' }), true);
    assert.equal(isUniqueViolation({ cause: { code: '23505' } }), true);
    assert.equal(isUniqueViolation({}), false);
  });
});
