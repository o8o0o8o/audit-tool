import { describe, it } from 'node:test';
import assert from 'node:assert';
import { deriveCode } from '../lib/model/finding-codes';
import { categorize } from '../lib/phase2/categorize';
import { ErrorAggregator } from '../lib/utils/error-aggregator';
import { SEVERITY } from '../lib/constants';

void describe('audit accuracy fixes', () => {
  void it('keeps a millisecond threshold whole in finding params', () => {
    const d = deriveCode('Some pages have FCP more than 1800ms');
    assert.deepStrictEqual(d.params.numbers, [1800]);
    assert.deepStrictEqual(deriveCode('Some pages have TTFB more than 800ms').params.numbers, [800]);
    assert.deepStrictEqual(deriveCode('Some pages have CLS more than 0.1').params.numbers, [0.1]);
    assert.strictEqual(deriveCode('Some pages have more than 10 H2 tags').code, 'some-pages-have-more-than-h2-tags');
  });

  void it('files axe findings under accessibility, whatever words the rule uses', () => {
    assert.strictEqual(categorize('Accessibility (axe): Images must have alternative text'), 'accessibility');
    assert.strictEqual(categorize('Accessibility (axe): Select element must have an accessible name'), 'accessibility');
  });

  void it('never reports a site-level finding on more pages than were crawled', () => {
    const agg = new ErrorAggregator();
    for (let i = 0; i < 6; i++) agg.addError('Tracking cookies without consent banner', `<a href="https://x.test/${i}">p</a>`, SEVERITY.HIGH);
    // a site-wide validator adds one more row under the same title
    agg.addError('Tracking cookies without consent banner', 'site-wide', SEVERITY.HIGH);
    agg.collapseSiteLevelFindings(6);
    const d = agg.getRawData().details['Tracking cookies without consent banner'];
    assert.ok(d.count <= 6, `count ${d.count}`);
    assert.strictEqual(d.siteWide?.pages, 6);
  });
});
