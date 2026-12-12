import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../lib/args-parser';

void describe('args parser', () => {
  void it('stray prototype words are unknown arguments', () => {
    for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const parsed = parseArgs(['--origin=https://example.com', word]);
      assert.ok(parsed.errors.some((e) => e.includes(word)), `${word}: ${parsed.errors.join(' | ')}`);
      assert.ok(!parsed.warnings.some((w) => w.includes('removed')), `${word}: ${parsed.warnings.join(' | ')}`);
    }
  });
});
