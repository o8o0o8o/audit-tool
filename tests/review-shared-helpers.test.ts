import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { isThirdPartyHost } from '../lib/utils/third-party-host';
import { overlayRenderBlocking } from '../lib/crawler/visual-overlay-collector';
import { thirdPartyBlockingScripts } from '../lib/analyzers/performance/third-party-analyzer';
import { jsonLdIdIndex, walkJsonLd } from '../lib/analyzers/seo/advanced-schema-validator';
import { findVideoObjects } from '../lib/analyzers/seo/media-seo-analyzer';
import { unescapeHtml } from '../lib/utils';
import type { RenderBlockingEntry } from '../lib/analyzers/site-checks/crawl-hints';

const source = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');

void describe('isThirdPartyHost', () => {
  void it('isThirdPartyHost: on the apex, www and own subdomains are first-party', () => {
    assert.strictEqual(isThirdPartyHost('www.example.com', 'example.com'), false);
    assert.strictEqual(isThirdPartyHost('cdn.example.com', 'example.com'), false);
  });

  void it('isThirdPartyHost: on www, the apex is first-party but a sibling subdomain is not', () => {
    assert.strictEqual(isThirdPartyHost('example.com', 'www.example.com'), false);
    assert.strictEqual(isThirdPartyHost('cdn.example.com', 'www.example.com'), true);
  });

  void it('isThirdPartyHost: a look-alike host counts as first-party, another site as third-party', () => {
    assert.strictEqual(isThirdPartyHost('notexample.com', 'example.com'), false);
    assert.strictEqual(isThirdPartyHost('other.com', 'example.com'), true);
  });

  void it('isThirdPartyHost: Phase 3 uses the shared rule, not an origin comparison', () => {
    const src = source('lib/phase3/live-verifier.ts');
    assert.match(src, /import \{ thirdPartyBlockingScripts \} from '\.\.\/analyzers\/performance\/third-party-analyzer'/);
    assert.ok(!src.includes('.origin !== origin'));
  });

  void it('isThirdPartyHost thirdPartyBlockingScripts keeps third-party scripts only', () => {
    const entries: RenderBlockingEntry[] = [
      { url: 'https://example.com/a.js', kind: 'script' },
      { url: 'https://www.example.com/b.js', kind: 'script' },
      { url: 'https://other.com/c.js', kind: 'script' },
      { url: 'not a url', kind: 'script' },
      { url: 'https://other.com/s.css', kind: 'style' },
    ];
    assert.deepStrictEqual(thirdPartyBlockingScripts(entries, 'www.example.com'), [
      { src: 'https://other.com/c.js', host: 'other.com' },
    ]);
  });
});

void describe('renderBlockingUrls', () => {
  void it('renderBlockingUrls is the only render-blocking detection', () => {
    for (const file of [
      'lib/crawler/visual-overlay-collector.ts',
      'lib/analyzers/performance/third-party-analyzer.ts',
      'lib/phase3/live-verifier.ts',
    ]) {
      const src = source(file);
      assert.ok(!src.includes('renderBlockingStatus'), file);
      assert.ok(src.includes('renderBlockingUrls'), file);
    }
  });

  void it('renderBlockingUrls overlayRenderBlocking keeps 10 scripts and styles, urls cut at 300', () => {
    const kinds: RenderBlockingEntry['kind'][] = ['other', 'script', 'style'];
    const entries = Array.from({ length: 15 }, (_, i): RenderBlockingEntry => ({
      url: `https://a.test/${i}/` + 'x'.repeat(400),
      kind: kinds[i % 3],
    }));
    const panel = overlayRenderBlocking(entries);
    assert.strictEqual(panel.length, 10);
    assert.ok(panel.every((e) => e.kind !== ('other' as string) && e.url.length === 300));
  });

  void it('renderBlockingUrls thirdPartyBlockingScripts keeps third-party scripts, first 100 characters', () => {
    const long = 'https://vendor.test/' + 'v'.repeat(200) + '.js';
    const r = thirdPartyBlockingScripts(
      [
        { url: long, kind: 'script' },
        { url: 'https://site.test/app.js', kind: 'script' },
        { url: 'https://vendor.test/s.css', kind: 'style' },
      ],
      'site.test',
    );
    assert.deepStrictEqual(r, [{ src: long.substring(0, 100), host: 'vendor.test' }]);
  });
});

void describe('walkJsonLd', () => {
  void it('walkJsonLd visits each object once, through cycles', () => {
    const a: Record<string, unknown> = { '@type': 'Thing' };
    a.self = a;
    a.list = [a, { '@type': 'Other' }];
    const types: unknown[] = [];
    walkJsonLd([a, a], (obj) => types.push(obj['@type']));
    assert.deepStrictEqual(types, ['Thing', 'Other']);
  });

  void it('walkJsonLd stops below depth 12', () => {
    let node: Record<string, unknown> = { '@type': 'Deep' };
    for (let i = 0; i < 20; i++) node = { child: node };
    let deep = 0;
    walkJsonLd([node], (obj) => {
      if (obj['@type'] === 'Deep') deep++;
    });
    assert.strictEqual(deep, 0);
  });

  void it('walkJsonLd finds VideoObjects in @graph and nested', () => {
    const videos = findVideoObjects([
      { '@graph': [{ '@type': 'Article', video: { '@type': 'VideoObject', name: 'v1' } }] },
      { '@type': ['VideoObject', 'CreativeWork'], name: 'v2' },
    ]);
    assert.deepStrictEqual(
      videos.map((v) => v.name),
      ['v1', 'v2'],
    );
  });

  void it('walkJsonLd jsonLdIdIndex keeps the first full node per @id', () => {
    const index = jsonLdIdIndex([
      { '@graph': [{ '@id': '#img' }, { '@id': '#img', url: 'a.png' }, { '@id': '#img', url: 'b.png' }] },
    ]);
    assert.deepStrictEqual([...index.keys()], ['#img']);
    assert.strictEqual(index.get('#img')?.url, 'a.png');
  });
});

void describe('unescapeHtml', () => {
  void it('unescapeHtml: decodes double-escaped text only once', () => {
    assert.strictEqual(unescapeHtml('&amp;lt;'), '&lt;');
    assert.strictEqual(unescapeHtml('&amp;quot;'), '&quot;');
    assert.strictEqual(unescapeHtml('&amp;amp;'), '&amp;');
  });

  void it('unescapeHtml: decodes single-escaped entities', () => {
    assert.strictEqual(unescapeHtml('a&amp;b &lt;i&gt; &quot;q&quot;'), 'a&b <i> "q"');
    assert.strictEqual(unescapeHtml('&#39;&#039;&#x27;&#X27;'), "''''");
  });

  void it('unescapeHtml: leaves uppercase named entities as they are', () => {
    assert.strictEqual(unescapeHtml('&AMP; &LT;'), '&AMP; &LT;');
  });
});
