import { describe, it, before } from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'node-html-parser';
import { renderNoPresetHtml } from './fixtures/report-fixture/make-golden';
import { getIssuesDetail } from '../lib/reports/sections/issues-detail';
import type { ReportSectionData } from '../lib/types';

const PDF_PANELS = ['executive-summary', 'performance', 'charts', 'content-insights'];

/** Every `@media print { … }` block of the page, joined; braces are matched so nested rules stay inside. */
function printCss(html: string): string {
  const blocks: string[] = [];
  let from = html.indexOf('@media print');
  while (from !== -1) {
    const open = html.indexOf('{', from);
    let depth = 0;
    let end = open;
    for (; end < html.length; end++) {
      if (html[end] === '{') depth++;
      else if (html[end] === '}' && --depth === 0) break;
    }
    blocks.push(html.slice(open + 1, end));
    from = html.indexOf('@media print', end);
  }
  return blocks.join('\n');
}

/** The page's `<style>` text with every `@media print` block cut out. */
function screenCss(html: string): string {
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  return printCss(css).split('\n').reduce((rest, block) => rest.replace(block, ''), css);
}

const DARK_BOX_SELECTORS = [
  '.sev-pill.active', '.fix-example', '.report-nav a .nav-label', '.selection-bar',
  '.copy-toast', '.category-tooltip', '.notification-toast',
];

/** CSS rules as [selector, body] pairs; nested at-rules are not expected inside print blocks. */
function rules(css: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push([m[1].trim(), m[2]]);
  }
  return out;
}

function hideRule(css: string): string | undefined {
  return rules(css).find(([sel, body]) => sel.startsWith('.report-panel:not(') && /display:\s*none/.test(body))?.[0];
}

function assertPanelOrder(css: string): void {
  const orders = PDF_PANELS.map((id) => {
    const rule = rules(css).find(([sel]) => sel === `.report-panel[data-panel="${id}"]`);
    const m = rule?.[1].match(/order:\s*(\d+)/);
    assert.ok(m, `no print order for ${id}`);
    return Number(m[1]);
  });
  assert.deepStrictEqual(orders, [1, 2, 3, 4]);
  assert.ok(
    rules(css).some(([sel, body]) => sel === '.container' && /display:\s*flex/.test(body) && /flex-direction:\s*column/.test(body)),
    'panels container is not a flex column in print',
  );
}

type Calls = string[];

interface FakeCanvas {
  width: number;
  height: number;
  style: Record<string, string>;
  parentNode: { insertBefore: (img: { className: string }) => void };
}

/** A `<details>` stand-in that records when it is opened. */
function fakeDetails(calls: Calls, canvases: FakeCanvas[] = []) {
  return {
    tagName: 'DETAILS',
    open: false,
    setAttribute(name: string) { if (name === 'open') { this.open = true; calls.push('open'); } },
    removeAttribute(name: string) { if (name === 'open') this.open = false; },
    querySelectorAll: (sel: string) => (sel === 'canvas' ? canvases : []),
  };
}

function fakePanel(
  id: string,
  canvases: FakeCanvas[],
  inner: ReturnType<typeof fakeDetails>[] = [],
  text = '',
  found: Record<string, unknown[]> = {},
) {
  const classes = new Set<string>();
  return {
    tagName: 'DETAILS',
    open: true,
    text,
    dataset: { panel: id },
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c), contains: (c: string) => classes.has(c) },
    setAttribute() {},
    removeAttribute() {},
    querySelectorAll: (sel: string) =>
      sel === 'details' ? inner : sel === 'canvas' ? canvases.concat(inner.flatMap((d) => d.querySelectorAll('canvas'))) : (found[sel] ?? []),
  };
}

/** An element whose class list and inline display the print script toggles. */
function fakeEl(classes: string[], display = '') {
  const set = new Set(classes);
  return {
    style: { display, maxHeight: '' },
    classList: { add: (c: string) => set.add(c), remove: (c: string) => set.delete(c), contains: (c: string) => set.has(c) },
  };
}

function fakeCanvas(images: Array<{ className: string }>): FakeCanvas {
  return { width: 300, height: 150, style: {}, parentNode: { insertBefore: (img) => images.push(img) } };
}

/** The page's print script source, from `const PDF_PANELS` up to `saveToPDF`. */
function printScript(page: string): string {
  const start = page.indexOf('const PDF_PANELS = [');
  const end = page.indexOf('function saveToPDF()', start);
  assert.ok(start !== -1 && end !== -1, 'no print script');
  return page.slice(start, end);
}

/** The page's print script (`_prepareForPrint` / `_restoreAfterPrint`) run against fake panels. */
function runPrintScript(page: string, panels: ReturnType<typeof fakePanel>[], Chart?: unknown, documentQueries: string[] = []) {
  const listeners: Record<string, () => void> = {};
  const noop = { add() {}, remove() {} };
  const context: Record<string, unknown> = {
    window: { addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; } },
    document: {
      body: { classList: noop },
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        documentQueries.push(sel);
        return sel === '.report-panel' ? panels : [];
      },
      createElement: () => ({ style: {}, className: '' }),
    },
  };
  if (Chart !== undefined) context.Chart = Chart;
  vm.runInNewContext(printScript(page), context);
  return { print: () => listeners.beforeprint(), restore: () => listeners.afterprint() };
}

