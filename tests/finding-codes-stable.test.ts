import { it } from 'node:test';
import assert from 'node:assert';
import { CHECK_TYPE_ALIASES, deriveCode } from '../lib/model/finding-codes';

void it('finding codes stay as stored, only the numbers are fixed', () => {
  const cases: [string, string, number[]][] = [
    ['Some pages have TTFB more than 800ms', 'some-pages-have-ttfb-more-than-0ms', [800]],
    ['Some pages have FCP more than 1800ms', 'some-pages-have-fcp-more-than-0ms', [1800]],
    ['Some pages have LCP more than 2500ms', 'some-pages-have-lcp-more-than-0ms', [2500]],
    ['Some pages have INP more than 200ms', 'some-pages-have-inp-more-than-0ms', [200]],
    ['Favicon smaller than 48px', 'favicon-smaller-than-8px', [48]],
    ['Page size more than 6MB', 'page-size-more-than-6mb', [6]],
  ];
  for (const [title, code, numbers] of cases) {
    const d = deriveCode(title);
    assert.strictEqual(d.code, code, title);
    assert.deepStrictEqual(d.params.numbers, numbers, title);
  }
  assert.strictEqual(Object.keys(CHECK_TYPE_ALIASES).length, 0);
});
