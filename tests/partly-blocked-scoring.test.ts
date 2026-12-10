import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ScoreCalculator, scoredPageCount } from '../lib/scoring/score-calculator';
import type { AnalysisDetail, PageInfo } from '../lib/types';

const NO_SEVERITY = { critical: [], high: [], medium: [], low: [] };

function run(loaded: number, blocked: number): Record<string, PageInfo> {
  const pages: Record<string, PageInfo> = {};
  for (let i = 0; i < loaded; i++) pages[`https://e.com/ok${i}`] = { url: `https://e.com/ok${i}`, status: 200 } as PageInfo;
  for (let i = 0; i < blocked; i++) pages[`https://e.com/no${i}`] = { url: `https://e.com/no${i}`, status: 403 } as PageInfo;
  return pages;
}

void describe('SEO share on a partly blocked run', () => {
  void it('partly blocked run: a finding on all 5 loaded pages of 100 scores 50', () => {
    const pages = run(5, 95);
    const examples = Object.keys(pages).slice(0, 5);
    const details: Record<string, AnalysisDetail> = {
      'Missing canonical URL': { severity: 'critical', count: 5, examples } as AnalysisDetail,
    };
    assert.equal(scoredPageCount(pages), 5);
    assert.equal(ScoreCalculator.calculateCategoryScores({ bySeverity: NO_SEVERITY, details }, pages).seo, 50);
  });

  void it('a run where every page answered 403 counts 1 page', () => {
    assert.equal(scoredPageCount(run(0, 10)), 1);
  });
});
