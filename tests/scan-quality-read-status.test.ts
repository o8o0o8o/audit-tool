import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeScanQuality, wasRead, type ScanQualityInput } from '../lib/model/scan-quality';

const run = (pages: ScanQualityInput['pages']) =>
  computeScanQuality({
    keyUrl: 'https://a.example/',
    pages,
    byError: {},
    sitemapTotal: null,
    sitemapCrawled: null,
    probesBlocked: 0,
    botProtection: null,
  });

void describe('scan quality: a page was read only when it answered 200', () => {
  for (const status of [202, 204]) {
    void it(`a run whose every page answered ${status} is blocked`, () => {
      assert.equal(wasRead({ status }), false);
      const q = run([
        { url: 'https://a.example/', status },
        { url: 'https://a.example/b', status },
      ]);
      assert.equal(q.pagesOk, 0);
      assert.equal(q.homepageRead, false);
      assert.equal(q.state, 'blocked');
    });
  }

  void it('a run of 200 pages is read', () => {
    const q = run([{ url: 'https://a.example/', status: 200 }]);
    assert.equal(q.pagesOk, 1);
    assert.equal(q.homepageRead, true);
    assert.equal(q.state, 'ok');
  });

  void it('a 200 kept only in statusCode is read', () => {
    assert.equal(wasRead({ statusCode: 200 }), true);
    assert.equal(run([{ url: 'https://a.example/', statusCode: 200 }]).homepageRead, true);
  });

  void it('a 200 homepage with 202 inner pages is not blocked', () => {
    const q = run([
      { url: 'https://a.example/', status: 200 },
      { url: 'https://a.example/b', status: 202 },
    ]);
    assert.equal(q.homepageRead, true);
    assert.notEqual(q.state, 'blocked');
  });
});
