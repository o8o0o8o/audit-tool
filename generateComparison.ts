import * as fs from 'fs';
import { HistoryManager, type ScoredComparison } from './historyManager';
import { escapeHtml } from './lib/reports/html-utils';
import { deltaClass, deltaSymbol, formatMetricDelta, formatDeltaSpan } from './lib/reports/comparison-helpers';
import { getDesignTokens } from './lib/reports/sections/design-tokens';
import { getUIComponents } from './lib/reports/sections/ui-components';
import { scoringRulesHtml } from './lib/scoring/scoring-rules';
import { getScoreRulesStyles } from './lib/reports/sections/styles';
import type { InsightsSummary } from './lib/types';

/**
 * Generate HTML comparison report between two audits
 */

function generateComparisonHTML(domainName: string, oldIndex: number, newIndex: number) {
  const manager = new HistoryManager(domainName);
  const oldAudit = manager.getAuditByIndex(oldIndex);
  const newAudit = manager.getAuditByIndex(newIndex);

  if (!oldAudit || !newAudit) {
    console.error('Error: Invalid audit indices');
    process.exit(1);
  }

  const comparison = manager.compareAudits(oldAudit, newAudit);
  const htmlContent = buildComparisonHtml(domainName, oldAudit, newAudit, comparison);

  const outputFile = `${domainName}_comparison_${oldIndex + 1}_vs_${newIndex + 1}.html`;
  fs.writeFileSync(outputFile, htmlContent);

  console.log(`\n✅ Comparison report generated: ${outputFile}`);
  return outputFile;
}

type HistoryAudit = NonNullable<ReturnType<HistoryManager['getAuditByIndex']>>;

/**
 * One card per category present on either snapshot. A side without a score
 * (e.g. `agentic` on an older snapshot) is `undefined` and renders `n/a`;
 * `delta` is only set when the comparison computed one for both sides.
 */
