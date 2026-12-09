import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorAggregator } from '../lib/utils/error-aggregator';
import { AuditOrchestrator } from '../lib/orchestrators/audit-orchestrator';
import { evaluateDesktopLayout } from '../lib/analyzers/visual/layout-integrity-analyzer';
import { runAgenticChecks, llmsTxtFinding, isAgenticFinding } from '../lib/analyzers/agentic/agentic-checks';
import { VISUAL_FINDING_MESSAGES, categorize, isVisualFinding } from '../lib/phase2/categorize';
import { evidenceKindFor } from '../lib/phase2/phase2-runner';
import { AGENTIC_FINDING_MESSAGES, FINDING_KINDS } from '../lib/constants';
import { collectUiFindings } from '../lib/reports/sections/ui-issues';
import { byQuickWinImportance } from '../lib/phase2/phase2-runner';
import { buildAuditModel, readRun } from '../lib/model/build/build-audit-model';
import { getVisualNote } from '../lib/reports/sections/issues-detail';
import { checkFindingSignals, type LiveSignals } from '../lib/phase3/live-verifier';
import { ScoreCalculator } from '../lib/scoring/score-calculator';
import { writeFixtureRun } from './platform/helpers';
import type { Issue } from '../lib/types';

const AGENTIC_MESSAGES = Object.values(AGENTIC_FINDING_MESSAGES).map((m) => m.message);
const ORIGIN = 'https://example.com';

function wideSnapshot(): Parameters<typeof evaluateDesktopLayout>[0] {
  return {
    viewport: { width: 1366, height: 800 },
    scrollWidth: 1700,
    overlaps: [],
    images: [],
    fragments: [],
    entries: [],
    emptyBlocks: [],
  } as unknown as Parameters<typeof evaluateDesktopLayout>[0];
}

function aggregate(issues: Issue[]): ErrorAggregator {
  const agg = new ErrorAggregator();
  for (const i of issues) agg.addError(i.message ?? '', i.detail ?? '', i.severity, i.kind);
  return agg;
}

void describe('finding kind: base behaviour', () => {
  void it('every visual message routes to ux and every agentic message to agentic, with no evidence card', () => {
    for (const m of VISUAL_FINDING_MESSAGES) {
      assert.equal(categorize(m), 'ux', m);
      assert.equal(evidenceKindFor(m), null, m);
    }
    // The two agentic entries that absorb the empty-anchor and form-label findings
    // (consolidate.ts dedup groups) keep those findings' screenshot overlay.
    const ABSORBING: Record<string, string> = {
      'Interactive elements without an accessible name': 'empty-anchor',
      'Form inputs without a label': 'form-label',
    };
    for (const m of AGENTIC_MESSAGES) {
      assert.equal(categorize(m), 'agentic', m);
      const absorbing = Object.keys(ABSORBING).find((t) => m.startsWith(t));
      if (absorbing) assert.deepEqual(evidenceKindFor(m), { type: 'overlay', kind: ABSORBING[absorbing] }, m);
      else assert.equal(evidenceKindFor(m), null, m);
    }
  });
});

void describe('finding kind: kind flows', () => {
  void it('kind flows from the visual and agentic analyzers onto the stored detail', () => {
    const visual = evaluateDesktopLayout(wideSnapshot(), `${ORIGIN}/`);
    const agentic = runAgenticChecks('<html><body><button></button></body></html>').issues;
    assert.ok(visual.length > 0 && agentic.length > 0);
    const details = aggregate([...visual, ...agentic]).getData().details;
    for (const i of [...visual, ...agentic]) {
      assert.ok(i.kind, `${i.message} has a kind`);
      assert.equal(details[i.message!]!.kind, i.kind);
    }
  });

  void it('kind flows through the site-level llms.txt report', () => {
    const agg = new ErrorAggregator();
    AuditOrchestrator.reportLlmsTxtFinding({ hasLlmsTxt: false, status: 'missing' } as never, ORIGIN, (m, d, s, k) =>
      agg.addError(m, d ?? '', s, k),
    );
    assert.equal(
      agg.getData().details[AGENTIC_FINDING_MESSAGES.llmsTxtMissing.message]!.kind,
      'agentic:llms-txt-missing',
    );
    assert.equal(
      llmsTxtFinding({ hasLlmsTxt: false, status: 'missing' } as never, ORIGIN)!.kind,
      'agentic:llms-txt-missing',
    );
  });

  void it('kind flows through a checkpoint restore; issues without a kind store none', () => {
    const agg = aggregate([
      { message: 'Text overlaps other text', detail: 'a', severity: 'medium', kind: 'visual:text-overlap' },
      { message: 'Missing title', detail: 'b', severity: 'high' },
    ]);
    const restored = new ErrorAggregator(JSON.parse(JSON.stringify(agg.getData())));
    const details = restored.getData().details;
    assert.equal(details['Text overlaps other text']!.kind, 'visual:text-overlap');
    assert.equal('kind' in details['Missing title']!, false);
  });

  void it('kind flows: the first non-empty kind for a message is kept', () => {
    const agg = aggregate([
      { message: 'M', detail: 'a', severity: 'low' },
      { message: 'M', detail: 'b', severity: 'low', kind: 'visual:mojibake' },
      { message: 'M', detail: 'c', severity: 'low' },
      { message: 'M', detail: 'd', severity: 'low', kind: 'agentic:hover-only' },
    ]);
    assert.equal(agg.getData().details.M!.kind, 'visual:mojibake');
  });

  void it('kind flows: an unknown stored kind is dropped on restore', () => {
    const restored = new ErrorAggregator({
      overall: ['M'],
      details: { M: { severity: 'low', count: 1, examples: ['a'], kind: 'visual:nope' as never } },
    });
    assert.equal(restored.getData().details.M!.kind, undefined);
  });
});

