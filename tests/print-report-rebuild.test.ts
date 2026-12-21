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
import type { Page } from 'playwright';
import { linkPrintReport } from '../web/lib/core/reports';
import { wrapReport } from '../web/lib/report-shell';
import { writeFixtureRun } from './platform/helpers';
import { startTestBrowser } from './helpers/browser';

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

/** The print handlers of a report stored before the print report shipped (lib/reports/sections, ad5ffd6). */
const OLD_REPORT = `<!DOCTYPE html><html><head><title>r</title></head><body>
<button id="pdf" onclick="saveToPDF()">Report PDF</button>
<script>
  function saveToPDF() { setTimeout(function () { window.print(); }, 0); }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'p' && !e.ctrlKey && !e.metaKey) window.print();
  });
</script></body></html>`;

const SHELL = { header: '<header>h</header>', footer: '<footer>f</footer>', css: '', fontFaces: '' };

/** Serves `html` as the view page and returns the addresses of the tabs `act` opens. */
async function opened(html: string, act: (page: Page) => Promise<void>): Promise<string[]> {
  const browser = await startTestBrowser();
  try {
    const context = await browser.newContext();
    await context.route('https://app.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: route.request().url().endsWith('/view') ? html : 'print report',
      }),
    );
    const page = await context.newPage();
    await page.goto('https://app.test/internal/audits/a/view');
    await act(page);
    await page.waitForTimeout(300);
    return context
      .pages()
      .filter((p) => p !== page)
      .map((p) => p.url());
  } finally {
    await browser.close();
  }
}

const PRINT_URL = 'https://app.test/r/tok/audit-report.print.html#print';

void test('Report PDF and p on an old stored report open the rebuilt print report, in the view shell', async () => {
  const html = wrapReport(linkPrintReport(OLD_REPORT, true), SHELL, '/r/tok/');
  assert.deepEqual(await opened(html, (p) => p.click('#pdf')), [PRINT_URL]);
  assert.deepEqual(await opened(html, (p) => p.keyboard.press('p')), [PRINT_URL]);
});

void test('without a print report the old stored report still prints itself', async () => {
  const html = wrapReport(linkPrintReport(OLD_REPORT, false), SHELL, '/r/tok/');
  assert.deepEqual(await opened(html, (p) => p.click('#pdf')), []);
});

void test('the stored dashboard links the print report only when one exists', () => {
  const html = '<!DOCTYPE html><html><body>report</body></html>';
  assert.equal(linkPrintReport(html, false), html);
  const linked = linkPrintReport(html, true);
  assert.ok(linked.startsWith('<!DOCTYPE html>'), 'nothing before the doctype');
  assert.match(linked, /window\.PRINT_REPORT=f/);
  const already = '<html><script>window.PRINT_REPORT = "x";</script></html>';
  assert.equal(linkPrintReport(already, true), already);
});
