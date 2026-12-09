import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mayDropAsFalsePositive, selectLlmDrops, type VerifyDrop } from '../lib/phase2/llm-verify';
import { writeRefutedReport } from '../lib/phase2/refuted-report';
import { loadPhase2State } from '../lib/phase3/verify-runner';
import type { IssueDetail } from '../lib/phase2/types';

const detail = (severity: string, extra: Partial<IssueDetail> = {}): IssueDetail => ({
  severity,
  count: 2,
  examples: ['<a href="https://e.com/a">https://e.com/a</a>'],
  ...extra,
});

void describe('phase2 AI review — what a false-positive call may drop', () => {
  void it('allows only MEDIUM and LOW findings', () => {
    assert.ok(mayDropAsFalsePositive('Title too long', detail('medium')));
    assert.ok(mayDropAsFalsePositive('Title too long', detail('LOW')));
    assert.ok(!mayDropAsFalsePositive('Missing title', detail('critical')));
    assert.ok(!mayDropAsFalsePositive('Missing canonical URL', detail('high')));
  });

  void it('never drops the probe-based families, whatever the severity', () => {
    // Domain & Exposure, Analytics & Tags, visual, agentic.
    assert.ok(!mayDropAsFalsePositive('No CAA record', detail('low')));
    assert.ok(!mayDropAsFalsePositive('GA4 debug mode enabled', detail('medium')));
    assert.ok(!mayDropAsFalsePositive('Placeholder text (lorem ipsum) on page', detail('medium')));
    assert.ok(
      !mayDropAsFalsePositive('Some reworded UI defect', detail('medium', { kind: 'visual:placeholder-text' })),
    );
    assert.ok(!mayDropAsFalsePositive('Unlabeled click targets without an interactive role', detail('medium')));
  });

  void it('applies duplicates at any severity and refuses the other false positives', () => {
    const entries: Array<[string, IssueDetail]> = [
      ['Missing title', detail('critical')],
      ['Title too long', detail('medium')],
      ['No CAA record', detail('low')],
      ['Pages missing a title tag', detail('high')],
    ];
    const drops: VerifyDrop[] = [
      { index: 0, kind: 'false-positive', reason: 'looks fine' },
      { index: 1, kind: 'false-positive', reason: 'titles are within limits' },
      { index: 2, kind: 'false-positive', reason: 'CAA is optional' },
      { index: 3, kind: 'duplicate', reason: 'same as Missing title' },
      { index: 9, kind: 'duplicate', reason: 'out of range' },
    ];
    const { applied, refused } = selectLlmDrops(drops, entries);
    assert.deepStrictEqual(
      applied.map((a) => a.message),
      ['Title too long', 'Pages missing a title tag'],
    );
    assert.deepStrictEqual(
      refused.map((r) => r.message),
      ['Missing title', 'No CAA record'],
    );
  });
});

void describe('audit-report.refuted.md — AI review drops', () => {
  const llmDropped = [
    {
      title: 'Title too long',
      severity: 'medium',
      kind: 'false-positive',
      exampleUrl: 'https://e.com/a',
      reason: 'titles are within limits',
    },
  ];

  void it('lists the AI review drops with their reason when nothing was refuted by verification', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refuted-llm-'));
    const out = writeRefutedReport(dir, 'e.com', 'live', [], llmDropped);
    assert.ok(out);
    const md = fs.readFileSync(out, 'utf8');
    assert.match(md, /1 finding\(s\) dropped/);
    assert.match(md, /## Removed by the AI review/);
    assert.match(md, /### Title too long/);
    assert.match(md, /MEDIUM · kind: `false-positive`/);
    assert.match(md, /\*\*Why dropped:\*\* titles are within limits/);
    assert.doesNotMatch(md, /Refuted by verification/);
  });

  void it('keeps both sources when verification refutes too', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refuted-both-'));
    const refuted = [{ title: 'Missing main landmark', severity: 'low', reason: 'page has <main>' }];
    const md = fs.readFileSync(writeRefutedReport(dir, 'e.com', 'live', refuted, llmDropped) as string, 'utf8');
    assert.match(md, /2 finding\(s\) dropped/);
    assert.match(md, /## Refuted by verification[\s\S]*### Missing main landmark[\s\S]*## Removed by the AI review/);
  });

  void it('Phase 3 reads the AI review drops back from phase2-state.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2state-llm-'));
    const state = {
      version: 1,
      generatedAt: '2026-12-09T00:00:00.000Z',
      suppressed: ['Title too long'],
      llmDropped,
      narratives: {},
      anomalies: [],
      noScore: false,
    };
    fs.writeFileSync(path.join(dir, 'phase2-state.json'), JSON.stringify(state));
    assert.deepStrictEqual(loadPhase2State(dir)?.llmDropped, llmDropped);
  });
});