void describe('finding kind: kind first', () => {
  void it('kind first: a reworded message keeps its section', () => {
    assert.equal(categorize('Pictures look broken', 'visual:broken-images'), 'ux');
    assert.equal(categorize('Buttons lack names', 'agentic:interactive-names'), 'agentic');
    assert.equal(isVisualFinding('Pictures look broken', 'visual:broken-images'), true);
    assert.equal(isAgenticFinding('Buttons lack names', 'agentic:interactive-names'), true);
  });

  void it('kind first: a valid kind wins over a conflicting text match', () => {
    assert.equal(categorize('Form inputs without a label', 'visual:broken-images'), 'ux');
    assert.equal(categorize('Broken images detected', 'agentic:form-labels'), 'agentic');
    assert.equal(isVisualFinding('Broken images detected', 'agentic:form-labels'), false);
    assert.equal(isAgenticFinding('Form inputs without a label', 'visual:broken-images'), false);
  });

  void it('kind first: no kind or an unknown kind routes by text as before', () => {
    for (const kind of [undefined, 'visual:nope', 42]) {
      for (const m of VISUAL_FINDING_MESSAGES) {
        assert.equal(categorize(m, kind), 'ux');
        assert.equal(evidenceKindFor(m, kind), null);
      }
      for (const m of AGENTIC_MESSAGES) assert.equal(categorize(m, kind), 'agentic');
      assert.equal(categorize('Missing canonical URL', kind), categorize('Missing canonical URL'));
      assert.deepEqual(evidenceKindFor('Missing canonical URL', kind), evidenceKindFor('Missing canonical URL'));
    }
  });

  void it('kind first: evidenceKindFor with a kind matches the base result for every message', () => {
    const messages = [...VISUAL_FINDING_MESSAGES, ...AGENTIC_MESSAGES];
    for (const kind of FINDING_KINDS) {
      for (const m of messages) assert.deepEqual(evidenceKindFor(m, kind), evidenceKindFor(m));
    }
  });

  void it('kind first: the UI section lists a visual-kind detail under a reworded message', () => {
    const findings = collectUiFindings([], {
      'Pictures look broken': { severity: 'high', examples: ['x'], kind: 'visual:broken-images' },
      'Missing title': { severity: 'high', examples: ['y'] },
    });
    assert.deepEqual(
      findings.map((f) => f.message),
      ['Pictures look broken'],
    );
  });
});

void describe('finding kind: callers route by kind first', () => {
  void it('kind first: platform model gives a reworded finding its kind category and the same id and code', () => {
    const { runDir, cleanup } = writeFixtureRun();
    try {
      const build = (kinds: Record<string, string | undefined>) => {
        const source = readRun(runDir);
        const details: Record<string, unknown> = {};
        for (const [message, kind] of Object.entries(kinds))
          details[message] = { severity: 'high', count: 1, examples: [], ...(kind && { kind }) };
        source.analysis = { ...source.analysis, details };
        return buildAuditModel({ runDir, auditId: '11111111-1111-4111-8111-111111111111' }, source).findings;
      };
      const kinds = {
        'Pictures look broken': 'visual:broken-images',
        'Buttons have no name': 'agentic:interactive-names',
      };
      const withKind = build(kinds);
      const noKind = build({ 'Pictures look broken': undefined, 'Buttons have no name': undefined });
      assert.deepEqual(
        withKind.map((f) => f.category),
        ['ux', 'agentic'],
      );
      assert.deepEqual(
        withKind.map((f) => [f.id, f.code]),
        noKind.map((f) => [f.id, f.code]),
      );
    } finally {
      cleanup();
    }
  });

  void it('kind first: visual note is hidden by a visual kind and shown without one', () => {
    const run = { visual: true };
    assert.equal(getVisualNote(run, [['Pictures look broken', { kind: 'visual:broken-images' }]]), '');
    assert.notEqual(getVisualNote(run, [['Pictures look broken', {}]]), '');
    assert.notEqual(getVisualNote(run, [['Missing title', { kind: 'agentic:form-labels' }]]), '');
  });

  void it('kind first: live verifier never refutes a reworded visual or agentic finding', () => {
    const signals = {} as LiveSignals;
    for (const kind of ['visual:broken-images', 'agentic:form-labels'] as const) {
      const r = checkFindingSignals('Title missing on page', signals, 1, kind);
      assert.equal(r.status, 'unverified', kind);
      assert.match(r.reason ?? '', kind.startsWith('visual') ? /rendered-page defect/ : /agentic-browsing/);
    }
    assert.doesNotMatch(checkFindingSignals('Pictures look broken', signals).reason ?? '', /rendered-page|agentic/);
  });

  void it('kind first: quick win carries its kind and ranks with UX', () => {
    const [win] = ScoreCalculator.identifyQuickWins({
      'SSL certificate has expired': { severity: 'high', count: 40, examples: [], kind: 'visual:broken-images' },
    } as unknown as Parameters<typeof ScoreCalculator.identifyQuickWins>[0]);
    assert.equal(win?.kind, 'visual:broken-images');
    const security = { ...win, issue: 'SSL certificate is invalid', kind: undefined };
    const seo = { ...security, issue: 'Missing title tag' };
    assert.deepEqual(
      [security, win, seo].sort(byQuickWinImportance).map((w) => w.issue),
      ['Missing title tag', 'SSL certificate has expired', 'SSL certificate is invalid'],
    );
  });
});
