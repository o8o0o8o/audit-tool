import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pageStatus } from '../lib/utils/page-status';
import { computePageCounts } from '../lib/utils/page-counts';

void describe('pageStatus', () => {
  void it('reads status, then statusCode, else undefined', () => {
    assert.equal(pageStatus({ status: 404 }), 404);
    assert.equal(pageStatus({ statusCode: 500 }), 500);
    assert.equal(pageStatus({}), undefined);
    assert.equal(pageStatus(null), undefined);
    assert.equal(pageStatus(undefined), undefined);
  });

  void it('status wins when both are set', () => {
    assert.equal(pageStatus({ status: 200, statusCode: 404 }), 200);
  });
});

void describe('page counts with either status field', () => {
  void it('counts status-only and statusCode-only 200 pages as successful', () => {
    const counts = computePageCounts(
      { a: { status: 200 }, b: { statusCode: 200 }, c: { statusCode: 404 }, d: {} },
      {},
    );
    assert.equal(counts.crawled, 4);
    assert.equal(counts.successful, 2);
    assert.equal(counts.withErrors, 2);
  });
});
