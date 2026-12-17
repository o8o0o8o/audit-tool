import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeScanQuality, type ScanQualityInput } from '../lib/model/scan-quality';

const run = (pages: ScanQualityInput['pages'], byError: Record<string, unknown> = {}) =>
  computeScanQuality({
    keyUrl: 'https://a.example/',
    pages,
    byError,
    sitemapTotal: null,
    sitemapCrawled: null,
    probesBlocked: 0,
    botProtection: null,
  });

void describe('scan quality: every page record is counted', () => {
  void it('pages answering 202 or 204 count as failed', () => {
    const q = run([
      { url: 'https://a.example/', status: 200 },
      { url: 'https://a.example/b', status: 202 },
      { url: 'https://a.example/c', status: 204 },
    ]);
    assert.equal(q.pagesFailed, 2);
    assert.equal(q.pagesRequested, 3);
  });

  void it('a 202 page listed under an error is counted once', () => {
    const q = run(
      [
        { url: 'https://a.example/', status: 200 },
        { url: 'https://a.example/b', status: 202 },
      ],
      { '202': ['https://a.example/b'] },
    );
    assert.equal(q.pagesFailed, 1);
    assert.equal(q.pagesRequested, 2);
  });

  void it('301 without redirectOnly, 206 and 304 count as failed; redirectOnly does not', () => {
    const q = run([
      { url: 'https://a.example/', status: 200 },
      { url: 'https://a.example/r', status: 301 },
      { url: 'https://a.example/p', status: 206 },
      { url: 'https://a.example/n', status: 304 },
      { url: 'https://a.example/moved', status: 301, redirectOnly: true },
    ]);
    assert.equal(q.pagesFailed, 3);
    assert.equal(q.pagesRequested, 4);
  });

  void it('a 503 in byError, a timeout and a page without a status give 3 failed', () => {
    const q = run(
      [
        { url: 'https://a.example/', status: 200 },
        { url: 'https://a.example/no-status' },
        { url: 'https://a.example/down', status: 503 },
      ],
      { '503': ['https://a.example/down'], timeout: ['https://a.example/slow'] },
    );
    assert.equal(q.pagesFailed, 3);
  });
});
