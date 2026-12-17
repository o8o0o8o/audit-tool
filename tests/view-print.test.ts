import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { renderNoPresetHtml } from './fixtures/report-fixture/make-golden';
import { wrapReport } from '../web/lib/report-shell';
import { pdfPageTexts } from './helpers/pdf-text';

const PDF_PANELS = ['executive-summary', 'performance', 'charts', 'content-insights'];

const shell = {
  header:
    '<header class="header"><img src="/logo.svg" alt="" width="40" height="40">SHELLHEADERMARKER<nav class="header__nav"></nav></header>',
  footer: '<footer><img src="/logo.svg" alt="" width="40" height="40">SHELLFOOTERMARKER</footer>',
  css: '.header{position:fixed;top:0;left:0;right:0;height:96px}',
  fontFaces: '',
};

/**
 * A given CHROME_PATH may be a wrapper that does not pass Playwright's debugging pipe through,
 * so it is started on a debugging port and joined over CDP.
 */
async function startBrowser(): Promise<{ browser: Browser; proc?: ChildProcess }> {
  const bin = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (!bin) return { browser: await chromium.launch() };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'view-print-'));
  const proc = spawn(bin, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank']);
  const endpoint = await new Promise<string>((resolve, reject) => {
    let err = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
      const m = err.match(/DevTools listening on (ws:\S+)/);
      if (m) resolve(m[1]);
    });
    proc.on('exit', (code) => reject(new Error(`browser exited (${code}): ${err}`)));
  });
  return { browser: await chromium.connectOverCDP(endpoint), proc };
}

/** The fixture has no lab data, so its Performance panel is added last; print must still put it second. */
function withPerformancePanel(report: string): string {
  const panel =
    '<details class="report-panel" id="panel-performance" data-panel="performance">' +
    '<summary class="report-panel__header">Performance</summary><div class="report-panel__body"></div></details>';
  const at = report.indexOf('<details class="report-panel" id="panel-pages-table"');
  return report.slice(0, at) + panel + report.slice(at);
}

/** The report as /view serves it, under print media, after the browser's `beforeprint`. */
async function printView(browser: Browser, report: string): Promise<Page> {
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.abort());
  await page.setContent(wrapReport(report, shell, '/r/x/'), { waitUntil: 'domcontentloaded' });
  await page.emulateMedia({ media: 'print' });
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  return page;
}

function printedPanels(page: Page): Promise<Array<{ id: string; pageBreak: boolean }>> {
  return page.$$eval('.report-panel', (panels) =>
    panels
      .filter((p) => getComputedStyle(p).display !== 'none')
      .map((p) => ({ el: p as HTMLElement, order: Number(getComputedStyle(p).order) }))
      .sort((a, b) => a.order - b.order)
      .map(({ el }) => ({ id: el.dataset.panel ?? '', pageBreak: el.classList.contains('pdf-page-break') })),
  );
}

void describe('printing the /view page', () => {
  let browser: Browser;
  let proc: ChildProcess | undefined;
  let full: string;
  let withoutPerformance: string;

  before(async () => {
    ({ browser, proc } = await startBrowser());
    withoutPerformance = renderNoPresetHtml();
    full = withPerformancePanel(withoutPerformance);
  });

  after(async () => {
    await browser?.close();
    proc?.kill();
  });

  void it('print panels: summary, performance, charts and insights, in that order', async () => {
    const page = await printView(browser, full);
    const panels = await printedPanels(page);
    assert.deepStrictEqual(panels.map((p) => p.id), PDF_PANELS);
    assert.strictEqual(panels[0].pageBreak, false);
  });

  void it('print panels: a report without Performance prints the others in order', async () => {
    const page = await printView(browser, withoutPerformance);
    const panels = await printedPanels(page);
    assert.deepStrictEqual(panels.map((p) => p.id), ['executive-summary', 'charts', 'content-insights']);
    assert.strictEqual(panels[0].pageBreak, false);
  });

  void it('after printing, the page is padded below the site header again', async () => {
    const page = await printView(browser, full);
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.emulateMedia({ media: 'screen' });
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    const state = await page.evaluate(() => ({
      paddingTop: getComputedStyle(document.body).paddingTop,
      headerH: getComputedStyle(document.documentElement).getPropertyValue('--fr-site-header-h').trim(),
    }));
    assert.deepStrictEqual(state, { paddingTop: '96px', headerH: '96px' });
  });

  void it('print chrome: no site header, footer or age badge, and the summary starts on page 1', async () => {
    // The fixture's timestamp is normalised to "<ISO>", so the report script never adds its age badge;
    // it is placed where that script appends it, with the inline display the script gives it.
    const withBadge = full.replace(
      /(id="reportTimestamp">.*?<\/time>)/,
      '$1<span id="ageBadge" style="display:inline-block">just now</span>',
    );
    const page = await printView(browser, withBadge);
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    const state = await page.evaluate(() => {
      const shown = ['fr-site-header', 'fr-site-footer', 'ageBadge'].map((id) => {
        const el = document.getElementById(id);
        return el ? getComputedStyle(el).display !== 'none' : 'missing';
      });
      const summary = document.querySelector('.report-panel[data-panel="executive-summary"]');
      return {
        header: shown[0],
        footer: shown[1],
        badge: shown[2],
        paddingTop: getComputedStyle(document.body).paddingTop,
        summaryText: summary?.textContent ?? '',
        summaryTitle: summary?.querySelector('.report-panel__title')?.textContent?.trim() ?? '',
      };
    });
    assert.deepStrictEqual(
      { header: state.header, footer: state.footer, badge: state.badge, paddingTop: state.paddingTop },
      { header: false, footer: false, badge: false, paddingTop: '0px' },
    );
    assert.match(state.summaryText, /Executive Summary/);

    // pdfjs-dist reads the text as printed, so chrome that prints anywhere is caught, not only one that adds a page.
    const pages = await pdfPageTexts(await page.pdf({ format: 'A4', printBackground: true }));
    // Inside a panel the section's own "Executive Summary" heading is hidden; the panel title prints.
    assert.notStrictEqual(state.summaryTitle, '', 'the summary panel has no title');
    assert.ok(
      (pages[0]?.compact ?? '').toLowerCase().includes(state.summaryTitle.replace(/\s+/g, '').toLowerCase()),
      `page 1 of ${pages.length} does not print the summary panel title "${state.summaryTitle}"`,
    );
    pages.forEach(({ compact }, i) => {
      for (const marker of ['SHELLHEADERMARKER', 'SHELLFOOTERMARKER']) {
        assert.ok(!compact.includes(marker), `${marker} prints on page ${i + 1} of ${pages.length}`);
      }
    });
  });
});