void describe('report print (Report PDF)', () => {
  let html: string;
  let variant: string;
  before(() => {
    html = renderNoPresetHtml();
    variant = renderNoPresetHtml({ sections: ['executive-summary', 'charts', 'pages-table'] });
  });

  void it('print keeps exactly the four panels', () => {
    const rule = hideRule(printCss(html));
    assert.ok(rule, 'no print rule hides the other panels');
    assert.deepStrictEqual([...rule.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]), PDF_PANELS);
    const list = html.match(/const PDF_PANELS = \[([^\]]*)\]/);
    assert.ok(list, 'print script has no PDF_PANELS');
    assert.deepStrictEqual(list[1].split(',').map((s) => s.trim().replace(/'/g, '')), PDF_PANELS);
    assertPanelOrder(printCss(html));
  });

  void it('print CSS has no pages-table rules and breaks per panel', () => {
    const css = printCss(html);
    for (const [sel] of rules(css)) {
      assert.doesNotMatch(sel, /#panel-pages-table|nth-child/, `print rule for a panel that never prints: ${sel}`);
    }
    const breaks = rules(css)
      .filter(([, body]) => /page-break-before:\s*always/.test(body))
      .flatMap(([sel]) => sel.split(',').map((s) => s.trim()));
    assert.deepStrictEqual(breaks, ['.report-panel.pdf-page-break']);
  });

  void it('golden has no pages-table print rules', () => {
    const golden = fs.readFileSync(path.join(__dirname, 'fixtures/report-fixture/golden/no-preset.html'), 'utf8');
    for (const [sel] of rules(printCss(golden))) {
      assert.doesNotMatch(sel, /#panel-pages-table/, `golden print rule: ${sel}`);
    }
  });

  void it('missing sections print without error', () => {
    assert.doesNotMatch(variant, /id="panel-content-insights"/);
    assert.doesNotMatch(variant, /<[a-z]+[^>]*data-panel="content-insights"/);
    assert.doesNotMatch(variant, /href="#(panel-)?content-insights"/);
    assert.match(variant, /id="panel-charts"/);
    const css = printCss(variant);
    assert.deepStrictEqual([...(hideRule(css) ?? '').matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]), PDF_PANELS);
    assertPanelOrder(css);
    assert.match(variant, /const PDF_PANELS = \[/);
    assert.match(variant, /Array\.from\(document\.querySelectorAll\('\.report-panel'\)\)/);
  });

  void it('charts are skipped when Chart.js did not load, so the print script still runs', () => {
    const start = html.indexOf('(function initCharts() {');
    const end = html.indexOf('\n      })();', start);
    assert.ok(start !== -1 && end !== -1, 'no initCharts block');
    const touched: string[] = [];
    const document = new Proxy({}, { get: (_t, key) => { touched.push(String(key)); throw new Error('document used'); } });
    assert.doesNotThrow(() => vm.runInNewContext(html.slice(start, end + '\n      })();'.length), { document }));
    assert.deepStrictEqual(touched, []);
  });

  void it('print converts only canvases with a chart', () => {
    const calls: Calls = [];
    const images: Array<{ className: string }> = [];
    const charted = fakeCanvas(images);
    const undrawn = fakeCanvas(images);
    const folded = fakeDetails(calls, [charted]);
    const panels = [fakePanel('charts', [undrawn], [folded])];
    const chart = {
      resize: () => calls.push('resize'),
      update: (mode: string) => calls.push(`update:${mode}`),
      toBase64Image: () => { calls.push('toBase64Image'); return 'data:image/png;base64,'; },
    };
    const run = runPrintScript(html, panels, { getChart: (c: FakeCanvas) => (c === charted ? chart : undefined) });
    run.print();
    assert.deepStrictEqual(images.map((i) => i.className), ['pdf-chart-img']);
    assert.deepStrictEqual(calls, ['open', 'resize', 'update:none', 'toBase64Image']);
    run.restore();
    assert.strictEqual(folded.open, false);

    const none: Array<{ className: string }> = [];
    const kept = [fakePanel('executive-summary', [fakeCanvas(none)]), fakePanel('charts', [fakeCanvas(none)])];
    assert.doesNotThrow(() => runPrintScript(html, kept).print());
    assert.strictEqual(none.length, 0);
    assert.ok(kept[1].classList.contains('pdf-page-break'), 'print preparation stopped before page breaks');
  });

  void it('print expands only kept panels', () => {
    const CONTENT = '.section-content.collapsed';
    const ROWS = 'tr[style*="display: none"], tr[style*="display:none"]';
    const PAGER = '.issue-toggle-btn, .pagination-controls, .table-pagination, .show-more-btn';
    const elements = () => ({ content: fakeEl(['section-content', 'collapsed']), row: fakeEl([], 'none'), pager: fakeEl(['pagination-controls']) });
    const kept = elements();
    const other = elements();
    const found = (els: ReturnType<typeof elements>) => ({
      [CONTENT]: [els.content],
      [ROWS]: [els.row],
      [PAGER]: [els.pager],
    });
    const panels = [
      fakePanel('performance', [], [], '', found(kept)),
      fakePanel('pages-table', [], [], '', found(other)),
    ];
    const documentQueries: string[] = [];
    const run = runPrintScript(html, panels, undefined, documentQueries);
    run.print();
    assert.deepStrictEqual(documentQueries, ['.report-panel']);
    assert.strictEqual(kept.content.classList.contains('collapsed'), false);
    assert.strictEqual(kept.row.style.display, '');
    assert.strictEqual(kept.pager.style.display, 'none');
    assert.strictEqual(other.content.classList.contains('collapsed'), true);
    assert.strictEqual(other.row.style.display, 'none');
    assert.strictEqual(other.pager.style.display, '');
    run.restore();
    assert.strictEqual(kept.content.classList.contains('collapsed'), true);
    assert.strictEqual(kept.content.style.maxHeight, '');
    assert.strictEqual(kept.row.style.display, 'none');
    assert.strictEqual(kept.pager.style.display, '');
  });

  void it('page break before every kept panel except the first, also without executive-summary', () => {
    const page = renderNoPresetHtml({ sections: ['content-insights', 'charts', 'pages-table'] });
    assert.doesNotMatch(page, /<details class="report-panel"[^>]*data-panel="executive-summary"/);
    assert.ok(
      rules(printCss(page)).every(([sel, body]) => !(/data-panel/.test(sel) && /page-break-before|break-before/.test(body))),
      'print CSS breaks on a fixed panel',
    );
    const panels = parse(page)
      .querySelectorAll('.report-panel')
      .map((el) => fakePanel(el.getAttribute('data-panel') ?? '', [], [], el.text.trim()));
    const byId = (id: string) => panels.find((p) => p.dataset.panel === id)!;
    const run = runPrintScript(page, panels);
    run.print();
    assert.strictEqual(byId('charts').classList.contains('pdf-page-break'), false);
    assert.ok(byId('charts').text.length > 0, 'first printed panel is empty');
    assert.strictEqual(byId('content-insights').classList.contains('pdf-page-break'), true);
    assert.strictEqual(byId('pages-table').classList.contains('pdf-page-break'), false);
    run.restore();
    assert.ok(panels.every((p) => !p.classList.contains('pdf-page-break')), 'page-break classes left after print');
  });

  void it('print has no pdf-skip duplicate', () => {
    assert.doesNotMatch(html, /pdf-skip/);
    assert.doesNotMatch(printScript(html), /skipped/);
  });

  void it('print gives dark-background rules a light background', () => {
    const print = printCss(html);
    const override = rules(print).find(([sel]) => {
      const list = sel.split(',').map((s) => s.trim());
      return DARK_BOX_SELECTORS.every((s) => list.includes(s));
    });
    assert.ok(override, 'no print rule covers every dark-background selector');
    assert.match(override[1], /background:\s*#f5f5f5/);
    assert.match(override[1], /color:\s*#000/);

    assert.match(print, /--gray-800: #262626/);
    assert.match(print, /--gray-900: #111/);
    const screen = rules(screenCss(html));
    assert.ok(screen.every(([sel]) => !sel.includes('.fix-example')), 'screen CSS styles .fix-example');
    for (const sel of ['.sev-pill.active', '.selection-bar', '.copy-toast', '.category-tooltip', '.notification-toast']) {
      const rule = screen.find(([s]) => s === sel);
      assert.ok(rule, `no screen rule for ${sel}`);
      assert.match(rule[1], /background:\s*var\(--gray-(800|900)\)/, `${sel} screen background changed`);
    }

    const section: ReportSectionData = {
      jsonData: { analysis: { details: { 'SSL certificate is invalid': { severity: 'critical', count: 1, examples: ['https://a.example/'] } } } },
      pages: [],
      pageData: {} as ReportSectionData['pageData'],
    };
    const example = parse(getIssuesDetail(section))
      .querySelectorAll('details')
      .find((d) => d.querySelector('summary')?.text === 'Code example');
    assert.ok(example, 'no code example rendered');
    assert.strictEqual(example.querySelector('pre')?.getAttribute('class'), 'fix-example');
  });

  void it('print prep has no score-rules special case', () => {
    const script = printScript(html);
    assert.ok(!script.includes("el.id === 'score-rules'"), 'print prep still skips score-rules');
    assert.ok(script.includes("if (el.tagName !== 'DETAILS' || el.open) return;"));
    assert.ok(
      rules(printCss(html)).some(([sel, body]) => sel.split(',').map((s) => s.trim()).includes('.score-rules') && /display:\s*none/.test(body)),
      'print CSS no longer hides .score-rules',
    );
  });
});
