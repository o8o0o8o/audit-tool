/**
 * An audit run before the print report shipped has none: the PDF job rebuilds it from the run's raw
 * archive, and the stored dashboard served for it is given the link to it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rebuildPrintReport } from '../lib/platform-worker/render-pdf-job';
import { linkPrintReport } from '../web/lib/core/reports';
import { writeFixtureRun } from './platform/helpers';

void test('the print report is rebuilt from a raw archive of the run', () => {
  const run = writeFixtureRun({ domain: 'rebuild.example' });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rebuild-'));
  try {
    mkdirSync(path.join(dir, 'model'));
    execFileSync('tar', ['-czf', path.join(dir, 'model/raw-archive.tar.gz'), '-C', run.runDir, '.']);
    const out = rebuildPrintReport(process.cwd(), dir, 'model/raw-archive.tar.gz', { preset: null, sections: [] });
    assert.equal(out, path.join(dir, 'audit-report.print.html'));
    assert.match(readFileSync(out, 'utf8'), /<html/i);
    assert.ok(!existsSync(path.join(dir, 'model/raw-archive.tar.gz')), 'archive removed after unpacking');
    assert.ok(!existsSync(path.join(dir, '_dashboard.html')), 'the dashboard is not kept');
  } finally {
    run.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('a missing raw archive fails the rebuild', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rebuild-'));
  try {
    assert.throws(
      () => rebuildPrintReport(process.cwd(), dir, 'model/raw-archive.tar.gz', { preset: null, sections: [] }),
      /raw archive/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('the stored dashboard links the print report only when one exists', () => {
  const html = '<!DOCTYPE html><html><body>report</body></html>';
  assert.equal(linkPrintReport(html, false), html);
  const linked = linkPrintReport(html, true);
  assert.ok(linked.startsWith('<!DOCTYPE html>'), 'nothing before the doctype');
  assert.match(linked, /window\.PRINT_REPORT = "audit-report\.print\.html"/);
  const already = '<html><script>window.PRINT_REPORT = "x";</script></html>';
  assert.equal(linkPrintReport(already, true), already);
});
