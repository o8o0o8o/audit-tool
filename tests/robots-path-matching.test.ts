import { describe, it } from 'node:test';
import assert from 'node:assert';
import { blockingRule } from '../lib/parsers/robots-parser';

const blocks = (pattern: string, path: string) => blockingRule(path, { allow: [], disallow: [pattern] }) === pattern;

void describe('robots path matching', () => {
  void it('treats * as a wildcard', () => {
    assert.ok(blocks('/x*y', '/x123y'));
  });

  void it('anchors the end on a trailing $', () => {
    assert.ok(blocks('/*.js$', '/a/app.js'));
    assert.ok(!blocks('/*.js$', '/a/app.js?v=1'));
  });

  void it('matches . and ? literally', () => {
    assert.ok(!blocks('/a.b', '/aXb'));
    assert.ok(blocks('/p?q', '/p?q=1'));
    assert.ok(!blocks('/p?q', '/pq'));
  });

  void it('matches a plain pattern as a prefix', () => {
    assert.ok(blocks('/private', '/private/x'));
    assert.ok(!blocks('/private', '/pub'));
  });
});
