/**
 * Scores the reports can trust:
 *  - a category with nothing measured is absent (never 100 or 0), and a run where no page loaded
 *    has no score at all; every reader shows "not measured";
 *  - History says when scores are not comparable (scoring rules changed), in the full report;
 *  - History is read as of the rendered run, and a findings filter never compares with unfiltered history;
 *  - agentic and visual findings never count in the SEO or Technical score.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScoreCalculator, scoredFindings } from '../lib/scoring/score-calculator';
import { classifyIssue } from '../lib/scoring/seo-catalog';
import { SCORING_VERSION, SCORES_NOT_COMPARABLE_NOTE } from '../lib/scoring/scoring-version';
import { AGENTIC_FINDING_MESSAGES, FINDING_KINDS } from '../lib/constants';
import { VISUAL_FINDING_MESSAGES } from '../lib/phase2/categorize';
import { HistoryManager } from '../historyManager';
import { generateSummaryCSV } from '../generateCSV';
import { generateHTML } from '../generateHTML';
import { generateBadgeSVG } from '../lib/utils/badge-generator';
import { getExecutiveSummary } from '../lib/reports/sections/executive-summary';
import { FILTERED_HISTORY_NOTE } from '../lib/reports/sections/historical-progress';
import { ReportDataProcessor } from '../lib/reports/data-processor';
import { preparedDetails, reportScoring } from '../lib/phase2/phase2-runner';
import type { AnalysisDetail, AuditSnapshot, PageData, PageInfo, ReportSectionData } from '../lib/types';
import type { AuditArtifacts, IssueDetail } from '../lib/phase2/types';

const NO_SEVERITY = { critical: [], high: [], medium: [], low: [] };

/** A run where a firewall answered 403 to every page: the page analyzers never ran. */
function blockedRun() {
  const pages: Record<string, PageInfo> = Object.fromEntries(
    ['/', '/a', '/b'].map((p) => [
      `https://example.com${p}`,
      { url: `https://example.com${p}`, status: 403 } as PageInfo,
    ]),
  );
  const pageData = {
    pages,
    processedPages: Object.keys(pages),
    totalWithoutError: 0,
    totalWithError: 3,
    byError: { '403': Object.keys(pages), total403: 3 },
    attempts: {},
  } as unknown as PageData;
  const details: Record<string, AnalysisDetail> = {
    'Missing canonical URL': { severity: 'high', count: 3, examples: Object.keys(pages) } as AnalysisDetail,
  };
  return { pages, pageData, details, bySeverity: { ...NO_SEVERITY, high: ['Missing canonical URL'] } };
}

