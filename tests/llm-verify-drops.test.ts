import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mayDropAsFalsePositive, parseVerifyResult, selectLlmDrops, type VerifyDrop } from '../lib/phase2/llm-verify';
import { writePhase2DropReport, writeRefutedReport } from '../lib/phase2/refuted-report';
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

  void it('applies an allowed false positive and a duplicate that names the finding it repeats', () => {
    const entries: Array<[string, IssueDetail]> = [
      ['Missing title', detail('critical')],
      ['Title too long', detail('medium')],
      ['No CAA record', detail('low')],
      ['Pages missing a title tag', detail('high')],
      ['Title longer than 60 characters', detail('low')],
    ];
    const drops: VerifyDrop[] = [
      { index: 0, kind: 'false-positive', reason: 'looks fine' },
      { index: 1, kind: 'false-positive', reason: 'titles are within limits' },
      { index: 2, kind: 'false-positive', reason: 'CAA is optional' },
      { index: 3, kind: 'duplicate', duplicateOf: 0, reason: 'same as Missing title' },
      { index: 4, kind: 'duplicate', duplicateOf: 1, reason: 'same as Title too long' },
      { index: 9, kind: 'duplicate', duplicateOf: 0, reason: 'out of range' },
    ];
    const { applied, refused } = selectLlmDrops(drops, entries);
    assert.deepStrictEqual(
      applied.map((a) => [a.message, a.keptMessage]),
      [
        ['Title too long', undefined],
      ],
    );
    assert.deepStrictEqual(
      refused.map((r) => r.message),
      ['Missing title', 'No CAA record', 'Pages missing a title tag', 'Title longer than 60 characters'],
    );
  });
});

void describe('phase2 AI review — replies that must not remove a finding', () => {
  const entries: Array<[string, IssueDetail]> = [
    ['Git repository exposed', detail('critical')],
    ['Missing title', detail('critical')],
    ['Pages without title', detail('high')],
    ['Title too long', detail('medium')],
    ['No CAA record', detail('low')],
    ['Description too short', detail('low')],
  ];
  const select = (raw: string) =>
    selectLlmDrops(
      parseVerifyResult(
        raw,
        entries.map((_, i) => i),
      ),
      entries,
    );

  void it('ignores a drop with a missing or unknown kind', () => {
    for (const raw of ['{"drop":[{"index":0,"reason":"not real"}]}', '{"drop":[{"index":0,"kind":"remove"}]}']) {
      const { applied, refused } = select(raw);
      assert.deepStrictEqual(applied, [], raw);
      assert.deepStrictEqual(refused, [], raw);
    }
  });

  void it('refuses a duplicate without a valid duplicateOf', () => {
    for (const raw of [
      '{"drop":[{"index":3,"kind":"duplicate","reason":"dup"}]}',
      '{"drop":[{"index":3,"kind":"duplicate","duplicateOf":3}]}',
      '{"drop":[{"index":3,"kind":"duplicate","duplicateOf":42}]}',
    ]) {
      const { applied, refused } = select(raw);
      assert.deepStrictEqual(applied, [], raw);
      assert.match(refused[0]?.why ?? '', /without the finding it repeats/, raw);
    }
  });

  void it('keeps one of two findings that name each other as duplicates', () => {
    const { applied, refused } = select(
      '{"drop":[{"index":3,"kind":"duplicate","duplicateOf":5},{"index":5,"kind":"duplicate","duplicateOf":3}]}',
    );
    assert.deepStrictEqual(
      applied.map((a) => a.message),
      ['Title too long'],
    );
    assert.deepStrictEqual(
      refused.map((r) => r.message),
      ['Description too short'],
    );
  });

  void it('never drops a HIGH / CRITICAL finding as a duplicate, even of one that stays', () => {
    let r = select(
      '{"drop":[{"index":1,"kind":"duplicate","duplicateOf":2},{"index":2,"kind":"duplicate","duplicateOf":1}]}',
    );
    assert.deepStrictEqual(r.applied, []);
    assert.ok(r.refused.every((x) => /never removed as a duplicate/.test(x.why)));
    // The second review's cases: a distinct HIGH or CRITICAL finding of a coarse
    // shared family is not proof of a repeat.
    r = select('{"drop":[{"index":2,"kind":"duplicate","duplicateOf":1}]}');
    assert.deepStrictEqual(r.applied, []);
    r = select('{"drop":[{"index":0,"kind":"duplicate","duplicateOf":1}]}');
    assert.deepStrictEqual(r.applied, []);
  });

  void it('never drops a duplicate whose kept finding is removed, or a probe finding for another family', () => {
    let r = select('{"drop":[{"index":3,"kind":"false-positive"},{"index":5,"kind":"duplicate","duplicateOf":3}]}');
    assert.deepStrictEqual(
      r.applied.map((a) => a.message),
      ['Title too long'],
    );
    assert.match(r.refused[0]?.why ?? '', /removed too/);
    r = select('{"drop":[{"index":4,"kind":"duplicate","duplicateOf":3}]}');
    assert.deepStrictEqual(r.applied, []);
    assert.match(r.refused[0]?.why ?? '', /never removed as a duplicate/);
    r = select('{"drop":[{"index":0,"kind":"duplicate","duplicateOf":1}]}');
    assert.deepStrictEqual(r.applied, [], 'an exposed .git is not a duplicate of an SEO finding');
  });

  void it('never drops a finding that another applied duplicate keeps', () => {
    const r = select(
      '{"drop":[{"index":5,"kind":"duplicate","duplicateOf":3},{"index":3,"kind":"duplicate","duplicateOf":2}]}',
    );
    assert.deepStrictEqual(
      r.applied.map((a) => a.message),
      ['Description too short'],
    );
    assert.match(r.refused[0]?.why ?? '', /another removed duplicate repeats this finding/);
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

  void it('deletes a file left by an earlier run when there is nothing to list', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refuted-stale-'));
    const file = path.join(dir, 'audit-report.refuted.md');
    fs.writeFileSync(file, '# old list');
    assert.strictEqual(writeRefutedReport(dir, 'e.com', 'live', []), null);
    assert.strictEqual(fs.existsSync(file), false);
  });

  void it('a Phase 2 run removes the earlier verified report and refutes and lists only its own drops', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refuted-rerun-'));
    for (const name of ['audit-report.verified.md', 'audit-report.verified.pdf'])
      fs.writeFileSync(path.join(dir, name), 'old');
    writeRefutedReport(dir, 'e.com', 'live', [{ title: 'Old refute', reason: 'r' }], llmDropped);
    const out = writePhase2DropReport(dir, 'e.com', llmDropped);
    assert.ok(out);
    const md = fs.readFileSync(out, 'utf8');
    assert.match(md, /Removed by the AI review/);
    assert.doesNotMatch(md, /Old refute/);
    assert.strictEqual(fs.existsSync(path.join(dir, 'audit-report.verified.md')), false);
    assert.strictEqual(fs.existsSync(path.join(dir, 'audit-report.verified.pdf')), false);
    // A re-run without --llm leaves no list at all.
    assert.strictEqual(writePhase2DropReport(dir, 'e.com', []), null);
    assert.strictEqual(fs.existsSync(path.join(dir, 'audit-report.refuted.md')), false);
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
