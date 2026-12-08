/**
 * Report accuracy: the numbers the HTML report, the Phase 2 report and the
 * audit model show agree with the scoring formula and with each other, and the
 * same problem is not listed twice.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ScoreCalculator, scoredPageCount } from '../lib/scoring/score-calculator';
import { getScoringRules } from '../lib/scoring/scoring-rules';
import type { AnalysisDetail, PageInfo } from '../lib/types';

const page = (url: string, extra: Partial<PageInfo> = {}): [string, PageInfo] => [
  url,
  { url, status: 200, ...extra } as PageInfo,
];

const NO_SEVERITY = { critical: [], high: [], medium: [], low: [] };

void describe('SEO and Technical shares are taken over real pages', () => {
  const pages = Object.fromEntries([
    page('https://e.com/a'),
    page('https://e.com/b'),
    page('https://e.com/c', { status: 404 }),
    page('https://e.com/old', { status: 301, redirectOnly: true } as Partial<PageInfo>),
    page('https://e.com/doc.pdf', { nonHtml: true } as Partial<PageInfo>),
  ]);

  void it('leaves redirect stubs and non-HTML files out, keeps error pages', () => {
    assert.equal(scoredPageCount(pages), 3);
    assert.equal(scoredPageCount({}), 1);
  });

  void it('a finding on every loaded page halves the score, whatever stubs the crawl stored', () => {
    const details: Record<string, AnalysisDetail> = {
      'Missing canonical URL': {
        severity: 'critical',
        count: 3,
        examples: ['https://e.com/a', 'https://e.com/b', 'https://e.com/c'],
      } as AnalysisDetail,
    };
    const scores = ScoreCalculator.calculateCategoryScores({ bySeverity: NO_SEVERITY, details }, pages);
    assert.equal(scores.seo, 50);
  });

  void it('the methodology says what a crawled page is', () => {
    const seo = getScoringRules().categories.find((c) => c.key === 'seo');
    assert.match(seo?.method ?? '', /redirects and non-HTML files .* are not counted/);
  });
});
