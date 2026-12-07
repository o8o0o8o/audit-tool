import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse as parseHtml } from 'node-html-parser';
import { canonicalNamesPage, PaginationAnalyzer } from '../lib/analyzers/seo/pagination-analyzer';
import { SEVERITY } from '../lib/constants';
import type { ChromePage } from '../lib/types';

function rejected(): Promise<never> {
  const promise = Promise.reject(new Error('no browser in unit tests'));
  promise.catch(() => undefined);
  return promise;
}

const chromePage = new Proxy(
  {},
  { get: (_t, prop) => (prop === 'then' ? undefined : rejected) },
) as unknown as ChromePage;

void describe('paginated canonical and the page parameter', () => {
  void it('a canonical to page 1 is reported when the page number is in Page, start, offset or pagenum', () => {
    assert.equal(canonicalNamesPage('https://s.com/blog/', 'https://s.com/blog/?Page=3', 3), false);
    assert.equal(canonicalNamesPage('/products', 'https://s.com/products?start=24', 2), false);
    assert.equal(canonicalNamesPage('/list', 'https://s.com/list?offset=20', 2), false);
    assert.equal(canonicalNamesPage('/blog/', 'https://s.com/blog/?pagenum=3', 3), false);
  });

  void it('PaginationAnalyzer reports a ?Page=3 page whose canonical is page 1', async () => {
    const result = await PaginationAnalyzer.analyze(
      chromePage,
      parseHtml('<head><link rel="canonical" href="/blog/"></head>') as never,
      'https://s.com/blog/?Page=3',
    );
    const issue = result.issues.find((i) => i.message === 'Paginated page canonicals to different URL');
    assert.ok(issue, JSON.stringify(result.issues));
    assert.equal(issue.severity, SEVERITY.HIGH);
  });

  void it('a canonical that drops only i=0 still names the page', () => {
    assert.equal(canonicalNamesPage('/blog/?page=3', 'https://s.com/blog/?i=0&page=3', 3), true);
  });
});
