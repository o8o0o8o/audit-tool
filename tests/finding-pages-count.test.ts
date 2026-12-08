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

  void it('ignores a missing, zero or fractional `pages`', () => {
    const agg = new ErrorAggregator();
    agg.addError('A', 'x', SEVERITY.LOW);
    agg.addError('A', 'y', SEVERITY.LOW, undefined, 0);
    agg.addError('A', 'z', SEVERITY.LOW, undefined, 2.5);
    assert.strictEqual(agg.getRawData().details.A.count, 3);
  });
});