void describe('a category with nothing measured has no score', () => {
  void it('a fully blocked run has no category scores and no overall score', () => {
    const run = blockedRun();
    const summary = ScoreCalculator.calculateSummary(
      { bySeverity: run.bySeverity, details: run.details },
      run.pageData,
      run.pages,
    );
    assert.deepEqual(summary.categoryScores, {});
    assert.equal('overallScore' in summary, false, 'no overall score, not 0 and not 100');
    assert.equal(summary.passRate, 0);
  });

  void it('pages that loaded without accessibility or security results leave those two out', () => {
    const pages = { 'https://example.com/': { url: 'https://example.com/', status: 200 } as PageInfo };
    const scores = ScoreCalculator.calculateCategoryScores({ bySeverity: NO_SEVERITY, details: {} }, pages);
    assert.equal(scores.seo, 100);
    assert.equal(scores.technical, 100);
    assert.equal(scores.accessibility, undefined, 'was 100 with no sample');
    assert.equal(scores.security, undefined, 'was 100 with no sample');
  });

  void it('a page without a status, or a salvage record that answered 403, was not read: no score', () => {
    const scoreOf = (page: Partial<PageInfo>) =>
      ScoreCalculator.calculateCategoryScores(
        { bySeverity: NO_SEVERITY, details: {} },
        { 'https://example.com/': { url: 'https://example.com/', ...page } as PageInfo },
      );
    assert.deepEqual(scoreOf({}), {}, 'no status: not analyzed, was 100/100/100');
    assert.deepEqual(scoreOf({ statusCode: 403 }), {}, 'a salvage record carries statusCode');
    assert.equal(scoreOf({ statusCode: 200 }).seo, 100, 'statusCode 200 is read');
    assert.deepEqual(scoreOf({ status: 200, redirectOnly: true }), {}, 'a redirect stub is not a page');
    // The crawler analyzes only a 200: a 202 firewall challenge or a 204 is an error, not a page.
    assert.deepEqual(scoreOf({ status: 202 }), {}, 'a 202 challenge page was not analyzed');
    assert.deepEqual(scoreOf({ status: 204 }), {}, 'a 204 was not analyzed');
  });

  void it('measured accessibility and security still score', () => {
    const pages = {
      'https://example.com/': {
        url: 'https://example.com/',
        status: 200,
        security: { securityScore: 40 },
        accessibility: { a11yScore: 70 },
      } as unknown as PageInfo,
    };
    const scores = ScoreCalculator.calculateCategoryScores({ bySeverity: NO_SEVERITY, details: {} }, pages);
    assert.equal(scores.security, 40);
    assert.equal(scores.accessibility, 70);
  });

  void it('the summary CSV says "not measured", never 0 / F', () => {
    const csv = generateSummaryCSV({
      analysis: { summary: { totalIssues: 1, categoryScores: { seo: 80 } } },
    } as unknown as Parameters<typeof generateSummaryCSV>[0]);
    assert.match(csv, /Overall score,not measured/);
    assert.match(csv, /Grade,not measured/);
    assert.match(csv, /SEO Score,80/);
    assert.match(csv, /Accessibility Score,not measured/);
    assert.match(csv, /Security Score,not measured/);
    assert.doesNotMatch(csv, /Score,0\b/);
  });

  void it('history stores no score as null and never subtracts it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'score-history-'));
    try {
      const manager = new HistoryManager('example.com', dir);
      manager.addAuditSnapshot(
        { analysis: { summary: { overallScore: 70, categoryScores: { seo: 70, accessibility: 90 } } } } as never,
        '2026-12-01_10-00-00',
      );
      manager.addAuditSnapshot({ analysis: { summary: { categoryScores: {} } } } as never, '2026-12-02_10-00-00');
      const [prev, blocked] = manager.getAllAudits();
      assert.equal(blocked!.summary.overallScore, null);
      const cmp = manager.compareAudits(prev!, blocked!);
      assert.equal(cmp.scoreChange, null);
      assert.deepEqual(cmp.categoryDeltas, {});
      const trend = manager.generateTrendData()!;
      assert.deepEqual(trend.overallScores, [70, null]);
      assert.deepEqual(trend.categoryScores.accessibility, [90, null]);
      assert.deepEqual(trend.categoryScores.security, [null, null], 'a category never measured is a gap, not 0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('the executive summary shows "not measured" and no category bars', () => {
    const html = getExecutiveSummary({
      jsonData: { analysis: { summary: { totalIssues: 1, categoryScores: {} } } },
      pages: [],
      pageData: {} as ReportSectionData['pageData'],
    } as unknown as ReportSectionData);
    assert.match(html, /score-number">n\/a</);
    assert.match(html, /not measured/);
    assert.doesNotMatch(html, /score-number [a-z]+">0</);
    assert.doesNotMatch(html, /Category health/);
  });

  void it('a two-site summary with one side unscored says so, with no delta', () => {
    const summary = (overallScore?: number) => ({
      analysis: { summary: { totalIssues: 1, overallScore, categoryScores: {} } },
    });
    const html = getExecutiveSummary({
      jsonData: summary(70),
      pages: [],
      pageData: {} as ReportSectionData['pageData'],
      comparison: { compareJsonData: summary(undefined), originDomainName: 'a.com', compareDomainName: 'b.com' },
    } as unknown as ReportSectionData);
    assert.match(html, /Not measured on one site/);
    assert.doesNotMatch(html, /Origin is better|Compare is better/);
  });

  void it('the badge reads n/a', () => {
    const svg = generateBadgeSVG(null, 'example.com');
    assert.match(svg, />n\/a</);
    assert.doesNotMatch(svg, />0</);
  });

  void it('the Phase 2 report keeps no score when a checks filter rescoring finds none saved', () => {
    const run = blockedRun();
    const artifacts = {
      runDir: '/nonexistent/score-accuracy',
      analysis: { details: run.details, bySeverity: run.bySeverity, summary: { categoryScores: {} } },
      manifest: { progress: run.pageData, files: { pageBatches: [] }, evidence: null },
      metadata: {},
      repoAnalysis: null,
    } as unknown as AuditArtifacts;
    assert.deepEqual(reportScoring(artifacts, new Set(), ['seo']).categoryScores, {});
  });
});

void describe('agentic and visual findings never score SEO or Technical', () => {
  const pages = { 'https://example.com/': { url: 'https://example.com/', status: 200 } as PageInfo };

  void it('every agentic and visual message routes away from SEO / Technical, with or without its kind', () => {
    for (const { message, severity, kind } of Object.values(AGENTIC_FINDING_MESSAGES)) {
      assert.equal(classifyIssue(message, severity, kind).category, 'agentic', message);
      assert.equal(classifyIssue(message, severity).category, 'agentic', `${message} (no kind)`);
    }
    for (const message of VISUAL_FINDING_MESSAGES) {
      assert.equal(classifyIssue(message, 'high').category, 'ux', message);
    }
    for (const kind of FINDING_KINDS) {
      const category = classifyIssue('Reworded finding title', 'critical', kind).category;
      assert.ok(category === 'agentic' || category === 'ux', `${kind} → ${category}`);
    }
  });

  void it('a HIGH agentic finding on every page leaves the SEO score at 100', () => {
    const { message, severity, kind } = AGENTIC_FINDING_MESSAGES.interactiveNames;
    const details = {
      [message]: { severity, kind, count: 1, examples: ['https://example.com/'] } as AnalysisDetail,
    };
    const scores = ScoreCalculator.calculateCategoryScores(
      { bySeverity: { ...NO_SEVERITY, high: [message] }, details },
      pages,
    );
    assert.equal(scores.seo, 100, 'was 50: "Interactive elements without an accessible name" fell back to SEO');
    assert.equal(scoredFindings({ details }, 1).length, 0, 'no "+N pts to SEO" chip');
  });

  void it('an error-tier visual finding leaves the Technical score at 100', () => {
    const details = {
      'Broken images detected': {
        severity: 'high',
        kind: 'visual:broken-images',
        count: 1,
        examples: ['https://example.com/'],
      } as AnalysisDetail,
    };
    const scores = ScoreCalculator.calculateCategoryScores({ bySeverity: NO_SEVERITY, details }, pages);
    assert.equal(scores.technical, 100);
  });

  void it('other findings still score as before', () => {
    assert.deepEqual(classifyIssue('Missing canonical URL', 'high').category, 'seo');
  });

  void it('severity moderation leaves agentic and visual findings at their own severity', () => {
    const { message, severity, kind } = AGENTIC_FINDING_MESSAGES.interactiveNames;
    const details: Record<string, IssueDetail> = {
      [message]: { severity, kind, count: 3, examples: [] } as unknown as IssueDetail,
      'Text overlaps other text': {
        severity: 'high',
        kind: 'visual:text-overlap',
        count: 2,
        examples: [],
      } as unknown as IssueDetail,
      'Uncatalogued heading finding': { severity: 'high', count: 2, examples: [] } as unknown as IssueDetail,
    };
    const artifacts = {
      runDir: '/nonexistent/score-accuracy',
      analysis: {
        details,
        bySeverity: {},
        summary: { categoryScores: { seo: 95, technical: 95, agentic: 95 } },
      },
      manifest: { progress: { pages: {} }, files: { pageBatches: [] }, evidence: null },
      metadata: {},
      repoAnalysis: null,
    } as unknown as AuditArtifacts;
    const prepared = preparedDetails(artifacts, new Set());
    assert.equal(prepared[message]?.severity, 'high', 'not capped by the Agentic score');
    assert.equal(prepared['Text overlaps other text']?.severity, 'high', 'not capped by any score');
    assert.equal(prepared['Uncatalogued heading finding']?.severity, 'medium', 'SEO findings still are');
  });
});

// ─── Full report rendering with history on disk ─────────────────────────────

const fixtureAudit = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'report-fixture', 'audit.json'), 'utf8'),
) as Record<string, unknown>;

