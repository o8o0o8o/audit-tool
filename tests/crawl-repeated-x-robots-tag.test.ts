import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { responseHeaderMap, xRobotsDirectives } from '../lib/utils';

const source = (...path: string[]) => readFileSync(join(__dirname, '..', ...path), 'utf8');

void describe('repeated X-Robots-Tag headers in the crawl', () => {
  void it('the crawl joins repeated X-Robots-Tag headers with a newline', () => {
    const headers = responseHeaderMap([
      { name: 'X-Robots-Tag', value: 'GPTBot: noindex' },
      { name: 'X-Robots-Tag', value: 'noindex' },
      { name: 'Strict-Transport-Security', value: 'max-age=31536000' },
    ]);
    assert.deepEqual(xRobotsDirectives(headers['x-robots-tag']), new Set(['noindex']));
    assert.deepEqual(xRobotsDirectives('gptbot: noindex, noindex'), new Set());
    assert.equal(headers['strict-transport-security'], 'max-age=31536000');

    const crawler = source('lib', 'crawler', 'crawler-engine.ts');
    assert.match(crawler, /responseHeaderMap\(await withTimeout\(response\.headersArray\(\)/);
    assert.match(crawler, /Object\.assign\(responseHeaders, response\.headers\(\)\)/);
    assert.doesNotMatch(source('lib', 'phase3', 'live-verifier.ts'), /function responseHeaderMap/);
  });
});
