/** A role preset leaves History out of the report, except on an internal view. */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolvePreset } from '../../lib/presets';
import { withHistory } from '../../scripts/render-report';
import { renderScriptArgs } from '../../web/lib/core/render-report';
import { injectHistoryPanel } from '../../web/lib/core/report-history';
import { STORED_REPORT } from './history-fixture';
import { writeFixtureRun } from './helpers';

let ran = false;
let rendered = false;
after(() => assert.ok(ran, 'internal sales preset keeps History did not run'));
after(() => assert.ok(rendered, 'the render script with a preset did not run'));

const files = { runDir: '/run', out: '/out.html', historyFile: '/h.json' };
const entry = {
  date: '2026-01-01T00:00:00.000Z',
  overallScore: 40,
  categoryScores: {},
  totalIssues: 3,
  critical: 0,
  high: 1,
  scoredWithCurrentRules: false,
  scoringVersion: 'v1',
};

void test('internal sales preset keeps History', () => {
  ran = true;
  assert.ok(renderScriptArgs('/root', files, { preset: 'sales' }, true, true).includes('--with-history'));
  assert.ok(!renderScriptArgs('/root', files, { preset: 'sales' }, true, false).includes('--with-history'));
  for (const preset of ['sales', 'marketing']) {
    const sections = resolvePreset(preset).htmlSections;
    assert.ok(sections && !sections.includes('history'), `${preset} leaves History out`);
    assert.deepEqual(withHistory([...sections, 'pages-table']), [...sections, 'history', 'pages-table']);
  }
  assert.deepEqual(withHistory(['executive-summary', 'pages-table']), ['executive-summary', 'history', 'pages-table']);
  assert.deepEqual(withHistory(['executive-summary']), ['executive-summary', 'history']);
  assert.equal(withHistory(undefined), undefined);
  assert.match(injectHistoryPanel(STORED_REPORT, [entry], 'v1'), /id="panel-history"/);
});

/** Runs scripts/render-report.ts on a run folder, as the platform's view does, and reads the HTML. */
function renderRun(extra: string[]): string {
  const { runDir, cleanup } = writeFixtureRun();
  try {
    const out = path.join(runDir, 'view.html');
    const historyFile = path.join(runDir, 'history.json');
    writeFileSync(historyFile, JSON.stringify([entry]));
    const script = path.join(__dirname, '../../scripts/render-report.ts');
    execFileSync(process.execPath, ['--import', 'tsx', script, `--run=${runDir}`, `--out=${out}`, '--preset=sales', `--history=${historyFile}`, ...extra], { stdio: 'pipe' });
    return readFileSync(out, 'utf8');
  } finally {
    cleanup();
  }
}

void test('the render script keeps History on an internal view of a sales preset', () => {
  rendered = true;
  assert.match(renderRun(['--with-history']), /id="panel-history"/);
  assert.doesNotMatch(renderRun([]), /id="panel-history"/);
});
