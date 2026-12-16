import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { printReportPdfIfPresent } from '../lib/reports/print/print-pdf-step';
import { PRINT_REPORT_FILE } from '../generateHTML';
import type { PdfKind } from '../scripts/render-pdf';

function spies() {
  const rendered: Array<[string, PdfKind]> = [];
  const lines: string[] = [];
  const render = (dir: string, kind: PdfKind) => {
    rendered.push([dir, kind]);
    return Promise.resolve(path.join(dir, 'audit-report.print.pdf'));
  };
  return { rendered, lines, render, log: { log: (...a: unknown[]) => void lines.push(a.join(' ')) } };
}

void describe('--pdf report PDF step', () => {
  void it('skips quietly when there is no print file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-pdf-step-'));
    const s = spies();
    assert.strictEqual(await printReportPdfIfPresent(dir, s.render, s.log), 'skipped');
    assert.deepStrictEqual(s.rendered, []);
    assert.deepStrictEqual(s.lines, []);
  });

  void it('prints the report PDF when the print file exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-pdf-step-'));
    fs.writeFileSync(path.join(dir, PRINT_REPORT_FILE), '<html></html>');
    const s = spies();
    assert.strictEqual(await printReportPdfIfPresent(dir, s.render, s.log), 'printed');
    assert.deepStrictEqual(s.rendered, [[dir, 'report_print_pdf']]);
    assert.ok(!s.lines.some((l) => l.includes('failed')));
  });
});
