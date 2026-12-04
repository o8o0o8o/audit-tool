/**
 * The crawler keeps every response header in memory. None may reach the saved page files: an error
 * page returns before the crawl-time strip, so the save step must drop them too. Where headers are
 * stored joined (repeated Set-Cookie), the platform's masking must hide every cookie, not the first.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { FileManager } from '../lib/storage/file-manager';
import { maskText } from '../lib/platform-worker/mask-secrets';
import type { PageInfo } from '../lib/types';

const o = 'https://x.com';

void describe('response headers in saved pages', () => {
  void it('an error page is saved without its response headers', async () => {
    const fm = new FileManager('x.com', mkdtempSync(join(tmpdir(), 'saved-headers-')), 'run');
    const pm = new ProgressManager(fm);
    const headers = {
      'content-type': 'text/html',
      'set-cookie': 'sid=abc123secret; Path=/; HttpOnly\nsecond=xyz789secret',
      'content-security-policy': "default-src 'self'; report-uri /csp-marker",
    };
    const url = `${o}/missing`;
    const results = {
      robots: {},
      sitemaps: { urls: { [url]: { loc: url } }, total: 1 },
      timing: {},
      pageData: {
        pages: { [url]: { url, status: 404, responseHeaders: headers, response: { headers } } as PageInfo },
        processedPages: new Set([url]),
        totalWithoutError: 0,
        totalWithError: 1,
        byError: { '404': [url] },
        attempts: {},
      },
      analysis: { overall: [], details: {}, bySeverity: {}, summary: {} },
    };
    pm.saveProgress(results as unknown as ProgressResults);
    await pm.waitForPendingFlush();

    const files = readdirSync(fm.pagesDir).filter((f) => f.endsWith('.json.gz'));
    assert.ok(files.length > 0, 'a batch file was written');
    const saved = files.map((f) => gunzipSync(readFileSync(join(fm.pagesDir, f))).toString()).join('\n');
    assert.match(saved, /missing/);
    for (const marker of ['abc123secret', 'xyz789secret', 'csp-marker', 'responseHeaders']) {
      assert.ok(!saved.includes(marker), `${marker} is not in the saved page`);
    }
  });
});

void describe('masking of joined Set-Cookie headers', () => {
  void it('masks every cookie of a "\\n"-joined Set-Cookie value in JSON', () => {
    const json = JSON.stringify({ 'set-cookie': 'sid=abc123secret; Path=/; HttpOnly\nsecond=xyz789secret' });
    const { text } = maskText(json);
    assert.ok(!text.includes('abc123secret'));
    assert.ok(!text.includes('xyz789secret'));
    assert.ok(text.includes('Path=/'), 'cookie attributes stay readable');
    assert.doesNotThrow(() => JSON.parse(text), 'masked text is still JSON');
  });

  void it('masks every cookie in a name/value header pair', () => {
    const json = JSON.stringify([{ name: 'set-cookie', value: 'a=first111secret\nb=second222secret' }]);
    const { text } = maskText(json);
    assert.ok(!text.includes('first111secret'));
    assert.ok(!text.includes('second222secret'));
    assert.doesNotThrow(() => JSON.parse(text));
  });

  void it('an Authorization value still ends at an escape', () => {
    const json = JSON.stringify({ authorization: 'Bearer abcdefgh12345678\nnot-part-of-it' });
    const { text } = maskText(json);
    assert.ok(!text.includes('abcdefgh12345678'));
    assert.ok(text.includes('\\nnot-part-of-it'));
    assert.doesNotThrow(() => JSON.parse(text));
  });
});
