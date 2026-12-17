import { describe, it } from 'node:test';
import assert from 'node:assert';
import { RobotsParser, cssJsBlockedIssue } from '../lib/parsers/robots-parser';
import { buildReportMarkdown } from '../lib/phase2/phase2-runner';
import type { AuditArtifacts } from '../lib/phase2/types';
import { parseReportFindings, robotsCssJsBlockedVerdict } from '../lib/phase3/live-verifier';

const ORIGIN = 'https://ex.com';
const assets = (n: number) => Array.from({ length: n }, (_, i) => `${ORIGIN}/assets/f${i}.js`);

function reportFor(files: number, pages = 1): string {
  const robots = RobotsParser.rulesFromText('User-agent: *\nDisallow: /assets/');
  const pageMap = Object.fromEntries(
    Array.from({ length: pages }, (_, i) => [`${ORIGIN}/p${i}`, { siteHints: { renderAssets: assets(files) } }]),
  );
  const issue = cssJsBlockedIssue(robots, ORIGIN, pageMap);
  assert.ok(issue);
  const artifacts: AuditArtifacts = {
    runDir: '/tmp/robots-truncated-test',
    manifest: {
      version: 1,
      format: 'multi',
      domain: 'ex.com',
      created: '2026-01-01T00:00:00.000Z',
      progress: { processedPages: [], totalWithoutError: pages, totalWithError: 0, byError: {}, attempts: {} },
      files: { metadata: '', analysis: '', incomingLinks: '', pageBatches: [] },
      evidence: null,
    },
    analysis: {
      overall: [issue.message],
      details: { [issue.message]: { severity: 'high', count: issue.pages, examples: [issue.detail] } },
      bySeverity: {},
      summary: {
        totalIssues: 1,
        criticalCount: 0,
        highCount: 1,
        mediumCount: 0,
        lowCount: 0,
        categoryScores: { seo: 50, performance: 50, accessibility: 50, security: 50 },
        overallScore: 50,
        passRate: 0,
        quickWins: [],
      },
    },
    metadata: {},
    repoAnalysis: null,
  };
  return buildReportMarkdown(artifacts);
}

const finding = (md: string) => parseReportFindings(md).find((f) => f.title === 'CSS/JS files may be blocked');

void describe('robots CSS/JS verdict on a cut file list', () => {
  const allowed = { [ORIGIN]: 'User-agent: *\nDisallow: /private/' };
  const blocking = { [ORIGIN]: 'User-agent: *\nDisallow: /assets/f1.js' };

  void it('is unverified when the list was cut and no listed file is blocked', () => {
    const r = robotsCssJsBlockedVerdict(allowed, assets(5), true);
    assert.strictEqual(r.status, 'unverified');
  });

  void it('is refuted when the whole list was cited and none is blocked', () => {
    assert.strictEqual(robotsCssJsBlockedVerdict(allowed, assets(5)).status, 'refuted');
  });

  void it('is confirmed when the list was cut and a listed file is still blocked', () => {
    assert.strictEqual(robotsCssJsBlockedVerdict(blocking, assets(5), true).status, 'confirmed');
  });
});

void describe('parseReportFindings: listCut', () => {
  const md = (extra: string) =>
    [
      '### CSS/JS files may be blocked',
      '',
      '<span class="sev-high">HIGH</span> · affects 1 page',
      '',
      '**Affected pages**',
      '',
      `- [${ORIGIN}/assets/a.js](${ORIGIN}/assets/a.js)`,
      extra,
      '',
      '**Fix**',
    ].join('\n');

  void it('is set when the block says "and 3 more"', () => {
    assert.strictEqual(finding(md('- and 3 more'))?.listCut, true);
  });

  void it('is not set by "…and N more affected pages"', () => {
    assert.strictEqual(finding(md('- *…and 3 more affected pages*'))?.listCut, undefined);
  });

  void it('is set on a rendered report naming 7 blocked files', () => {
    const f = finding(reportFor(7));
    assert.strictEqual(f?.listCut, true);
    assert.strictEqual(f.exampleUrls.length, 5);
  });

  void it('is not set on a rendered report naming 3 blocked files', () => {
    const f = finding(reportFor(3));
    assert.ok(f);
    assert.strictEqual(f.listCut, undefined);
    assert.strictEqual(f.exampleUrls.length, 3);
  });

  void it('is not set when more pages than listed files are affected but every file is listed', () => {
    const f = finding(reportFor(3, 8));
    assert.ok(f);
    assert.ok(f.count > f.exampleUrls.length);
    assert.strictEqual(f.listCut, undefined);
  });
});
