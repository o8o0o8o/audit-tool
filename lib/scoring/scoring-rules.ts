/**
 * Human-readable description of how the audit scores are computed, built from
 * the same constants score-calculator.ts uses so the text can't drift.
 */

import { SCORING } from '../constants';
import { AGENTIC_PER_PAGE_WEIGHT } from './score-calculator';
import { GRADE_BANDS, FIX_RECOVERY_RATIO, escapeHtml } from '../utils';

const CATEGORY_LABELS: Record<string, string> = {
  seo: 'SEO',
  performance: 'Performance',
  technical: 'Technical',
  accessibility: 'Accessibility',
  security: 'Security',
  agentic: 'Agentic Browsing',
};

/** What "crawled pages" means in the SEO and Technical shares (`scoredPageCount`). */
const CRAWLED_PAGES_NOTE =
  'Crawled pages are the pages the crawl loaded, including those that returned an error; redirects and non-HTML files (images, PDFs) are not counted.';

const CATEGORY_METHODS: Record<string, string> = {
  seo: `Each Error-tier SEO issue lowers the score by half its reach, and issues compound: 100 × Π (1 − 0.5 × share of crawled pages it affects). One issue on every page gives 50; on 1 page in 25, 98. ${CRAWLED_PAGES_NOTE} An issue reported with a count reaches that many pages; one reported for the site as a whole (no pages, no count) counts as every page. Warnings and notices are reported but not scored, and neither are agentic browsing and visual (UI) findings.`,
  technical: 'Like SEO: 100 × Π (1 − 0.5 × share of crawled pages it affects) over Error-tier technical issues.',
  performance: '', // filled from PERFORMANCE_METRIC_WEIGHTS below
  accessibility:
    'Mean of the per-page accessibility scores (axe-style deductions per violation; 100 − 10 per violation when only a count is known). With no page measured it has no score and is left out of the overall.',
  security:
    'Mean of the per-page security scores (Mozilla Observatory-style deductions for missing headers, HTTPS, cookie flags). With no page measured it has no score and is left out of the overall.',
};

const AGENTIC_METHOD = `Shown beside the other categories but not part of the overall score. ${Math.round(AGENTIC_PER_PAGE_WEIGHT * 100)}% × mean share of passed page checks (accessible names, unlabeled click targets, form labels, hover-only content) over pages that ran them + ${100 - Math.round(AGENTIC_PER_PAGE_WEIGHT * 100)}% × llms.txt (valid 100, invalid 50, missing 0). Absent when the agentic checks did not run (--no-agentic).`;

export interface ScoringRules {
  categories: Array<{ key: string; label: string; weightPct: number; method: string }>;
  meanWeightPct: number;
  worstWeightPct: number;
  overall: string;
  grades: Array<{ grade: string; range: string }>;
  passRate: string;
  estimate: string;
  perPageNote: string;
}

const pct = (n: number): number => Math.round(n * 100);

export function getScoringRules(): ScoringRules {
  const metricWeights = Object.entries(SCORING.PERFORMANCE_METRIC_WEIGHTS)
    .map(([m, w]) => `${m} ${w}%`)
    .join(', ');
  const perfMethod = `Per page, each Core Web Vital is scored 0–100 on a Lighthouse log-normal curve (top-decile value → 90, median → 50) and the metrics are blended by weight: ${metricWeights}. The category is the mean across pages; without lab metrics it uses real-user (CrUX) p75 values; with neither it has no score and is left out of the overall.`;

  const categories = Object.entries(SCORING.CATEGORY_WEIGHTS).map(([key, w]) => ({
    key,
    label: CATEGORY_LABELS[key] ?? key,
    weightPct: pct(w),
    method: key === 'performance' ? perfMethod : (CATEGORY_METHODS[key] ?? ''),
  }));
  categories.push({ key: 'agentic', label: CATEGORY_LABELS.agentic, weightPct: 0, method: AGENTIC_METHOD });
  const meanWeightPct = pct(SCORING.OVERALL_MEAN_WEIGHT);
  const worstWeightPct = 100 - meanWeightPct;

  const grades = GRADE_BANDS.map((b, i) => ({
    grade: b.grade,
    range: i === 0 ? `${b.min}–100` : `${b.min}–${GRADE_BANDS[i - 1].min - 1}`,
  }));
  grades.push({ grade: 'F', range: `0–${GRADE_BANDS[GRADE_BANDS.length - 1].min - 1}` });

  return {
    categories,
    meanWeightPct,
    worstWeightPct,
    overall: `Overall = ${meanWeightPct}% × weighted category mean + ${worstWeightPct}% × worst category score, so one failing category can't be averaged away. Categories without a score are left out; when no page loaded (every response an error) there is no score at all.`,
    grades,
    passRate:
      'Pass Rate = pages loaded without an error ÷ pages crawled. Issue counts are distinct kinds of issue, not affected pages.',
    estimate: `Estimated score after fixes = the overall formula above applied after each measured category recovers ${pct(FIX_RECOVERY_RATIO)}% of its headroom to 100; unmeasured categories get no credit.`,
    perPageNote:
      "Per-page Security, Cache, A11y and Content columns are each analyzer's own 0–100 check score for that page; they are shown for diagnosis and are separate from the weighted category blend.",
  };
}

export function scoringRulesHtml(): string {
  const r = getScoringRules();
  const rows = r.categories
    .map(
      (c) =>
        `<tr><td><strong>${escapeHtml(c.label)}</strong></td><td>${c.weightPct}%</td><td>${escapeHtml(c.method)}</td></tr>`,
    )
    .join('');
  const grades = r.grades.map((g) => `${g.grade} ${g.range}`).join(' · ');
  return `
    <details class="score-rules" id="score-rules">
      <summary>How is this score calculated?</summary>
      <div class="score-rules-body">
        <p>${escapeHtml(r.overall)}</p>
        <table class="score-rules-table">
          <thead><tr><th>Category</th><th>Weight</th><th>How it is scored</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <p><strong>Grades:</strong> ${escapeHtml(grades)}</p>
        <p>${escapeHtml(r.passRate)}</p>
        <p>${escapeHtml(r.estimate)}</p>
        <p>${escapeHtml(r.perPageNote)}</p>
      </div>
    </details>`;
}

export function scoringRulesMarkdown(): string {
  const r = getScoringRules();
  const rows = r.categories.map((c) => `| ${c.label} | ${c.weightPct}% | ${c.method} |`).join('\n');
  return [
    '**How the scores are calculated.** ' + r.overall,
    '',
    '| Category | Weight | How it is scored |',
    '|---|---|---|',
    rows,
    '',
    `Grades: ${r.grades.map((g) => `${g.grade} ${g.range}`).join(' · ')}.`,
  ].join('\n');
}