const RUNS = ['2026-12-01_10-00-00', '2026-12-02_10-00-00', '2026-12-03_10-00-00'] as const;

function snapshot(
  runTimestamp: string | null,
  overallScore: number,
  scoringVersion = SCORING_VERSION,
  issues: AuditSnapshot['issues'] = {},
): AuditSnapshot {
  return {
    timestamp: '2026-12-01T10:00:00.000Z',
    date: runTimestamp ?? 'legacy',
    runTimestamp,
    scoringVersion,
    summary: {
      overallScore,
      totalIssues: 10,
      criticalCount: 0,
      highCount: 1,
      mediumCount: 0,
      lowCount: 0,
      passRate: 100,
      categoryScores: { seo: overallScore },
      totalPages: 5,
      pagesWithErrors: 0,
      sitemapUrls: 5,
    },
    issues,
    performance: null,
    technologies: [],
    insights: null,
    quickWins: [],
  } as AuditSnapshot;
}

void describe('History in the full report', () => {
  let root = '';
  const cwd = process.cwd();
  const domainDir = () => path.join(root, 'audit-results', 'example.com');

  /** Writes a run folder with the fixture audit (scored `overallScore`) and returns its file. */
  function writeRun(stamp: string, overallScore: number): string {
    const dir = path.join(domainDir(), stamp);
    mkdirSync(dir, { recursive: true });
    const audit = structuredClone(fixtureAudit) as { analysis: { summary: Record<string, unknown> } };
    audit.analysis.summary = { ...audit.analysis.summary, overallScore, categoryScores: { seo: overallScore } };
    const file = path.join(dir, 'audit.json');
    writeFileSync(file, JSON.stringify(audit));
    return file;
  }

  function writeHistory(audits: AuditSnapshot[]): void {
    new HistoryManager('example.com').saveHistory({ domain: 'example.com', audits });
  }

  function render(file: string, selection: Parameters<typeof generateHTML>[4] = {}): string {
    const out = path.join(root, 'out.html');
    generateHTML(file, 'example.com', out, undefined, selection);
    return readFileSync(out, 'utf8');
  }

  before(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'score-report-'));
    process.chdir(root);
  });
  after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });

  void it('says scores are not comparable after a scoring-version change (no Score Change card)', () => {
    const file = writeRun(RUNS[1], 50);
    writeHistory([snapshot(RUNS[0], 90, SCORING_VERSION - 1), snapshot(RUNS[1], 50)]);
    const html = render(file);
    assert.match(html, /Historical Progress/);
    assert.ok(
      html.includes(SCORES_NOT_COMPARABLE_NOTE.replace(/'/g, '&#039;')) || html.includes(SCORES_NOT_COMPARABLE_NOTE),
    );
    assert.doesNotMatch(html, /Score Change/, 'was "Score Change -40"');
  });

  void it('shows the score change when both audits use the same rules', () => {
    const file = writeRun(RUNS[1], 50);
    writeHistory([snapshot(RUNS[0], 90), snapshot(RUNS[1], 50)]);
    const html = render(file);
    assert.match(html, /Score Change/);
    assert.ok(!html.includes(SCORES_NOT_COMPARABLE_NOTE));
  });

  void it('compares the rendered run with the audit before it, not with a later one', () => {
    writeRun(RUNS[0], 40);
    writeRun(RUNS[2], 90);
    writeHistory([snapshot(RUNS[0], 40), snapshot(RUNS[1], 50), snapshot(RUNS[2], 90)]);
    const data = ReportDataProcessor.loadHistory('example.com', { runTimestamp: RUNS[1], settings: null })!;
    assert.equal(data.previousAudit?.runTimestamp, RUNS[0]);
    assert.equal(data.currentSnapshot?.runTimestamp, RUNS[1]);
    assert.deepEqual(data.trendData?.scores, [40, 50], 'the trend stops at the rendered run');
    // Rendering the older run: before the fix it was compared with the newest two (50 → 90).
    const html = render(writeRun(RUNS[1], 50));
    assert.match(html, /Trends across 2 audits/);
  });

  void it('a run that has no snapshot gets no history; a history without run links falls back to the newest two', () => {
    writeHistory([snapshot(RUNS[0], 40), snapshot(RUNS[1], 50)]);
    assert.equal(ReportDataProcessor.loadHistory('example.com', { runTimestamp: '2026-12-09_10-00-00', settings: null }), null);
    writeHistory([snapshot(null, 40), snapshot(null, 50)]);
    assert.equal(ReportDataProcessor.loadHistory('example.com', { runTimestamp: RUNS[1], settings: null })?.previousAudit?.summary.overallScore, 40);
  });

  void it('with a findings filter, compares no scores or issue counts with unfiltered history', () => {
    const file = writeRun(RUNS[1], 50);
    writeHistory([snapshot(RUNS[0], 90), snapshot(RUNS[1], 50)]);
    const html = render(file, { checks: ['seo'] });
    assert.match(html, /Historical Progress/);
    assert.doesNotMatch(html, /Score Change/);
    assert.doesNotMatch(html, /Issues Change/);
    assert.doesNotMatch(html, /Category Changes vs Previous Audit/);
    assert.ok(html.includes(FILTERED_HISTORY_NOTE));
  });

  void it('with a findings filter, the per-issue trends are hidden too', () => {
    const file = writeRun(RUNS[1], 50);
    const issues = { 'Trend marker issue': { severity: 'high', count: 3 } } as unknown as AuditSnapshot['issues'];
    writeHistory([snapshot(RUNS[0], 90, SCORING_VERSION, issues), snapshot(RUNS[1], 50, SCORING_VERSION, issues)]);
    assert.match(render(file), /Issue Changes Between Audits/, 'shown without a filter');
    assert.doesNotMatch(render(file, { checks: ['seo'] }), /Issue Changes Between Audits/);
  });

  void it('a platform History entry the platform could not re-score is not compared', () => {
    const file = writeRun(RUNS[1], 50);
    writeHistory([]);
    const html = render(file, {
      rescore: true,
      history: [
        {
          date: '2026-12-01T10:00:00.000Z',
          overallScore: 90,
          categoryScores: { seo: 90 },
          totalIssues: 3,
          critical: 0,
          high: 1,
          scoredWithCurrentRules: false,
        },
      ],
    });
    assert.doesNotMatch(html, /Score Change/);
    assert.ok(
      html.includes(SCORES_NOT_COMPARABLE_NOTE.replace(/'/g, '&#039;')) || html.includes(SCORES_NOT_COMPARABLE_NOTE),
    );
  });

  void it('platform history (rescored with the current rules) stays comparable', () => {
    const file = writeRun(RUNS[1], 50);
    writeHistory([]);
    const html = render(file, {
      rescore: true,
      history: [
        {
          date: '2026-12-01T10:00:00.000Z',
          overallScore: 90,
          categoryScores: { seo: 90 },
          totalIssues: 3,
          critical: 0,
          high: 1,
        },
      ],
    });
    assert.match(html, /Score Change/);
    assert.ok(!html.includes(SCORES_NOT_COMPARABLE_NOTE));
  });
});
