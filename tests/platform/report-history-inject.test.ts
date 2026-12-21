/** Where the History panel goes in a stored report, and when it is left out. */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { injectHistoryPanel, STORED_SCORES_NOTE } from '../../web/lib/core/report-history';
import type { HistoryEntry } from '../../web/lib/core/render-report';
import { STORED_REPORT } from './history-fixture';

let ran = false;
after(() => assert.ok(ran, 'inject anchors did not run'));

const entry = (date: string, scoringVersion: string | null): HistoryEntry => ({
  date,
  overallScore: 40,
  categoryScores: {},
  totalIssues: 3,
  critical: 0,
  high: 1,
  scoredWithCurrentRules: false,
  scoringVersion,
});
const one = [entry('2026-01-01T00:00:00.000Z', 'v1')];
const panel = (s: string) => s.indexOf('id="panel-history"');

void test('inject anchors', () => {
  ran = true;
  assert.equal(injectHistoryPanel(STORED_REPORT, [], 'v1'), STORED_REPORT, 'no earlier audit');

  const both = injectHistoryPanel(STORED_REPORT, one, 'v1');
  assert.ok(both.indexOf('href="#history"') < both.indexOf('href="#pages-table"'), 'tab before Pages');
  assert.ok(panel(both) < both.indexOf('id="panel-pages-table"'), 'panel before Pages');
  assert.ok(both.includes(STORED_SCORES_NOTE));
  assert.equal(injectHistoryPanel(both, one, 'v1'), both, 'already has History');

  const noTabs = STORED_REPORT.replace(/<nav[\s\S]*<\/nav>/, '');
  const panelOnly = injectHistoryPanel(noTabs, one, 'v1');
  assert.ok(panel(panelOnly) !== -1 && !panelOnly.includes('href="#history"'), 'panel without tab');

  const noPages = STORED_REPORT.replace(
    /<details class="report-panel" id="panel-pages-table"[\s\S]*?<\/details>\n/,
    '',
  ).replace(/<a class="section-tab" href="#pages-table"[^\n]*\n/, '');
  const appended = injectHistoryPanel(noPages, one, 'v1');
  assert.ok(panel(appended) > appended.indexOf('id="panel-executive-summary"'), 'after the last panel');
  assert.ok(appended.indexOf('href="#history"') < appended.indexOf('id="togglePanels"'), 'tab before the toggle');
  assert.ok(appended.indexOf('href="#history"') > appended.indexOf('href="#executive-summary"'), 'tab at the end');

  assert.equal(injectHistoryPanel('<p>no anchor</p>', one, 'v1'), '<p>no anchor</p>', 'no anchor');

  const marked = injectHistoryPanel(
    STORED_REPORT,
    [
      entry('2026-01-01T00:00:00.000Z', 'v0'),
      entry('2026-01-02T00:00:00.000Z', null),
      entry('2026-01-03T00:00:00.000Z', 'v1'),
    ],
    'v1',
  );
  assert.equal(marked.match(/40 \(older rules\)/g)?.length, 2, 'differing and unknown versions marked');
  assert.ok(marked.includes('<td>40</td>'), 'same version unmarked');

  const escaped = injectHistoryPanel(STORED_REPORT, [entry('<b>2026', 'v1')], 'v1');
  assert.ok(escaped.includes('&lt;b&gt;2026') && !escaped.includes('<b>2026'));
});
