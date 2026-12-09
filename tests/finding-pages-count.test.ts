import { describe, it } from 'node:test';
import assert from 'node:assert';
import { ErrorAggregator } from '../lib/utils/error-aggregator';
import { SEVERITY } from '../lib/constants';

void describe('a site-wide finding counts the pages it reaches', () => {
  void it('adds `pages` to the count instead of 1', () => {
    const agg = new ErrorAggregator();
    agg.addError(
      'Pages in sitemap are marked noindex',
      '80 page(s) are listed in sitemap but have noindex directive',
      SEVERITY.CRITICAL,
      undefined,
      80,
    );
    assert.strictEqual(agg.getRawData().details['Pages in sitemap are marked noindex'].count, 80);
  });

  void it('counts 1 for a missing or fractional `pages`, and 0 for a restatement (`pages: 0`)', () => {
    const agg = new ErrorAggregator();
    agg.addError('A', 'x', SEVERITY.LOW);
    agg.addError('A', 'y', SEVERITY.LOW, undefined, 0);
    agg.addError('A', 'z', SEVERITY.LOW, undefined, 2.5);
    assert.strictEqual(agg.getRawData().details.A.count, 2);
    assert.strictEqual(agg.getRawData().details.A.examples.length, 3);
  });
});

void describe('a restatement on its own', () => {
  void it('counts 1 when no other entry of the title came first', () => {
    const agg = new ErrorAggregator();
    agg.addError('B', 'site-wide', SEVERITY.LOW, undefined, 0);
    assert.strictEqual(agg.getRawData().details.B.count, 1);
  });
});
