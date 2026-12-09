import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'node-html-parser';
import { collectLinks, internalLinkUrl } from '../lib/crawler/page-data-builder';
import { OutboundLinkChecker } from '../lib/analyzers/content/outbound-link-checker';
import type { PageInfo } from '../lib/types';

const PAGE = 'https://site.com/blog/post/';
const ORIGIN = 'https://site.com';

function collect(hrefs: string[], pageUrl = PAGE) {
  const html = hrefs.map((h) => `<a href="${h}">link</a>`).join('');
  const incomingLinksTracking = new Map<string, Set<string>>();
  const collectedURLs = new Set<string>();
  const { links } = collectLinks(
    {
      parsedPage: parse(html) as never,
      url: pageUrl,
      results: { pageData: {} } as never,
      incomingLinksTracking,
      collectedURLs,
      uniquePages: new Set(),
      crawlFrontierKeys: new Set(),
      pagesToCrawl: [],
      addMissing: false,
      discoveredLinksSource: new Map(),
      sitemapUrls: {},
      paginationSeriesCounts: new Map(),
    },
    ORIGIN,
    { mode: 'keep_all' },
    () => {},
  );
  return { links, collected: [...collectedURLs], incoming: [...incomingLinksTracking.keys()] };
}

void describe('internal links', () => {
  void it('relative hrefs are resolved against the page and count as internal', () => {
    const { links, collected } = collect(['d/', '?page=2', '../other', '/root']);
    assert.ok(links.every((l) => l.isInternal));
    assert.deepEqual(collected.sort(), [
      'https://site.com/blog/other',
      'https://site.com/blog/post/?page=2',
      'https://site.com/blog/post/d/',
      'https://site.com/root',
    ]);
  });

  void it('a link to the www variant is internal and names the page on the page host', () => {
    const { links, collected, incoming } = collect(['https://www.site.com/about']);
    assert.equal(links[0].isInternal, true);
    assert.deepEqual(collected, ['https://site.com/about']);
    assert.deepEqual(incoming, ['https://site.com/about'], 'counted as an incoming link of the crawled page');
    assert.equal(internalLinkUrl('https://site.com/x', 'https://www.site.com/', ORIGIN), 'https://www.site.com/x');
  });

  void it('another site whose name starts with the origin, other hosts and non-web links are external', () => {
    const { links, collected } = collect([
      'https://site.com.evil.com/x',
      'https://other.com/',
      'https://shop.site.com/',
      'mailto:a@site.com',
      'javascript:void(0)',
    ]);
    assert.ok(links.every((l) => !l.isInternal));
    assert.deepEqual(collected, []);
  });

  void it('the outbound link check leaves out the site’s own pages on the www variant', async () => {
    const pageData = {
      url: PAGE,
      links: [{ href: 'https://www.site.com/about' }, { href: 'relative/page' }],
    } as unknown as PageInfo;
    const { info } = await OutboundLinkChecker.analyze(pageData, PAGE, ORIGIN, {});
    assert.equal((info as { totalChecked: number }).totalChecked, 0);
  });
});
