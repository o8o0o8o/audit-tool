/**
 * A continued audit starts from the first audit's stored run without its reports, so a report of
 * the first audit is never uploaded as the continued audit's own (when its Phase 2 fails).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dropReportOutputs } from '../lib/platform-worker/run';

void describe('continued audit: restored run folder', () => {
  void it('drops the reports and their state files, keeps the checkpoint, inputs and evidence', () => {
    const runDir = mkdtempSync(path.join(tmpdir(), 'continue-reports-'));
    const keep = [
      'manifest.json.gz',
      'metadata.json.gz',
      'analysis.json.gz',
      'sitemap-held.json.gz',
      'failedPages.json',
      'content-research-data.json',
    ];
    const drop = [
      'audit-report.md',
      'audit-report.html',
      'audit-report.pdf',
      'audit-report.verified.md',
      'example.com.html',
      'pages_overview.csv',
      'badge.svg',
      'phase2-state.json',
      'content-research-state.json',
    ];
    for (const f of [...keep, ...drop]) writeFileSync(path.join(runDir, f), 'x');
    mkdirSync(path.join(runDir, 'evidence', 'home'), { recursive: true });
    writeFileSync(path.join(runDir, 'evidence', 'home', 'page.html'), 'x');
    mkdirSync(path.join(runDir, 'pages'));

    assert.deepEqual(dropReportOutputs(runDir).sort(), [...drop].sort());
    assert.deepEqual(readdirSync(runDir).sort(), [...keep, 'evidence', 'pages'].sort());
    assert.deepEqual(readdirSync(path.join(runDir, 'evidence', 'home')), ['page.html']);
  });
});