function categoryComparisonRows(
  oldAudit: HistoryAudit,
  newAudit: HistoryAudit,
  deltas: Record<string, number>,
): Array<{ cat: string; oldScore?: number; newScore?: number; delta?: number }> {
  const score = (scores: unknown, cat: string): number | undefined => {
    const v = (scores as Record<string, unknown> | undefined)?.[cat];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const cats = new Set([
    ...Object.keys(deltas),
    ...Object.keys(oldAudit.summary.categoryScores ?? {}),
    ...Object.keys(newAudit.summary.categoryScores ?? {}),
  ]);
  return [...cats].map((cat) => ({
    cat,
    oldScore: score(oldAudit.summary.categoryScores, cat),
    newScore: score(newAudit.summary.categoryScores, cat),
    delta: deltas[cat],
  }));
}

/**
 * The delta badge of a key metric; none when the two audits ran with different settings, since
 * their difference would come from the settings.
 */
function keyMetricDelta(comparison: ScoredComparison, delta: number, lowerIsBetter: boolean, unit: string): string {
  if (!comparison.settingsComparable) return '';
  return `<span class="delta ${deltaClass(lowerIsBetter ? -delta : delta)}">${deltaSymbol(delta)}${delta}${unit}</span>`;
}

function buildComparisonHtml(
  domainName: string,
  oldAudit: HistoryAudit,
  newAudit: HistoryAudit,
  comparison: ScoredComparison,
): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
    <title>Audit Comparison - ${escapeHtml(domainName)}</title>
    <style>
        ${getDesignTokens()}
        ${getUIComponents()}
        ${getScoreRulesStyles()}
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        body {
            font-family: var(--font-family-sans);
            background: var(--color-bg-page);
            color: var(--color-text-primary);
            color-scheme: dark;
            padding: 40px 20px;
            min-height: 100vh;
        }

        .container {
            max-width: 1400px;
            margin: 0 auto;
        }

        .header {
            background: var(--color-bg-surface-alt);
            border: 1px solid var(--color-border-default);
            padding: 30px;
            border-radius: var(--radius-card);
            margin-bottom: 30px;
        }

        .header h1 {
            color: var(--gray-800);
            margin-bottom: 10px;
        }

        .date-range {
            color: var(--color-text-muted);
            font-size: 18px;
        }

        .section {
            background: var(--color-bg-surface-alt);
            border: 1px solid var(--color-border-default);
            padding: 30px;
            border-radius: var(--radius-card);
            margin-bottom: 30px;
        }

        .section h2 {
            color: var(--gray-800);
            margin-bottom: 20px;
            padding-bottom: 10px;
            border-bottom: 2px solid var(--color-border-default);
        }

        .comparison-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
            gap: 20px;
            margin-top: 20px;
        }

        .metric-card {
            background: var(--color-bg-page);
            padding: 20px;
            border-radius: var(--radius-lg);
            border-left: 4px solid var(--color-info);
        }

        .metric-label {
            font-size: var(--font-size-base);
            color: var(--color-text-muted);
            margin-bottom: 8px;
        }

        .metric-comparison {
            display: flex;
            align-items: center;
            gap: 10px;
            font-size: 24px;
            font-weight: 600;
        }

        .old-value {
            color: var(--color-text-disabled);
        }

        .arrow {
            font-size: 20px;
            color: var(--color-text-muted);
        }

        .new-value {
            color: var(--gray-800);
        }

        .delta {
            font-size: 16px;
            padding: 4px 8px;
            border-radius: var(--radius-sm);
            font-weight: 500;
        }

        .delta.positive {
            background: var(--color-success-bg);
            color: var(--color-success-text);
        }

        .delta.negative {
            background: var(--color-error-bg);
            color: var(--color-error-text);
        }

        .delta.neutral {
            background: var(--color-border-default);
            color: var(--gray-600);
        }

        .score-visual {
            display: flex;
            gap: 20px;
            align-items: center;
            margin: 20px 0;
        }

        .score-circle {
            width: 120px;
            height: 120px;
            border-radius: 50%;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            font-size: 32px;
            font-weight: 700;
            color: #000;
        }

        .score-circle.old {
            background: linear-gradient(135deg, var(--gray-400) 0%, var(--gray-500) 100%);
        }

        .score-circle.new {
            background: linear-gradient(135deg, var(--blue-500) 0%, var(--blue-600) 100%);
        }

        .score-label {
            font-size: var(--font-size-xs);
            margin-top: 5px;
            opacity: 0.9;
        }

        .changes-list {
            list-style: none;
            margin-top: 15px;
        }

        .changes-list li {
            padding: 12px;
            margin: 8px 0;
            border-radius: var(--radius-md);
            font-size: var(--font-size-base);
        }

        .changes-list li.improvement {
            background: var(--color-success-bg);
            color: var(--color-success-text);
            border-left: 4px solid var(--color-success);
        }

        .changes-list li.regression {
            background: var(--color-error-bg);
            color: var(--color-error-text);
            border-left: 4px solid var(--color-error);
        }

        .category-comparison {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 15px;
            margin-top: 20px;
        }

        .category-card {
            background: var(--color-bg-page);
            padding: 15px;
            border-radius: var(--radius-md);
            text-align: center;
        }

        .category-name {
            font-size: var(--font-size-xs);
            color: var(--color-text-muted);
            margin-bottom: 8px;
            text-transform: uppercase;
            font-weight: 600;
        }

        .summary-banner {
            padding: 20px;
            border-radius: var(--radius-lg);
            margin-bottom: 20px;
            text-align: center;
            font-size: 18px;
            font-weight: 600;
        }

        .summary-banner.improved {
            background: var(--gradient-success);
            color: white;
        }

        .summary-banner.declined {
            background: var(--gradient-danger);
            color: white;
        }

        .summary-banner.unchanged {
            background: var(--color-bg-surface-alt);
            border: 1px solid var(--color-border-default);
            color: var(--color-text-primary);
        }

        @media print {
            :root {
                --color-bg-page: #fff;
                --color-bg-surface: #fff;
                --color-bg-surface-alt: #fff;
                --color-text-primary: #000;
                --color-text-secondary: #000;
                --color-text-muted: #333;
                --color-border-default: #ccc;
            }

            body, .header, .section, .summary-banner {
                background: #fff !important;
                background-image: none !important;
                color: #000 !important;
                border-color: #ccc !important;
            }

            h1, h2, h3, p, span, td, th, li, a { color: #000 !important; }

            button, .fr-btn { display: none !important; }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>📊 Audit Comparison Report</h1>
            <div class="date-range">${escapeHtml(domainName)}</div>
            <div class="date-range">${comparison.oldDate} → ${comparison.newDate}</div>
        </div>

        ${(() => {
          if (!comparison.scoresComparable)
            return `<div class="summary-banner unchanged">${escapeHtml(comparison.scoresNote ?? '')}</div>`;
          // Compared, but one audit did not record its settings: say so under the banner.
          const settingsLine = comparison.settingsNote
            ? `<p class="date-range" style="margin: -16px 0 24px; font-size: 14px;">${escapeHtml(comparison.settingsNote)}</p>`
            : '';
          const scoreDelta = comparison.scoreChange;
          if (scoreDelta === null)
            return `<div class="summary-banner unchanged">One of these audits has no overall score (no page loaded), so the scores cannot be compared.</div>`;
          let bannerClass = 'unchanged';
          let bannerText = 'No significant change in overall score';

          if (scoreDelta > 5) {
            bannerClass = 'improved';
            bannerText = `🎉 Overall score improved by ${scoreDelta} points!`;
          } else if (scoreDelta < -5) {
            bannerClass = 'declined';
            bannerText = `⚠️ Overall score declined by ${Math.abs(scoreDelta)} points`;
          }

          return `<div class="summary-banner ${bannerClass}">${bannerText}</div>${settingsLine}`;
        })()}

        <div class="section">
            <h2>Overall Score Comparison <a href="#score-rules" class="score-rules-link" title="How is this score calculated?">ⓘ</a></h2>
            <div class="score-visual">
                <div class="score-circle old">
                    ${oldAudit.summary.overallScore ?? 'n/a'}
                    <div class="score-label">Before</div>
                </div>
                <div class="arrow">→</div>
                <div class="score-circle new">
                    ${newAudit.summary.overallScore ?? 'n/a'}
                    <div class="score-label">After</div>
                </div>
                ${
                  comparison.scoresComparable && comparison.scoreChange !== null
                    ? `<div class="delta ${deltaClass(comparison.scoreChange)}" style="font-size: 28px; padding: 12px 20px;">
                    ${deltaSymbol(comparison.scoreChange)}${comparison.scoreChange}
                </div>`
                    : ''
                }
            </div>
        </div>

        <div class="section">
            <h2>Key Metrics</h2>
            <div class="comparison-grid">
                <div class="metric-card">
                    <div class="metric-label">Total Issues</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.summary.totalIssues}</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.summary.totalIssues}</span>
                        ${keyMetricDelta(comparison, comparison.deltaMetrics.totalIssues, true, '')}
                    </div>
                </div>

                <div class="metric-card">
                    <div class="metric-label">Critical Issues</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.summary.criticalCount}</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.summary.criticalCount}</span>
                        ${keyMetricDelta(comparison, comparison.deltaMetrics.critical, true, '')}
                    </div>
                </div>

                <div class="metric-card">
                    <div class="metric-label">High Priority Issues</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.summary.highCount}</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.summary.highCount}</span>
                        ${keyMetricDelta(comparison, comparison.deltaMetrics.high, true, '')}
                    </div>
                </div>

                <div class="metric-card">
                    <div class="metric-label">Pass Rate</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.summary.passRate}%</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.summary.passRate}%</span>
                        ${keyMetricDelta(comparison, comparison.deltaMetrics.passRate, false, '%')}
                    </div>
                </div>
            </div>
        </div>

        ${
          comparison.categoryDeltas
            ? `
        <div class="section">
            <h2>Category Scores <a href="#score-rules" class="score-rules-link" title="How is this score calculated?">ⓘ</a></h2>
            <div class="category-comparison">
                ${categoryComparisonRows(oldAudit, newAudit, comparison.categoryDeltas)
                  .map(({ cat, oldScore, newScore, delta }) => {
                    return `
                        <div class="category-card">
                            <div class="category-name">${escapeHtml(cat)}</div>
                            <div class="metric-comparison" style="font-size: 18px;">
                                <span class="old-value">${oldScore ?? 'n/a'}</span>
                                <span class="arrow">→</span>
                                <span class="new-value">${newScore ?? 'n/a'}</span>
                            </div>
                            <div class="delta ${delta === undefined ? 'neutral' : deltaClass(delta)}" style="margin-top: 8px;">
                                ${delta === undefined ? 'n/a' : `${deltaSymbol(delta)}${delta}`}
                            </div>
                        </div>
                    `;
                  })
                  .join('')}
            </div>
        </div>
        `
            : ''
        }

        <div class="section">${scoringRulesHtml()}</div>

        ${
          comparison.improvements.length > 0
            ? `
        <div class="section">
            <h2>✅ Improvements (${comparison.improvements.length})</h2>
            <ul class="changes-list">
                ${comparison.improvements.map((imp: string) => `<li class="improvement">${escapeHtml(imp)}</li>`).join('')}
            </ul>
        </div>
        `
            : ''
        }

        ${
          comparison.regressions.length > 0
            ? `
        <div class="section">
            <h2>⚠️ Regressions (${comparison.regressions.length})</h2>
            <ul class="changes-list">
                ${comparison.regressions.map((reg: string) => `<li class="regression">${escapeHtml(reg)}</li>`).join('')}
            </ul>
        </div>
        `
            : ''
        }

        ${(() => {
          const oldIns = oldAudit.insights;
          const newIns = newAudit.insights;
          if (!oldIns && !newIns) return '';
          const oi: Partial<InsightsSummary> = oldIns ?? {};
          const ni: Partial<InsightsSummary> = newIns ?? {};
          const insightMetrics = [
            {
              label: 'Language Mismatches',
              old: oi.languageMismatches ?? '-',
              new: ni.languageMismatches ?? '-',
              inverse: true,
            },
            {
              label: 'Broken Outbound Links',
              old: oi.brokenOutboundLinks ?? '-',
              new: ni.brokenOutboundLinks ?? '-',
              inverse: true,
            },
            {
              label: 'Near-Duplicate Pages',
              old: oi.nearDuplicatePages ?? '-',
              new: ni.nearDuplicatePages ?? '-',
              inverse: true,
            },
            {
              label: 'Pages Without CTAs',
              old: oi.pagesWithoutCTAs ?? '-',
              new: ni.pagesWithoutCTAs ?? '-',
              inverse: true,
            },
            { label: 'Avg Unused JS %', old: oi.avgJsUnused ?? '-', new: ni.avgJsUnused ?? '-', inverse: true },
            { label: 'Avg Unused CSS %', old: oi.avgCssUnused ?? '-', new: ni.avgCssUnused ?? '-', inverse: true },
          ].filter((m) => m.old !== '-' || m.new !== '-');
          if (insightMetrics.length === 0) return '';
          return `
        <div class="section">
            <h2>Content & Code Insights</h2>
            <div class="comparison-grid">
                ${insightMetrics
                  .map((m) => {
                    // A value missing on either side ('-') gives no delta, never a change from 0.
                    const diff = typeof m.old === 'number' && typeof m.new === 'number' ? m.new - m.old : null;
                    const deltaHtml =
                      diff === null || !comparison.settingsComparable
                        ? ''
                        : `<span class="delta ${m.inverse ? deltaClass(-diff) : deltaClass(diff)}">${deltaSymbol(diff)}${diff}</span>`;
                    return `
                <div class="metric-card">
                    <div class="metric-label">${m.label}</div>
                    <div class="metric-comparison">
                        <span class="old-value">${m.old}</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${m.new}</span>
                        ${deltaHtml}
                    </div>
                </div>`;
                  })
                  .join('')}
            </div>
        </div>`;
        })()}

        ${
          comparison.performanceDeltas && oldAudit.performance && newAudit.performance
            ? `
        <div class="section">
            <h2>Performance Metrics Change</h2>
            <div class="comparison-grid">
                <div class="metric-card">
                    <div class="metric-label">Average TTFB</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.performance.avgTTFB}ms</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.performance.avgTTFB}ms</span>
                        ${formatDeltaSpan(comparison.performanceDeltas.ttfb, 'ms')}
                    </div>
                </div>

                <div class="metric-card">
                    <div class="metric-label">Average LCP</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.performance.avgLCP}ms</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.performance.avgLCP}ms</span>
                        ${formatDeltaSpan(comparison.performanceDeltas.lcp, 'ms')}
                    </div>
                </div>

                <div class="metric-card">
                    <div class="metric-label">Average CLS</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.performance.avgCLS}</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.performance.avgCLS}</span>
                        ${formatDeltaSpan(comparison.performanceDeltas.cls, '', 3)}
                    </div>
                </div>
            </div>

            ${
              oldAudit.performance.p75TTFB && newAudit.performance.p75TTFB
                ? `
            <h3 style="margin-top: 25px; color: var(--color-text-secondary);">P75 Percentiles (Core Web Vitals standard)</h3>
            <div class="comparison-grid">
                <div class="metric-card" style="border-left-color: var(--purple-500);">
                    <div class="metric-label">P75 TTFB</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.performance.p75TTFB}ms</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.performance.p75TTFB}ms</span>
                        ${formatMetricDelta(oldAudit.performance.p75TTFB, newAudit.performance.p75TTFB, 'ms')}
                    </div>
                </div>
                <div class="metric-card" style="border-left-color: var(--pink-500);">
                    <div class="metric-label">P75 LCP</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.performance.p75LCP}ms</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.performance.p75LCP}ms</span>
                        ${formatMetricDelta(oldAudit.performance.p75LCP, newAudit.performance.p75LCP, 'ms')}
                    </div>
                </div>
                <div class="metric-card" style="border-left-color: #14b8a6;">
                    <div class="metric-label">P75 CLS</div>
                    <div class="metric-comparison">
                        <span class="old-value">${oldAudit.performance.p75CLS}</span>
                        <span class="arrow">→</span>
                        <span class="new-value">${newAudit.performance.p75CLS}</span>
                        ${formatMetricDelta(oldAudit.performance.p75CLS, newAudit.performance.p75CLS, '', 3)}
                    </div>
                </div>
            </div>
            `
                : ''
            }
        </div>
        `
            : ''
        }

        ${
          comparison.fixed && comparison.fixed.length > 0
            ? `
        <div class="section">
            <h2>🔧 Fixed Issues (${comparison.fixed.length})</h2>
            <p style="color: var(--color-text-muted); margin-bottom: 15px;">Issues present in the old audit but resolved in the new one.</p>
            <ul class="changes-list">
                ${comparison.fixed.map((issue: string) => `<li class="improvement">✓ ${escapeHtml(issue)}</li>`).join('')}
            </ul>
        </div>
        `
            : ''
        }

        ${
          comparison.newIssues && comparison.newIssues.length > 0
            ? `
        <div class="section">
            <h2>🆕 New Issues (${comparison.newIssues.length})</h2>
            <p style="color: var(--color-text-muted); margin-bottom: 15px;">Issues not present in the old audit that appeared in the new one.</p>
            <ul class="changes-list">
                ${comparison.newIssues.map((issue: string) => `<li class="regression">✗ ${escapeHtml(issue)}</li>`).join('')}
            </ul>
        </div>
        `
            : ''
        }
    </div>
</body>
</html>
  `;
}

export { generateComparisonHTML, buildComparisonHtml };
// CLI entry point
if (require.main === module) {
  const args = process.argv.slice(2);

  if (args.length !== 3) {
    console.log(`
Usage: node generateComparison.js <domain> <old-index> <new-index>

Example: node generateComparison.js example.com 1 2
    `);
    process.exit(1);
  }

  const [domainName, oldIndex, newIndex] = args;
  generateComparisonHTML(domainName, parseInt(oldIndex, 10) - 1, parseInt(newIndex, 10) - 1);
}
