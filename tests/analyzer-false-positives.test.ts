import { describe, it } from 'node:test';
import assert from 'node:assert';
import { AnalyticsValidator, ga4CoveredPages } from '../lib/analyzers/site-wide/analytics-validator';
import { categorize } from '../lib/phase2/categorize';
import { scoredCategoryOf } from '../lib/phase2/score-impact';
import { EXTENDED_FIX_RECOMMENDATIONS } from '../lib/scoring/fix-recommendations-extended';
import { nextjsOverrideFor } from '../lib/scoring/nextjs-recommendations';
import type { Issue, PageInfo } from '../lib/types';

const tagPage = (o: { ga4?: string[]; gtm?: string[]; hits?: string[] }): PageInfo =>
  ({
    analytics: {
      hasGA4: !!o.ga4?.length,
      hasGTM: !!o.gtm?.length,
      hasPrivacyPolicy: true,
      trackingIds: { ga4: o.ga4 ?? [], gtm: o.gtm ?? [], ua: [] },
    },
    tagRuntime: { ga4Ids: o.hits ?? [], pageViews: 0, hits: o.hits?.length ?? 0, metaPixelIds: [], gtmIds: [] },
  }) as unknown as PageInfo;

void describe('Low GA4 coverage', () => {
  const lowCoverage = (pages: Record<string, PageInfo>) =>
    (AnalyticsValidator.validateAnalyticsImplementation(pages).issues as Issue[]).find(
      (x) => x.message === 'Low GA4 coverage across site',
    );

  void it('counts a page whose GTM container runs GA4 elsewhere, or that sent a GA4 hit, as covered', () => {
    const pages: Record<string, PageInfo> = {};
    // GTM injects the GA4 tag late: on these pages the ID was not in the DOM yet.
    for (let i = 0; i < 5; i++) pages[`https://ex.com/late/${i}`] = tagPage({ gtm: ['GTM-K7Q2Z9P'] });
    for (let i = 0; i < 5; i++) pages[`https://ex.com/a/${i}`] = tagPage({ ga4: ['G-AAAAAAAAA1'], gtm: ['GTM-K7Q2Z9P'] });
    for (let i = 0; i < 2; i++) pages[`https://ex.com/hit/${i}`] = tagPage({ hits: ['G-AAAAAAAAA1'] });
    assert.strictEqual(ga4CoveredPages(pages).size, 12);
    assert.strictEqual(lowCoverage(pages), undefined);
  });

  void it('still reports pages with no GA4 ID, no hit and no GA4 container', () => {
    const pages: Record<string, PageInfo> = {};
    for (let i = 0; i < 8; i++) pages[`https://ex.com/a/${i}`] = tagPage({ ga4: ['G-AAAAAAAAA1'], gtm: ['GTM-K7Q2Z9P'] });
    for (let i = 0; i < 4; i++) pages[`https://ex.com/b/${i}`] = tagPage({ gtm: ['GTM-OTHER12'] });
    const f = lowCoverage(pages);
    assert.ok(f);
    assert.strictEqual(f.pages, 4);
  });

  void it('is routed with the analytics findings, and the generic fix names no framework', () => {
    assert.strictEqual(categorize('Low GA4 coverage across site'), 'technical');
    assert.strictEqual(scoredCategoryOf('Low GA4 coverage across site'), 'technical');
    const fix = EXTENDED_FIX_RECOMMENDATIONS['Low GA4 coverage across site'].fix;
    assert.doesNotMatch(fix, /_app|_document|layout|Next/i);
    assert.match(nextjsOverrideFor('Low GA4 coverage across site')?.fix ?? '', /layout/);
  });
});
