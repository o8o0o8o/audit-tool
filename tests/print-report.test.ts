/**
 * The print report (lib/reports/print/): the client PDF's source, `audit-report.print.html`.
 * Model rules as unit tests; then the report fixture printed to a real PDF, page by page.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPrintModel, type PrintInput } from '../lib/reports/print/print-model';
import { renderPrintHtml } from '../lib/reports/print/print-html';
import { renderHtmlFileToPdf } from '../lib/reports/pdf-renderer';
import { generateHTML, PRINT_REPORT_FILE } from '../generateHTML';
import { pdfPageTexts } from './helpers/pdf-text';
import type { PageInfo } from '../lib/types';
import { useSuppliedBrowser } from './helpers/browser';

useSuppliedBrowser();

const page = (n: number, extra: Partial<PageInfo> = {}): PageInfo =>
  ({ url: `https://example.com/p${n}/`, status: 200, ...extra }) as PageInfo;

function input(over: Partial<PrintInput> = {}): PrintInput {
  return {
    domain: 'example.com',
    auditType: 'Full audit',
    dateLabel: '8 Dec 2026',
    noScore: false,
    sections: ['summary', 'performance', 'charts', 'insights'],
    summary: { overallScore: 64, categoryScores: { seo: 54, performance: 78 }, quickWins: [{ issue: 'B high', effort: '30 minutes' }] },
    details: {
      'A medium': { severity: 'medium', count: 50 },
      'B high': { severity: 'high', count: 10 },
      'C critical': { severity: 'critical', count: 1 },
      'D high': { severity: 'high', count: 40 },
    } as unknown as PrintInput['details'],
    counts: { critical: 1, high: 2, medium: 1, low: 0 },
    pages: [1, 2, 3].map((n) => page(n, { LCP: 1000 * n * 1.5, TTFB: 200, CLS: 0, FCP: 900 })),
    cruxData: null,
    ...over,
  };
}

void describe('print report model', () => {
  void it('lists critical then high issues by pages affected, with the quick-win effort', () => {
    const m = buildPrintModel(input());
    assert.deepStrictEqual(
      m.summary.priorities.map((p) => [p.issue, p.effort ?? null]),
      [['C critical', null], ['D high', null], ['B high', '30 min']],
    );
  });

  void it('leaves Performance out when the run measured nothing', () => {
    const m = buildPrintModel(input({ pages: [page(1), page(2), page(3)] }));
    assert.deepStrictEqual(m.sections, ['summary', 'charts']);
  });

  void it('uses real-user data alone when there is no lab run (a quick scan)', () => {
    const crux = { metrics: { LCP: { percentiles: { p75: 3000 }, distribution: { good: 70, needsImprovement: 20, poor: 10 } } } };
    const m = buildPrintModel(input({ pages: [page(1)], cruxData: crux }));
    assert.ok(m.sections.includes('performance'));
    assert.strictEqual(m.performance?.lab, null);
    assert.strictEqual(m.performance?.field?.metrics[0]?.rating, 'ni');
  });

  void it('prints no score with --no-score', () => {
    const m = buildPrintModel(input({ noScore: true }));
    assert.strictEqual(m.summary.score, null);
    assert.deepStrictEqual(m.summary.categories, []);
    assert.strictEqual(m.summary.projected, null);
    const html = renderPrintHtml(m);
    assert.ok(!html.includes('of 100'), 'score ring printed');
    assert.ok(!html.includes('Category scores'), 'category chart printed');
  });

  void it('keeps only the sections the preset chose, in print order', () => {
    const m = buildPrintModel(input({ sections: ['charts', 'summary'] }));
    assert.deepStrictEqual(m.sections, ['summary', 'charts']);
  });

  void it('escapes text from the audited site', () => {
    const html = renderPrintHtml(
      buildPrintModel(input({ details: { '<img src=x onerror=alert(1)>': { severity: 'high', count: 3 } } as unknown as PrintInput['details'] })),
    );
    assert.ok(!html.includes('<img src=x'));
  });
});

void describe('print report PDF', () => {
  const fixture = path.join(__dirname, 'fixtures/report-fixture/audit.json');

  void it('is written next to the HTML report and prints its sections, none near-empty', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-'));
    generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'));
    const report = fs.readFileSync(path.join(dir, 'report.html'), 'utf8');
    assert.ok(report.includes(`window.PRINT_REPORT = "${PRINT_REPORT_FILE}"`), 'Report PDF does not open the print report');
    const htmlPath = path.join(dir, PRINT_REPORT_FILE);
    assert.ok(fs.existsSync(htmlPath));
    const pdf = await renderHtmlFileToPdf(htmlPath, path.join(dir, 'report.pdf'));
    const pages = await pdfPageTexts(fs.readFileSync(pdf));
    const headings = ['Executive summary', 'The audit in charts', 'Content & technical insights'].filter((h) =>
      fs.readFileSync(htmlPath, 'utf8').includes(h.replace('&', '&amp;')),
    );
    assert.ok(headings.length >= 2, 'fixture prints at least summary and charts');
    // Each section starts a page, in order; a section may run over, but no page is near-empty.
    const firstPageOf = headings.map((h) => pages.findIndex((p) => p.text.includes(h)));
    assert.deepStrictEqual([...firstPageOf].sort((a, b) => a - b), firstPageOf, `sections out of order: ${firstPageOf}`);
    assert.ok(firstPageOf.every((i) => i >= 0), 'a section is missing from the PDF');
    for (const [i, p] of pages.entries()) {
      assert.ok(p.text.split(' ').length >= 25, `page ${i + 1} is near-empty: "${p.text.slice(0, 80)}"`);
    }
    assert.ok(pages.length <= headings.length + 2, `${pages.length} pages for ${headings.length} sections`);
  });

  void it('is not written for a report without any of its sections', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-'));
    generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'), undefined, { sections: ['pages-table'] });
    assert.ok(!fs.existsSync(path.join(dir, PRINT_REPORT_FILE)));
    assert.ok(!fs.readFileSync(path.join(dir, 'report.html'), 'utf8').includes('window.PRINT_REPORT = '));
  });

  void it('is not written when its sections hold no data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-'));
    const audit = JSON.parse(fs.readFileSync(fixture, 'utf8')) as { pageData: { pages: Record<string, Record<string, unknown>> }; cruxData?: unknown };
    for (const p of Object.values(audit.pageData.pages)) for (const k of ['TTFB', 'LCP', 'CLS', 'FCP', 'INP']) delete p[k];
    delete audit.cruxData;
    const file = path.join(dir, 'audit.json');
    fs.writeFileSync(file, JSON.stringify(audit));
    fs.writeFileSync(path.join(dir, PRINT_REPORT_FILE), 'stale');
    generateHTML(file, 'fixture.example', path.join(dir, 'report.html'), undefined, { sections: ['performance'] });
    assert.ok(!fs.existsSync(path.join(dir, PRINT_REPORT_FILE)), 'stale print report left in place');
    assert.ok(!fs.readFileSync(path.join(dir, 'report.html'), 'utf8').includes('window.PRINT_REPORT = '));
  });

  void it('is written when a section has data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'print-report-'));
    generateHTML(fixture, 'fixture.example', path.join(dir, 'report.html'), undefined, { sections: ['executive-summary'] });
    assert.ok(fs.existsSync(path.join(dir, PRINT_REPORT_FILE)));
    assert.ok(fs.readFileSync(path.join(dir, 'report.html'), 'utf8').includes(`window.PRINT_REPORT = "${PRINT_REPORT_FILE}"`));
  });
});

void describe('print report on the platform', () => {
  void it('is stored as its own kinds, never as the main HTML report', async () => {
    const { classify, isMainReport } = await import('../lib/platform-worker/files');
    assert.strictEqual(isMainReport('audit-report.print.html'), false);
    assert.strictEqual(classify('audit-report.print.html', {})?.kind, 'report_print_html');
    assert.strictEqual(classify('audit-report.print.pdf', {})?.kind, 'report_print_pdf');
    assert.strictEqual(classify('example.com.html', {})?.kind, 'report_html');
  });
});
