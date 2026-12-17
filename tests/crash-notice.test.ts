/** A run that stopped with an error says so in the HTML report and in every Phase 2 report. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateHTML } from '../generateHTML';
import { runPhase2 } from '../lib/phase2/phase2-runner';
import { runVerifyPhase } from '../lib/phase3/verify-runner';
import { buildHtml } from '../lib/reports/pdf-renderer';
import { ProgressManager, type ProgressResults } from '../lib/orchestrators/progress-manager';
import { crashRecord, SEOData } from '../lib/seo-data';

const ORIGIN = 'https://crash.example';
const STACK_LINE = '    at Browser.close (browser.js:12:3)';

async function runFolder(crashed: boolean): Promise<string> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-notice-'));
  const seo = new SEOData(ORIGIN, false, false, false, 1, null, { resultsBase: base });
  if (crashed) {
    const err = Object.assign(new Error('Browser crashed <b>x</b>'), { stack: `Error: boom\n${STACK_LINE}` });
    (seo.data as { crash?: unknown }).crash = crashRecord(err, `Browser crashed <b>x</b>\n${STACK_LINE}`);
  }
  const pm = new ProgressManager(seo.fileManager);
  pm.saveProgress(seo.data as unknown as ProgressResults);
  await pm.waitForPendingFlush();
  return seo.fileManager.resultsDir;
}

/** The HTML report, `audit-report.md`, its HTML rendering and the Phase 3 `audit-report.verified.md` of one run folder. */
async function reports(runDir: string): Promise<{ html: string[]; markdown: string[] }> {
  const htmlReport = path.join(runDir, 'crash.example.html');
  generateHTML(path.join(runDir, 'manifest.json.gz'), 'crash.example', htmlReport);
  const md = fs.readFileSync(await runPhase2(runDir), 'utf8');
  await runVerifyPhase(runDir);
  const verified = fs.readFileSync(path.join(runDir, 'audit-report.verified.md'), 'utf8');
  return {
    // `audit-report.html` is the page renderMarkdownToPdf builds and writes before printing it.
    html: [fs.readFileSync(htmlReport, 'utf8'), buildHtml(md, { imageBaseDir: runDir })],
    markdown: [md, verified],
  };
}

void describe('crash notice', () => {
  void it('a crashed run shows its message, escaped and without the stack', async () => {
    const { html, markdown } = await reports(await runFolder(true));
    for (const out of html) {
      assert.ok(out.includes('Audit stopped early: Browser crashed &lt;b&gt;x&lt;/b&gt;'), 'escaped in HTML');
      assert.ok(!out.includes('<b>x</b>'), 'no raw markup');
      assert.ok(!out.includes(STACK_LINE.trim()), 'no stack');
    }
    for (const out of markdown) {
      const line = out.split('\n').find((l) => l.includes('Audit stopped early: '));
      assert.ok(line?.includes('Browser crashed &lt;b&gt;x&lt;/b&gt;'), line);
      assert.ok(!out.includes('<b>'), 'no raw markup');
      assert.ok(!out.includes(STACK_LINE.trim()), 'no stack');
    }
  });

  void it('a run with no crash has no notice', async () => {
    const { html, markdown } = await reports(await runFolder(false));
    for (const out of [...html, ...markdown]) assert.ok(!out.includes('Audit stopped early'));
  });
});
