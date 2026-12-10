import { AGENTIC_HINTS_TIMEOUT_MS } from '../../constants';
import type { ChromePage } from '../../types';
import { runAgenticChecks, type AgenticPageData, type ComputedHints } from './agentic-checks';

async function collectHints(chromePage: ChromePage): Promise<ComputedHints> {
  return chromePage.evaluate(() => {
    const INTERACTIVE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'LABEL', 'OPTION']);
    const ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'switch']);
    const describe = (el: Element) => {
      const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0];
      return `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : cls ? `.${cls}` : ''}>`;
    };
    const pointer = new Set<string>();
    for (const el of Array.from(document.body?.querySelectorAll('div, span, li, img, p') ?? []).slice(0, 3000)) {
      if (getComputedStyle(el).cursor !== 'pointer') continue;
      if (el.closest('a, button, [role], [tabindex]')) continue;
      const parent = el.parentElement;
      if (parent && INTERACTIVE.has(parent.tagName)) continue;
      if (parent && getComputedStyle(parent).cursor === 'pointer') continue;
      const role = el.getAttribute('role');
      if (role && ROLES.has(role)) continue;
      pointer.add(describe(el));
    }
    const hoverOnly = new Set<string>();
    const focusBases = new Set<string>();
    const hoverRules: { base: string; selector: string }[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of Array.from(rules)) {
        if (!(rule instanceof CSSStyleRule)) continue;
        for (const raw of rule.selectorText.split(',')) {
          const sel = raw.trim();
          if (/:focus/.test(sel)) focusBases.add(sel.replace(/:focus(-within|-visible)?/g, '').trim());
          const reveals = (rule.style.display && rule.style.display !== 'none') || rule.style.visibility === 'visible';
          if (sel.includes(':hover') && reveals)
            hoverRules.push({ base: sel.replace(/:hover/g, '').trim(), selector: sel });
        }
      }
    }
    for (const { base, selector } of hoverRules) {
      if (focusBases.has(base)) continue;
      try {
        const target = document.querySelector(base);
        if (target && getComputedStyle(target).display === 'none') hoverOnly.add(selector);
      } catch {
        // selector the DOM API cannot query
      }
    }
    // Form fields no visitor meets, from the computed style. Only two patterns: a radio or checkbox
    // not rendered or visually hidden (a colour swatch, a styled toggle: the visitor clicks what
    // stands for it), and a field hidden behind a rendered <label for> (the label is the control).
    // A text field hidden in a closed menu, drawer or modal is still a field visitors fill in, so it
    // stays in. Keyed like fieldKey in agentic-checks.ts; a key without an id counts only when every
    // field with it is unseen. Rendered labels are collected once; the ancestor walk runs only for
    // radios and checkboxes.
    const isRendered = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
    const renderedLabelFor = new Set<string>();
    for (const label of Array.from(document.querySelectorAll('label[for]'))) {
      const id = label.getAttribute('for');
      if (id && !renderedLabelFor.has(id) && isRendered(label)) renderedLabelFor.add(id);
    }
    const ownHidden = (el: Element, cs: CSSStyleDeclaration) => {
      const r = el.getBoundingClientRect();
      return (
        (r.width <= 1 && r.height <= 1) ||
        cs.opacity === '0' ||
        /rect\(\s*0/.test(cs.clip) ||
        /inset\(\s*50%/.test(cs.clipPath)
      );
    };
    const unseenByKey = new Map<string, boolean>();
    const MAX_FIELDS = 2000;
    for (const el of Array.from(document.querySelectorAll('input, select, textarea')).slice(0, MAX_FIELDS)) {
      const id = el.getAttribute('id');
      const key = id ? `#${id}` : `${describe(el)}|${el.getAttribute('name') ?? ''}`;
      const type = (el.getAttribute('type') ?? '').toLowerCase();
      const choice = el.tagName === 'INPUT' && (type === 'radio' || type === 'checkbox');
      const labelled = !!id && renderedLabelFor.has(id);
      let unseen = false;
      if (choice || labelled) {
        const rects = el.getClientRects().length;
        const cs = getComputedStyle(el);
        unseen = rects === 0 || cs.visibility !== 'visible' || ownHidden(el, cs);
        if (!unseen && choice) {
          for (let n = el.parentElement; n && !unseen; n = n.parentElement)
            unseen = getComputedStyle(n).opacity === '0';
        }
      }
      unseenByKey.set(key, (unseenByKey.get(key) ?? true) && unseen);
    }
    const unseenFields = [...unseenByKey].filter(([, unseen]) => unseen).map(([key]) => key);
    return {
      pointerSelectors: [...pointer].slice(0, 50),
      hoverOnlySelectors: [...hoverOnly].slice(0, 50),
      unseenFields: unseenFields.slice(0, MAX_FIELDS),
    };
  });
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

class AgenticBrowsingAnalyzer {
  static async analyze(chromePage: ChromePage, _url: string, html: string): Promise<AgenticPageData> {
    const hints = await withTimeout(collectHints(chromePage), AGENTIC_HINTS_TIMEOUT_MS);
    return runAgenticChecks(html, hints);
  }
}

export { AgenticBrowsingAnalyzer, collectHints };
