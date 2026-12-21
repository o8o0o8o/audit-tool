/**
 * The History panel of a stored report, for internal views where the report cannot be rendered
 * again (no audit tool next to the app). Same markup as the renderer's panels, a table in place of
 * the trend chart, built from the scores the database stores.
 */
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { audits } from '../../db/schema';
import type { FileStore } from '../platform/types';
import { auditHistory, hasPrintReport, renderReportHtml, type HistoryEntry, type ReportView } from './render-report';
import { findArtifactByKind, linkPrintReport, servedByReportLink } from './reports';

export const STORED_SCORES_NOTE = 'Scores as stored at the time of each audit; scoring rules may have changed since.';

const PANEL_OPEN = '<details class="report-panel"';
const PAGES_PANEL = '<details class="report-panel" id="panel-pages-table"';
const PAGES_TAB = /<a class="section-tab[^"]*" href="#pages-table"/;
const TABS_NAV = /<nav class="section-tabs" id="sectionTabs"[^>]*>/;
const TAB = '<a class="section-tab" href="#history" data-target="history">History</a>';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function historyRow(e: HistoryEntry, currentVersion: string | null): string {
  const olderRules = !e.scoringVersion || e.scoringVersion !== currentVersion ? ' (older rules)' : '';
  const score = e.overallScore === null ? '–' : `${e.overallScore}${olderRules}`;
  return `<tr><td>${escapeHtml(e.date.slice(0, 10))}</td><td>${escapeHtml(score)}</td><td>${e.totalIssues}</td><td>${e.critical}</td><td>${e.high}</td></tr>`;
}

function historyPanel(entries: HistoryEntry[], currentVersion: string | null): string {
  const rows = entries.map((e) => historyRow(e, currentVersion)).join('');
  return `<details class="report-panel" id="panel-history" data-panel="history">
        <summary class="report-panel__header">
          <span class="report-panel__heading">
            <span class="report-panel__title">History</span>
            <span class="report-panel__meta">${entries.length} earlier ${entries.length === 1 ? 'audit' : 'audits'}</span>
          </span>
          <span class="report-panel__chevron" aria-hidden="true"></span>
        </summary>
        <div class="report-panel__body"><div id="history"><div class="report-subpanel__body"><table>
          <thead><tr><th>Date</th><th>Overall score</th><th>Issues</th><th>Critical</th><th>High</th></tr></thead>
          <tbody>${rows}</tbody>
        </table><p class="subpanel-note">${STORED_SCORES_NOTE}</p></div></div></div>
      </details>`;
}

/** Index just past the `<details>` element that opens at `start`, counting nested `<details>`. */
function detailsEnd(html: string, start: number): number {
  const tag = /<details\b|<\/details>/g;
  tag.lastIndex = start;
  let depth = 0;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    depth += m[0] === '</details>' ? -1 : 1;
    if (depth === 0) return tag.lastIndex;
  }
  return -1;
}

function panelAt(html: string): number {
  const pages = html.indexOf(PAGES_PANEL);
  if (pages !== -1) return pages;
  const last = html.lastIndexOf(PANEL_OPEN);
  if (last !== -1) return detailsEnd(html, last);
  return html.search(/<\/main>|<\/body>/);
}

function tabAt(html: string): number {
  const nav = TABS_NAV.exec(html);
  if (!nav) return -1;
  const pages = PAGES_TAB.exec(html);
  if (pages && pages.index > nav.index) return pages.index;
  // The Expand all toggle is the nav's last control; tabs go before it.
  const toggle = html.indexOf('<button', nav.index);
  const end = html.indexOf('</nav>', nav.index);
  return toggle !== -1 && toggle < end ? toggle : end;
}

const insertAt = (html: string, at: number, part: string) => `${html.slice(0, at)}${part}\n${html.slice(at)}`;

/**
 * The stored report with a History tab and a folded History panel listing `entries` (oldest first),
 * placed before Pages as the renderer places it. Unchanged when there is no earlier audit, when the
 * report already has a History, or when it has no place to put the panel.
 */
export function injectHistoryPanel(html: string, entries: HistoryEntry[], currentVersion: string | null): string {
  if (!entries.length || html.includes('id="history"')) return html;
  const panel = panelAt(html);
  if (panel === -1) return html;
  const tab = tabAt(html);
  const withPanel = insertAt(html, panel, historyPanel(entries, currentVersion));
  // The tab is inserted second, at an index the panel (always after the nav) did not move.
  return tab === -1 || tab > panel ? withPanel : insertAt(withPanel, tab, TAB);
}

/**
 * The report HTML the run stored, for where nothing is rendered on view, or null when there is
 * none to serve. An internal view gets the History panel added.
 */
export async function storedReportHtml(
  db: Db,
  files: FileStore,
  auditId: string,
  { internal }: { internal: boolean },
): Promise<string | null> {
  const art = await findArtifactByKind(db, auditId, 'report_html');
  if (!art || !servedByReportLink(art)) return null;
  const file = await files.get(art.blobKey);
  if (!file) return null;
  let html = await new Response(file.body).text();
  if (internal) {
    const [audit] = await db.select().from(audits).where(eq(audits.id, auditId));
    if (audit)
      html = injectHistoryPanel(html, await auditHistory(db, audit, { storedScores: true }), audit.scoringVersion);
  }
  return linkPrintReport(html, await hasPrintReport(db, auditId));
}

/** The report.html a report link serves: rendered with the current report code, else the stored one. */
export async function reportLinkHtml(
  db: Db,
  files: FileStore,
  auditId: string,
  view: ReportView,
): Promise<string | null> {
  return (await renderReportHtml(db, files, auditId, view)) ?? (await storedReportHtml(db, files, auditId, view));
}
