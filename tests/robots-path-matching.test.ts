import { readFileSync } from 'node:fs';
import path from 'node:path';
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

  void it('keeps a $ that is not last as a literal', () => {
    assert.ok(blocks('/a$b', '/a$b/x'));
    assert.ok(!blocks('/a$b', '/ab'));
  });

  void it('matches every path with * or /*, and reads ** as *', () => {
    assert.ok(blocks('*', '/anything'));
    assert.ok(blocks('/*', '/a/b'));
    assert.ok(blocks('/a**b', '/axyzb'));
    assert.ok(!blocks('/a**b', '/axyz'));
  });

  void it('anchors /*.js$ on the whole path', () => {
    assert.ok(blocks('/*.js$', '/a.js'));
    assert.ok(!blocks('/*.js$', '/a.js?x'));
  });

  void it('answers a pattern over 500 characters', () => {
    const long = '/' + 'p'.repeat(600);
    assert.ok(blocks(long, long + '/x'));
    assert.ok(!blocks(long, '/p'));
  });
});

void describe('robots matcher linear', () => {
  void it('robots matcher linear: pathMatches builds no regex', () => {
    const src = readFileSync(path.join(__dirname, '../lib/parsers/robots-parser.ts'), 'utf8');
    const start = src.indexOf('function pathMatches(');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    assert.ok(start >= 0);
    assert.ok(!/RegExp/.test(body));
  });

  void it('robots matcher linear: many wildcards answer quickly', () => {
    const pattern = '/' + 'a*'.repeat(200) + 'b';
    const t0 = Date.now();
    assert.ok(!blocks(pattern, '/' + 'a'.repeat(2000)));
    assert.ok(blocks(pattern, '/' + 'a'.repeat(2000) + 'b'));
    assert.ok(Date.now() - t0 < 2000);
  });
});
