import { it } from 'node:test';
import assert from 'node:assert';
import { ErrorAggregator } from '../lib/utils/error-aggregator';
import { SEVERITY } from '../lib/constants';

const TITLE = 'Tracking cookies without consent banner';

void it('small audits never count more pages than were crawled', () => {
  const four = new ErrorAggregator();
  for (let i = 0; i < 5; i++) four.addError(TITLE, `https://x.test/${i}`, SEVERITY.HIGH);
  four.collapseSiteLevelFindings(4);
  const d4 = four.getRawData().details[TITLE];
  assert.strictEqual(d4.count, 4);
  assert.strictEqual(d4.siteWide, undefined);

  const one = new ErrorAggregator();
  one.addError(TITLE, 'https://x.test/', SEVERITY.HIGH);
  one.addError(TITLE, 'site-wide', SEVERITY.HIGH);
  one.collapseSiteLevelFindings(1);
  assert.strictEqual(one.getRawData().details[TITLE].count, 1);
});
