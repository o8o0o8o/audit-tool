/**
 * Regression tests for false or overstated accessibility, agentic, performance and visual findings
 * (form labels, accessible names, render-blocking count, Shadow DOM share, LCP preload, unused code,
 * JS-rendered content, click errors, failed media, template tokens).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parse } from 'node-html-parser';
import { FormAccessibilityAnalyzer } from '../lib/analyzers/accessibility/form-accessibility-analyzer';
import {
  checkFormLabels,
  checkHoverOnly,
  checkInteractiveNames,
  runAgenticChecks,
} from '../lib/analyzers/agentic/agentic-checks';
import type { ChromePage, Issue, PageInfo } from '../lib/types';

const PAGE = 'https://site.test/contact';

const LABEL_FINDINGS = new Set(['Form inputs missing labels', 'Placeholder used instead of label']);

/** The form analyzer's label findings for one page (autocomplete and form-action findings left out). */
async function formFindings(html: string): Promise<Issue[]> {
  const parsed = parse(html) as unknown as Parameters<typeof FormAccessibilityAnalyzer.analyze>[1];
  const { issues, warnings } = await FormAccessibilityAnalyzer.analyze({} as ChromePage, parsed, PAGE);
  return [...issues, ...warnings].filter((f) => LABEL_FINDINGS.has(f.message ?? ''));
}

const titles = (fs: Issue[]) => fs.map((f) => f.message).sort();

void describe('form labels: a placeholder-only input is reported once', () => {
  const placeholderOnly = '<form><input type="email" name="email" placeholder="Your email"><button>Go</button></form>';

  void it('the form analyzer reports it only as "Placeholder used instead of label", at MEDIUM, not as a WCAG failure', async () => {
    const fs = await formFindings(placeholderOnly);
    assert.deepStrictEqual(titles(fs), ['Placeholder used instead of label']);
    assert.strictEqual(fs[0]!.severity, 'medium');
    assert.doesNotMatch(fs[0]!.detail ?? '', /WCAG/);
  });

  void it('the agentic form-label check accepts the placeholder as the name', () => {
    assert.strictEqual(checkFormLabels(parse(placeholderOnly)).passed, true);
    assert.deepStrictEqual(runAgenticChecks(placeholderOnly).issues, []);
  });

  void it('an input with no name at all is still "Form inputs missing labels" (HIGH)', async () => {
    const fs = await formFindings('<form><input type="text" name="city"><button>Go</button></form>');
    assert.deepStrictEqual(titles(fs), ['Form inputs missing labels']);
    assert.strictEqual(fs[0]!.severity, 'high');
  });

  void it('the site-wide pass no longer emits a per-page "Page has form accessibility issues"; the aggregate carries pages', () => {
    const page = (n: number) =>
      ({ formData: { totalForms: 1, totalInputs: 2, inputsWithoutLabels: n } }) as unknown as PageInfo;
    const { issues, warnings } = FormAccessibilityAnalyzer.analyzeSiteWide({
      'https://site.test/a': page(1),
      'https://site.test/b': page(2),
      'https://site.test/c': page(0),
    });
    assert.ok(!warnings.some((w) => w.message === 'Page has form accessibility issues'));
    assert.strictEqual(issues.length, 1);
    assert.strictEqual(issues[0]!.message, 'Form inputs across the site are missing labels');
    assert.strictEqual(issues[0]!.pages, 2);
  });
});

void describe('form labels: false positives', () => {
  void it('a <label for> outside the form names the field', async () => {
    const html =
      '<label for="nl">Newsletter</label><form><input id="nl" type="email" name="email"><button>Go</button></form>';
    assert.deepStrictEqual(await formFindings(html), []);
    assert.strictEqual(checkFormLabels(parse(html)).passed, true);
  });

  void it('hidden, aria-hidden, <template> and honeypot inputs are skipped', async () => {
    const html = `
      <form>
        <label>Name <input name="name"></label>
        <div style="display:none"><input name="a"></div>
        <div hidden><input name="b"></div>
        <div aria-hidden="true"><input name="c"></div>
        <template><input name="d"></template>
        <input name="hp" type="text">
        <input name="website_honeypot" type="text">
        <div style="position:absolute; left:-9999px"><input name="url" tabindex="-1"></div>
        <button>Send</button>
      </form>`;
    assert.deepStrictEqual(await formFindings(html), []);
    assert.strictEqual(checkFormLabels(parse(html)).passed, true);
    assert.strictEqual(checkInteractiveNames(parse(html)).passed, true);
  });

  void it('a tabindex=-1 field that stays on screen is still checked', () => {
    assert.strictEqual(checkFormLabels(parse('<form><input name="q" tabindex="-1"></form>')).passed, false);
  });
});

void describe('agentic accessible names', () => {
  void it('a button named by its icon (svg role=img aria-label, svg <title>, img alt) has a name', () => {
    const html = `
      <button><svg role="img" aria-label="Close"><path d="M0 0"/></svg></button>
      <button><svg><title>Menu</title><path d="M0 0"/></svg></button>
      <a href="/cart"><img src="cart.svg" alt="Cart"></a>
      <span id="lbl">Search</span><button aria-labelledby="lbl"><svg></svg></button>
      <button><svg aria-labelledby="lbl"></svg></button>`;
    assert.deepStrictEqual(checkInteractiveNames(parse(html)).offenders, []);
  });

  void it('an icon button without any name is still flagged', () => {
    assert.deepStrictEqual(checkInteractiveNames(parse('<button><svg><path d="M0 0"/></svg></button>')).offenders, [
      '<button>',
    ]);
  });
});

void describe('agentic hover-only: back-to-top and skip links', () => {
  void it('exempts back-to-top, skip links and href="#top"', () => {
    const html = `
      <a href="#">Back to top</a>
      <a href="#" aria-label="Scroll to top"><svg></svg></a>
      <a href="#">↑ Top</a>
      <a href="#top"><svg></svg></a>
      <a href="#">Skip to content</a>`;
    assert.deepStrictEqual(checkHoverOnly(parse(html)).offenders, []);
  });

  void it('still flags a bare "#" link that does something else', () => {
    assert.deepStrictEqual(checkHoverOnly(parse('<a href="#">Open gallery</a>')).offenders, ['<a>']);
  });
});
