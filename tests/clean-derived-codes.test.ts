import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleDerivedCheckTypes } from '../lib/model/finding-codes';

void test('clean-derived-codes: only titles that today give untyped are stale, not re-derived codes', () => {
  const urlTitled = { code: 'failed-to-load', title: 'Failed to load https://x.test/a.js' };
  const rows = [
    { code: 'some-pages-have-ttfb-more-than-0ms', title: 'Some pages have TTFB more than 800ms' },
    { code: 'some-pages-have-fcp-more-than-0ms', title: 'Some pages have FCP more than 1800ms' },
    { code: 'favicon-smaller-than-8px', title: 'Favicon smaller than 48px' },
    urlTitled,
  ];
  assert.deepEqual(staleDerivedCheckTypes(rows), [urlTitled]);
});
