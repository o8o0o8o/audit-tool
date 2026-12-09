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

  void it('counts 1 for a missing, zero or fractional `pages`', () => {
    const agg = new ErrorAggregator();
    agg.addError('A', 'x', SEVERITY.LOW);
    agg.addError('A', 'y', SEVERITY.LOW, undefined, 0);
    agg.addError('A', 'z', SEVERITY.LOW, undefined, 2.5);
    assert.strictEqual(agg.getRawData().details.A.count, 3);
  });
});

void describe('overlapping reach (`pagesOverlap`)', () => {
  void it('keeps the larger count whichever order the entries arrive in', () => {
    const first = new ErrorAggregator();
    first.addError('B', 'site-wide restatement', SEVERITY.LOW, undefined, 8, true);
    first.addError('B', 'other validator', SEVERITY.LOW, undefined, 8, true);
    assert.strictEqual(first.getRawData().details.B.count, 8);

    const perPageFirst = new ErrorAggregator();
    for (let i = 0; i < 5; i++) perPageFirst.addError('C', `p${i}`, SEVERITY.LOW);
    perPageFirst.addError('C', 'site-wide restatement', SEVERITY.LOW, undefined, 5, true);
    assert.strictEqual(perPageFirst.getRawData().details.C.count, 5);

    const alone = new ErrorAggregator();
    alone.addError('D', 'site-wide', SEVERITY.LOW, undefined, 7, true);
    assert.strictEqual(alone.getRawData().details.D.count, 7);
  });
});

void describe('a resumed run re-runs the site-wide checks', () => {
  void it('does not count a site-wide entry with pages twice', () => {
    const first = new ErrorAggregator();
    for (let i = 0; i < 3; i++) first.addError('Pages with HTTP 404 errors', `https://x.com/${i}`, SEVERITY.HIGH);
    first.addError('Pages with HTTP 404 errors', '40 page(s) return HTTP 404', SEVERITY.HIGH, undefined, 40);
    assert.strictEqual(first.getRawData().details['Pages with HTTP 404 errors'].count, 43);

    // Saved, restored on --proceed, then the site-wide pass runs again.
    const resumed = new ErrorAggregator(JSON.parse(JSON.stringify(first.getData())));
    resumed.clearSiteWideReach();
    resumed.addError('Pages with HTTP 404 errors', '40 page(s) return HTTP 404', SEVERITY.HIGH, undefined, 40);
    const d = resumed.getRawData().details['Pages with HTTP 404 errors'];
    assert.strictEqual(d.count, 43);
    assert.strictEqual(d.examples.filter((e) => e.startsWith('40 page')).length, 1);
  });
});
