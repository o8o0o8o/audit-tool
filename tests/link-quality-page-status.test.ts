import { it } from 'node:test';
import assert from 'node:assert';
import { LinkQualityAnalyzer } from '../lib/analyzers/content/link-quality-analyzer';
import type { ChromePage, ParsedPage, PageInfo } from '../lib/types';

const origin = 'https://site.test';
const link = (path: string) => ({
  href: `${origin}${path}`,
  anchorText: path,
  rel: '',
  isNofollow: false,
  isExternal: false,
  isInternal: true,
  target: '',
  classList: [],
});

void it('broken internal links read the target status from status or statusCode', async () => {
  const chromePage = {
    evaluate: () => Promise.resolve([link('/gone'), link('/old'), link('/ok')]),
  } as unknown as ChromePage;
  const allPages = {
    [`${origin}/gone`]: { status: 404 },
    [`${origin}/old`]: { statusCode: 404 },
    [`${origin}/ok`]: { status: 200 },
  } as unknown as Record<string, PageInfo>;

  const result = await LinkQualityAnalyzer.analyzeLinkQuality(
    chromePage,
    {} as ParsedPage,
    `${origin}/`,
    origin,
    allPages,
  );

  assert.deepStrictEqual(result.brokenLinks, [
    { href: `${origin}/gone`, statusCode: 404, anchorText: '/gone' },
    { href: `${origin}/old`, statusCode: 404, anchorText: '/old' },
  ]);
});
