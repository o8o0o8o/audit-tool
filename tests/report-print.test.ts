import { describe, it, before } from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { renderNoPresetHtml } from './fixtures/report-fixture/make-golden';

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
    assert.match(rule, /\.report-panel\.pdf-skip/);
    const list = html.match(/const PDF_PANELS = \[([^\]]*)\]/);
    assert.ok(list, 'print script has no PDF_PANELS');
    assert.deepStrictEqual(list[1].split(',').map((s) => s.trim().replace(/'/g, '')), PDF_PANELS);
    assertPanelOrder(printCss(html));
  });

  void it('print CSS scopes nth-child and breaks per panel', () => {
    const css = printCss(html);
    for (const [sel] of rules(css)) {
      for (const part of sel.split(',').map((s) => s.trim())) {
        if (part.includes('nth-child')) assert.match(part, /^#panel-pages-table /, `unscoped nth-child: ${part}`);
      }
    }
    const breaks = rules(css)
      .filter(([, body]) => /page-break-before:\s*always/.test(body))
      .flatMap(([sel]) => sel.split(',').map((s) => s.trim()));
    assert.deepStrictEqual(breaks, PDF_PANELS.slice(1).map((id) => `.report-panel[data-panel="${id}"]`));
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
    assert.match(variant, /document\.querySelectorAll\('\.report-panel'\)\.forEach/);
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
});
