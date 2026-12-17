import { describe, it } from 'node:test';
import assert from 'node:assert';
import { collectVisualOverlays } from '../lib/crawler/visual-overlay-collector';
import type { ChromePage } from '../lib/types';

void describe('collectVisualOverlays render-blocking fallback', () => {
  void it('keeps the overlays when only the render-blocking evaluate fails', async () => {
    const collected = {
      viewport: { width: 414, height: 896 },
      document: { width: 414, height: 2000 },
      pageMeta: { title: 'Home', description: '' },
      head: {},
      schema: { types: [], snippet: '' },
      kinds: {},
    };
    let calls = 0;
    const page = {
      evaluate: () => {
        calls++;
        return calls === 1 ? Promise.resolve(collected) : Promise.reject(new Error('context destroyed'));
      },
    } as unknown as ChromePage;

    const overlays = await collectVisualOverlays(page, 'https://ex.com/', []);
    assert.ok(overlays);
    assert.strictEqual(calls, 2);
    assert.strictEqual(overlays.pageMeta?.title, 'Home');
    assert.strictEqual(overlays.panels?.renderBlocking, undefined);
  });
});
