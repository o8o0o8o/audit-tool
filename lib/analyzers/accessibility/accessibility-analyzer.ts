import { THRESHOLDS } from '../../constants';
import type { ChromePage } from '../../types';

class AccessibilityAnalyzer {
  static async analyzeAccessibility(chromePage: ChromePage) {
    const a11yAnalysis = await chromePage.evaluate((thresholds) => {
      const analysis = {
        aria: {
          valid: 0,
          invalid: 0,
          missingLabels: 0,
          issues: [] as string[],
        },
        forms: {
          totalForms: 0,
          inputsWithLabels: 0,
          inputsWithoutLabels: 0,
          missingFieldsets: 0,
          issues: [] as string[],
        },
        keyboard: {
          elementsWithTabindex: 0,
          positiveTabindex: 0,
          elementsWithoutFocus: 0,
          issues: [] as string[],
        },
        semantic: {
          hasMain: false,
          hasNav: false,
          hasHeader: false,
          hasFooter: false,
          hasSkipLink: false as boolean,
          landmarkIssues: [] as string[],
        },
        interactive: {
          linksWithoutText: 0,
          buttonsWithoutText: 0,
          smallTouchTargets: 0,
          issues: [] as string[],
        },
        images: {
          totalImages: 0,
          withAlt: 0,
          withoutAlt: 0,
          decorativeImages: 0,
          issues: [] as string[],
        },
        language: {
          hasLangAttribute: false,
          langValue: null as string | null,
        },
        a11yScore: 100,
      };

      // Valid ARIA roles
      const validAriaRoles = [
        'alert',
        'alertdialog',
        'application',
        'article',
        'banner',
        'button',
        'cell',
        'checkbox',
        'columnheader',
        'combobox',
        'complementary',
        'contentinfo',
        'definition',
        'dialog',
        'directory',
        'document',
        'feed',
        'figure',
        'form',
        'grid',
        'gridcell',
        'group',
        'heading',
        'img',
        'link',
        'list',
        'listbox',
        'listitem',
        'log',
        'main',
        'marquee',
        'math',
        'menu',
        'menubar',
        'menuitem',
        'menuitemcheckbox',
        'menuitemradio',
        'navigation',
        'none',
        'note',
        'option',
        'presentation',
        'progressbar',
        'radio',
        'radiogroup',
        'region',
        'row',
        'rowgroup',
        'rowheader',
        'scrollbar',
        'search',
        'searchbox',
        'separator',
        'slider',
        'spinbutton',
        'status',
        'switch',
        'tab',
        'table',
        'tablist',
        'tabpanel',
        'term',
        'textbox',
        'timer',
        'toolbar',
        'tooltip',
        'tree',
        'treegrid',
        'treeitem',
      ];

      // Accessible-name rules, the in-page copy of the agentic check's (`agentic-checks.ts`
      // hasAccessibleName / formFieldNameSource); keep the two in step. A name comes from
      // aria-labelledby, aria-label, the element's text, a named image or icon inside it
      // (<img alt>, <svg role="img" aria-label>, an <svg><title>), or title.
      const filled = (v: string | null | undefined) => !!v && v.trim() !== '';
      const labelledBy = (el: Element) =>
        (el.getAttribute('aria-labelledby') ?? '')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .some((id) => {
            const ref = document.getElementById(id);
            if (!ref) return false;
            if (filled(ref.textContent) || filled(ref.getAttribute('aria-label'))) return true;
            return Array.from(ref.querySelectorAll('img[alt]')).some((img) => filled(img.getAttribute('alt')));
          });
      const namedGraphic = (g: Element) => {
        if (g.tagName === 'IMG') return filled(g.getAttribute('alt')) || filled(g.getAttribute('aria-label'));
        if (filled(g.getAttribute('aria-label')) || filled(g.getAttribute('title')) || labelledBy(g)) return true;
        return Array.from(g.children).some((c) => c.tagName.toLowerCase() === 'title' && filled(c.textContent));
      };
      // Text that names a control: aria-hidden subtrees and SVG content left out (screen
      // readers skip the first; an icon's <title> names it only as a graphic).
      const nameText = (el: Element): string =>
        Array.from(el.childNodes)
          .map((c) => {
            if (c.nodeType === Node.TEXT_NODE) return c.textContent ?? '';
            const e = c as Element;
            if (e.getAttribute?.('aria-hidden') === 'true' || e.tagName?.toLowerCase() === 'svg') return '';
            return e.nodeType === Node.ELEMENT_NODE ? nameText(e) : '';
          })
          .join('');
      const ariaHiddenWithin = (g: Element, control: Element) => {
        for (let n: Element | null = g; n && n !== control; n = n.parentElement) {
          if (n.getAttribute('aria-hidden') === 'true') return true;
        }
        return false;
      };
      const hasName = (el: Element) =>
        filled(el.getAttribute('aria-label')) ||
        labelledBy(el) ||
        filled(nameText(el)) ||
        Array.from(el.querySelectorAll('img, svg, [role="img"]')).some(
          (g) => !ariaHiddenWithin(g, el) && namedGraphic(g),
        ) ||
        filled(el.getAttribute('title'));
      const HONEYPOT_NAME =
        /(^|[\s_-])(hp|honeypot|honey[-_]?pot|bot[-_]?field|_?gotcha|ohnohoney|leave[-_]?blank)([\s_-]|$)/i;
      /** A field no visitor meets: not rendered, aria-hidden, in a <template>, or a spam trap. */
      const unseenField = (input: Element) => {
        if (input.closest('[aria-hidden="true"], template, [inert]')) return true;
        if (input.getClientRects().length === 0) return true; // display:none, or inside a hidden ancestor
        if (getComputedStyle(input).visibility === 'hidden') return true;
        if (HONEYPOT_NAME.test(`${input.getAttribute('name') ?? ''} ${input.id}`)) return true;
        if (input.getAttribute('tabindex') === '-1') {
          const r = input.getBoundingClientRect();
          if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth + 1000) return true;
        }
        return false;
      };
      /** Input types named by their value or alt text, not a <label>. */
      const BUTTON_INPUTS = ['submit', 'button', 'reset', 'image'];

      // Check language attribute
      const htmlEl = document.documentElement;
      analysis.language.hasLangAttribute = htmlEl.hasAttribute('lang');
      analysis.language.langValue = htmlEl.getAttribute('lang');

      if (!analysis.language.hasLangAttribute) {
        analysis.aria.issues.push('Missing lang attribute on <html> tag');
        analysis.a11yScore -= 5;
      }

      // Check ARIA attributes
      const elementsWithRole = document.querySelectorAll('[role]');
      for (const el of elementsWithRole) {
        const role = el.getAttribute('role');
        if (validAriaRoles.includes(role!)) {
          analysis.aria.valid++;
        } else {
          analysis.aria.invalid++;
          analysis.aria.issues.push(`Invalid ARIA role: "${role}"`);
          analysis.a11yScore -= 2;
        }
      }

      // Check for missing aria-label or aria-labelledby on interactive elements with roles
      const interactiveRoles = ['button', 'link', 'menuitem', 'tab', 'option'];
      const roleElements = document.querySelectorAll('[role]');
      for (const el of roleElements) {
        const role = el.getAttribute('role');
        if (interactiveRoles.includes(role!)) {
          if (!hasName(el)) {
            analysis.aria.missingLabels++;
            analysis.aria.issues.push(`Element with role="${role}" missing accessible label`);
            analysis.a11yScore -= 3;
          }
        }
      }

      // Form accessibility
      const forms = document.querySelectorAll('form');
      analysis.forms.totalForms = forms.length;

      for (const form of forms) {
        // Check for fieldset in forms with multiple inputs
        const inputs = form.querySelectorAll('input, select, textarea');
        if (inputs.length > 3 && !form.querySelector('fieldset')) {
          analysis.forms.missingFieldsets++;
          analysis.forms.issues.push('Form with multiple inputs missing <fieldset>');
          analysis.a11yScore -= 2;
        }
      }

      // Check all form inputs for an accessible name: a <label> (for= anywhere in the document, or
      // wrapping the field), aria-label, aria-labelledby, title or placeholder. Button-like inputs are
      // named by their value or alt; fields no visitor meets (hidden, honeypots) are skipped.
      const inputs = document.querySelectorAll('input:not([type="hidden"]), select, textarea');
      for (const input of inputs) {
        if (unseenField(input)) continue;
        const type = (input as HTMLInputElement).type;
        const buttonLike = input.tagName === 'INPUT' && BUTTON_INPUTS.includes(type);
        const labels = Array.from((input as HTMLInputElement).labels ?? []);
        // A button-like input is named by its own text: `value` (submit/reset have a
        // default label), or `alt` for an image button.
        const ownText =
          buttonLike &&
          (type === 'image'
            ? filled(input.getAttribute('alt'))
            : type === 'submit' || type === 'reset' || filled(input.getAttribute('value')));
        const named =
          ownText ||
          labels.some((l) => hasName(l)) ||
          filled(input.getAttribute('aria-label')) ||
          labelledBy(input) ||
          filled(input.getAttribute('title')) ||
          filled(input.getAttribute('placeholder'));

        if (named) {
          analysis.forms.inputsWithLabels++;
        } else {
          analysis.forms.inputsWithoutLabels++;
          analysis.forms.issues.push(
            `Input without associated label: type="${(input as HTMLInputElement).type || 'text'}"`,
          );
          analysis.a11yScore -= 3;
        }
      }

      // Keyboard navigation
      const tabindexElements = document.querySelectorAll('[tabindex]');
      analysis.keyboard.elementsWithTabindex = tabindexElements.length;

      for (const el of tabindexElements) {
        const tabindex = parseInt(el.getAttribute('tabindex')!, 10);
        if (!isNaN(tabindex) && tabindex > 0) {
          analysis.keyboard.positiveTabindex++;
          analysis.keyboard.issues.push(`Element has positive tabindex (${tabindex}), should be 0 or -1`);
          analysis.a11yScore -= 2;
        }
      }

      // Check interactive elements for focus indicators
      const interactiveElements = document.querySelectorAll(
        'a, button, input, select, textarea, [role="button"], [role="link"]',
      );
      for (const el of interactiveElements) {
        // Note: getComputedStyle cannot check :focus pseudo-class styles;
        // we check the element's default outline which, if set to none, suggests
        // focus indicators may be suppressed via CSS (outline: none / outline: 0)
        const styles = window.getComputedStyle(el);
        const outlineWidth = styles.outlineWidth;
        const outlineStyle = styles.outlineStyle;

        if (outlineWidth === '0px' || outlineStyle === 'none') {
          const hasCustomFocus = styles.boxShadow !== 'none' || styles.border !== (el as HTMLElement).style.border;
          if (!hasCustomFocus) {
            analysis.keyboard.elementsWithoutFocus++;
          }
        }
      }

      if (analysis.keyboard.elementsWithoutFocus > 5) {
        analysis.keyboard.issues.push(
          `${analysis.keyboard.elementsWithoutFocus} interactive elements missing focus indicators`,
        );
        analysis.a11yScore -= 5;
      }

      // Semantic HTML structure
      analysis.semantic.hasMain = document.querySelector('main, [role="main"]') !== null;
      analysis.semantic.hasNav = document.querySelector('nav, [role="navigation"]') !== null;
      analysis.semantic.hasHeader = document.querySelector('header, [role="banner"]') !== null;
      analysis.semantic.hasFooter = document.querySelector('footer, [role="contentinfo"]') !== null;

      if (!analysis.semantic.hasMain) {
        analysis.semantic.landmarkIssues.push('Missing <main> landmark');
        analysis.a11yScore -= 5;
      }
      if (!analysis.semantic.hasNav) {
        analysis.semantic.landmarkIssues.push('Missing <nav> landmark');
        analysis.a11yScore -= 2;
      }
      if (!analysis.semantic.hasHeader) {
        analysis.semantic.landmarkIssues.push('Missing <header> landmark');
        analysis.a11yScore -= 2;
      }

      // Check for skip link
      const firstLink = document.querySelector('a');
      if (firstLink) {
        const href = firstLink.getAttribute('href');
        const text = firstLink.textContent.toLowerCase();
        analysis.semantic.hasSkipLink = !!(
          href &&
          href.startsWith('#') &&
          (text.includes('skip') || text.includes('jump'))
        );
      }

      if (!analysis.semantic.hasSkipLink) {
        analysis.semantic.landmarkIssues.push('Missing skip navigation link');
        analysis.a11yScore -= 3;
      }

      // Interactive elements
      const links = document.querySelectorAll('a[href]');
      for (const link of links) {
        if (!hasName(link)) {
          analysis.interactive.linksWithoutText++;
          analysis.interactive.issues.push('Link without text content');
          analysis.a11yScore -= 2;
        }

        // Check touch target size
        const rect = link.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          (rect.width < thresholds.MIN_TOUCH_TARGET_SIZE || rect.height < thresholds.MIN_TOUCH_TARGET_SIZE)
        ) {
          analysis.interactive.smallTouchTargets++;
        }
      }

      const buttons = document.querySelectorAll('button, [role="button"]');
      for (const button of buttons) {
        if (!hasName(button)) {
          analysis.interactive.buttonsWithoutText++;
          analysis.interactive.issues.push('Button without text content');
          analysis.a11yScore -= 3;
        }

        // Check touch target size
        const rect = button.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          (rect.width < thresholds.MIN_TOUCH_TARGET_SIZE || rect.height < thresholds.MIN_TOUCH_TARGET_SIZE)
        ) {
          analysis.interactive.smallTouchTargets++;
        }
      }

      if (analysis.interactive.smallTouchTargets > 0) {
        analysis.interactive.issues.push(
          `${analysis.interactive.smallTouchTargets} touch targets smaller than ${thresholds.MIN_TOUCH_TARGET_SIZE}px`,
        );
        analysis.a11yScore -= 3;
      }

      // Image accessibility
      const images = document.querySelectorAll('img');
      analysis.images.totalImages = images.length;

      for (const img of images) {
        const alt = img.getAttribute('alt');
        if (alt !== null) {
          if (alt === '') {
            analysis.images.decorativeImages++;
          } else {
            analysis.images.withAlt++;
          }
        } else {
          analysis.images.withoutAlt++;
          analysis.images.issues.push('Image missing alt attribute');
          analysis.a11yScore -= 3;
        }
      }

      // Ensure score doesn't go below 0
      analysis.a11yScore = Math.max(0, analysis.a11yScore);

      return analysis;
    }, THRESHOLDS);

    return a11yAnalysis;
  }
}

export { AccessibilityAnalyzer };
