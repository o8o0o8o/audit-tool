import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import {
  classifyImageRecheck,
  confirmBrokenImages,
  recheckImage,
} from '../lib/analyzers/visual/broken-media-analyzer';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

void describe('image recheck', () => {
  void it('2xx bodies that are not images are broken', () => {
    assert.strictEqual(classifyImageRecheck(200, 'image/jpeg', Buffer.alloc(0)), 'broken');
    assert.strictEqual(classifyImageRecheck(200, 'text/plain', Buffer.from('corrupt')), 'broken');
    assert.strictEqual(classifyImageRecheck(200, 'text/plain', Buffer.from('Not found')), 'broken');
    assert.strictEqual(classifyImageRecheck(200, 'application/json', Buffer.from('{"error":1}')), 'broken');
    assert.strictEqual(classifyImageRecheck(200, 'application/octet-stream', Buffer.from('[1]')), 'broken');
  });

  void it('image bytes are ok', () => {
    assert.strictEqual(classifyImageRecheck(200, 'image/png', PNG), 'ok');
    assert.strictEqual(classifyImageRecheck(206, 'image/png', PNG), 'ok');
    assert.strictEqual(classifyImageRecheck(200, 'application/octet-stream', JPEG), 'ok');
    assert.strictEqual(classifyImageRecheck(200, 'image/svg+xml', Buffer.from('<svg xmlns="x">')), 'ok');
    assert.strictEqual(
      classifyImageRecheck(200, 'image/svg+xml', Buffer.from('﻿ <!-- logo --> <svg>')),
      'ok',
    );
  });

  void it('unknown bytes served as media are not judged', () => {
    assert.strictEqual(classifyImageRecheck(200, 'image/jxl', Buffer.from([0xff, 0x0a, 1, 2])), 'unknown');
    assert.strictEqual(classifyImageRecheck(200, 'image/svg+xml', Buffer.from([0x1f, 0x8b, 8, 0])), 'unknown');
  });

  void it('status decides outside 2xx', () => {
    assert.strictEqual(classifyImageRecheck(416, 'image/png', Buffer.alloc(0)), 'broken');
    assert.strictEqual(classifyImageRecheck(403, 'text/html', Buffer.from('<html>')), 'unknown');
  });

  void it('a broken recheck stays out of loaded', async () => {
    const out = await confirmBrokenImages(['https://a.test/x.png', 'https://a.test/y.png'], {}, async (u) =>
      u.endsWith('x.png') ? 'broken' : 'ok',
    );
    assert.deepStrictEqual(out, { broken: ['https://a.test/x.png'], loaded: ['https://a.test/y.png'] });
  });

  void it('sends Range and reads at most 64 bytes, also when Range is ignored', async () => {
    const ranges: Array<string | undefined> = [];
    let written = 0;
    const server = http.createServer((req, res) => {
      ranges.push(req.headers.range);
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(PNG);
      const chunk = Buffer.alloc(64 * 1024);
      const pump = () => {
        while (written < 50 * 1024 * 1024) {
          written += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      res.on('error', () => undefined);
      pump();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const head: number[] = [];
      const counting = (async (url: string, init?: RequestInit) => {
        const res = await fetch(url, init);
        const reader = res.body!.getReader();
        const body = new ReadableStream<Uint8Array>({
          async pull(c) {
            const { done, value } = await reader.read();
            if (done) return c.close();
            head.push(value.length);
            c.enqueue(value);
          },
          cancel: () => reader.cancel(),
        });
        return new Response(body, { status: res.status, headers: res.headers });
      }) as typeof fetch;
      assert.strictEqual(await recheckImage(`http://127.0.0.1:${port}/big.png`, counting), 'ok');
      assert.deepStrictEqual(ranges, ['bytes=0-63']);
      assert.ok(written < 50 * 1024 * 1024, 'the body was not downloaded whole');
      assert.ok(head.length <= 2, 'stopped after the first chunk(s)');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
