/**
 * The platform's rebuilt report links the print report only when the audit stores one
 * (web/lib/core/render-report.ts): audits from before the print report print the dashboard.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateHTML, PRINT_REPORT_FILE } from '../generateHTML';
import { renderCacheKey, renderScriptArgs } from '../web/lib/core/render-report';

const fixture = path.join(__dirname, 'fixtures/report-fixture/audit.json');

function render(printReport?: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-platform-'));
  try {
    generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'), undefined, { printReport });
    return fs.readFileSync(path.join(dir, 'report.html'), 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

void describe('print report on the platform', () => {
  void it('the platform report opens no print report it has not stored', () => {
    assert.ok(!render(false).includes('window.PRINT_REPORT ='));
  });

  void it('sets the print report when the audit stores one', () => {
    for (const html of [render(true), render()]) {
      assert.ok(html.includes(`window.PRINT_REPORT = "${PRINT_REPORT_FILE}"`));
    }
  });

  void it('keeps the local print report', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-local-'));
    try {
      generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'));
      assert.ok(
        fs.readFileSync(path.join(dir, 'report.html'), 'utf8').includes(`window.PRINT_REPORT = "${PRINT_REPORT_FILE}"`),
      );
      assert.ok(fs.existsSync(path.join(dir, PRINT_REPORT_FILE)));

      const compareDir = path.join(dir, 'compare');
      fs.mkdirSync(compareDir);
      generateHTML(fixture, 'fixture.example', path.join(compareDir, 'compare.html'), {
        compareFile: fixture,
        compareDomainName: 'other.example',
      });
      assert.ok(!fs.readFileSync(path.join(compareDir, 'compare.html'), 'utf8').includes('window.PRINT_REPORT ='));
      assert.ok(!fs.existsSync(path.join(compareDir, PRINT_REPORT_FILE)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('writes no print report when the print report is off', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-off-'));
    try {
      generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'), undefined, { printReport: false });
      assert.ok(!fs.existsSync(path.join(dir, PRINT_REPORT_FILE)));
      generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'));
      assert.ok(fs.existsSync(path.join(dir, PRINT_REPORT_FILE)));
      generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'), undefined, { printReport: false });
      assert.ok(fs.existsSync(path.join(dir, PRINT_REPORT_FILE)), 'a re-render with the print report off keeps the stored one');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('passes the print flag from the artifact row', () => {
    const files = { runDir: '/run', out: '/out.html', historyFile: '/h.json' };
    assert.ok(renderScriptArgs('/root', files, {}, false).includes('--no-print-report'));
    assert.ok(!renderScriptArgs('/root', files, {}, true).includes('--no-print-report'));
    assert.ok(renderCacheKey('a', 'v', 2, 0, false).endsWith('-p0.html'));
    assert.ok(renderCacheKey('a', 'v', 2, 0, true).endsWith('-p1.html'));
  });
});
