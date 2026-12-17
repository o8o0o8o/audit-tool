import { it } from 'node:test';
import assert from 'node:assert/strict';
import { REPORT_HEADERS } from '../web/lib/core/reports';

void it('report sandbox allows scripts, downloads and print, never the app origin', () => {
  const tokens = REPORT_HEADERS['Content-Security-Policy'].split(/\s+/);
  assert.equal(tokens[0], 'sandbox');
  for (const t of ['allow-scripts', 'allow-downloads', 'allow-modals']) assert.ok(tokens.includes(t), t);
  assert.ok(!tokens.includes('allow-same-origin'));
});
