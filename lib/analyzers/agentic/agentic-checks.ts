import { parse, type HTMLElement } from 'node-html-parser';
import { AGENTIC_FINDING_MESSAGES, isFindingKind } from '../../constants';
import type { Issue } from '../../types';
import { escapeHtml } from '../../reports/html-utils';

/** Computed-style data gathered in the page; absent when the in-page evaluate failed or timed out. */
export interface ComputedHints {
  /** Non-interactive elements rendered with `cursor: pointer` and no interactive role or tabindex. */
  pointerSelectors: string[];
  /** Elements hidden by default that only a `:hover` rule reveals. */
  hoverOnlySelectors: string[];
  /**
   * Form fields no visitor meets, by {@link fieldKey}: a radio or checkbox not rendered or visually
   * hidden (a colour swatch), or a field hidden behind a rendered `<label for>` that is the control
   * the visitor clicks. Text fields in a closed menu or modal are not listed. Absent in older data.
   */
  unseenFields?: string[];
}

/**
 * How the page and the parsed HTML name one form field: `#id`, else its tag and first class with
 * its `name`. The in-page collector (`agentic-browsing-analyzer.ts`) builds the same key.
 */
export function fieldKey(el: HTMLElement): string {
  const id = el.getAttribute('id');
  return id ? `#${id}` : `${describe(el)}|${el.getAttribute('name') ?? ''}`;
}

/** True when the computed style showed the field is not one a visitor meets. */
function unseenByStyle(el: HTMLElement, hints?: ComputedHints): boolean {
  return hints?.unseenFields?.includes(fieldKey(el)) ?? false;
}

export interface AgenticCheckResult {
  passed: boolean;
  offenders: string[];
}

export interface AgenticPageData {
  checks: {
    interactiveNames: AgenticCheckResult;
    interactiveRoles: AgenticCheckResult;
    formLabels: AgenticCheckResult;
    hoverOnly: AgenticCheckResult;
  };
  computedHintsUnavailable?: boolean;
  issues: Issue[];
}

export interface LlmsTxtInfo {
  hasLlmsTxt: boolean;
  status?: 'valid' | 'invalid' | 'missing' | 'server-error';
  problems?: string[];
}

const INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'switch']);
const NATIVE_INTERACTIVE = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'label', 'option']);
const UNLABELED_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);
const SAMPLE_LIMIT = 5;
const FORM_FIELDS = new Set(['input', 'select', 'textarea']);

function describe(el: HTMLElement): string {
  const id = el.getAttribute('id');
  const cls = el.getAttribute('class')?.trim().split(/\s+/)[0];
  return `<${el.tagName.toLowerCase()}${id ? `#${id}` : cls ? `.${cls}` : ''}>`;
}

function hasNonEmptyAttr(el: HTMLElement, name: string): boolean {
  return Boolean(el.getAttribute(name)?.trim());
}

/** `aria-labelledby` pointing at an element that has text, an `aria-label` or an image with alt text. */
function labelledByText(root: HTMLElement, el: HTMLElement): boolean {
  const ids = el.getAttribute('aria-labelledby')?.trim().split(/\s+/).filter(Boolean) ?? [];
  return ids.some((id) => {
    const ref = root.getElementById(id);
    if (!ref) return false;
    if (ref.textContent.trim() || hasNonEmptyAttr(ref, 'aria-label')) return true;
    return ref.querySelectorAll('img[alt]').some((img) => hasNonEmptyAttr(img, 'alt'));
  });
}

/** An `<img alt>`, or an `<svg>` / `role="img"` named by `aria-label`, `aria-labelledby`, `title` or a `<title>` child. */
function isNamedGraphic(root: HTMLElement, el: HTMLElement): boolean {
  if (el.tagName.toLowerCase() === 'img') return hasNonEmptyAttr(el, 'alt') || hasNonEmptyAttr(el, 'aria-label');
  if (hasNonEmptyAttr(el, 'aria-label') || hasNonEmptyAttr(el, 'title') || labelledByText(root, el)) return true;
  return el.childNodes.some(
    (c) => (c as HTMLElement).tagName?.toLowerCase() === 'title' && Boolean(c.textContent.trim()),
  );
}

/**
 * True when the element has an accessible name: `aria-labelledby`, `aria-label`, its text, a named
 * image or icon inside it (`<img alt>`, `<svg role="img" aria-label>`), or `title`. The accessibility
 * analyzer applies the same rules in the page (`accessibility-analyzer.ts`); keep the two in step.
 */
export function hasAccessibleName(root: HTMLElement, el: HTMLElement): boolean {
  if (hasNonEmptyAttr(el, 'aria-label') || hasNonEmptyAttr(el, 'title')) return true;
  if (labelledByText(root, el)) return true;
  if (nameText(el).trim()) return true;
  return el.querySelectorAll('img, svg, [role="img"]').some((g) => !insideAriaHidden(g, el) && isNamedGraphic(root, g));
}

/**
 * The text that names a control: its text, leaving out `aria-hidden="true"` subtrees, which
 * screen readers skip, and SVG content (an icon's `<title>` names it only as a graphic).
 */
function nameText(el: HTMLElement): string {
  let out = '';
  for (const c of el.childNodes) {
    if (c.nodeType === 3) {
      out += c.text;
      continue;
    }
    const child = c as HTMLElement;
    if (!child.tagName) continue;
    if (child.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true') continue;
    if (child.tagName.toLowerCase() === 'svg') continue;
    out += nameText(child);
  }
  return out;
}

/** The graphic or an ancestor up to (not including) the control is `aria-hidden="true"`. */
function insideAriaHidden(graphic: HTMLElement, control: HTMLElement): boolean {
  for (let n: HTMLElement | null = graphic; n && n !== control; n = n.parentNode as HTMLElement | null) {
    if (n.getAttribute?.('aria-hidden')?.trim().toLowerCase() === 'true') return true;
  }
  return false;
}

const HIDDEN_STYLE = /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)\s*(!important)?\s*(;|$)/i;
/** An inline style that parks the element far outside the window (`left:-9999px`), the usual honeypot trick. */
const OFFSCREEN_STYLE =
  /(^|;)\s*(left|top|right|margin-left|text-indent)\s*:\s*-\d{3,}(\.\d+)?(px|em|rem)?\s*(!important)?\s*(;|$)/i;
/** Names spam traps use: `hp`, `honeypot`, `bot-field`, Formspree's `_gotcha`. */
const HONEYPOT_NAME =
  /(^|[\s_-])(hp|honeypot|honey[-_]?pot|bot[-_]?field|_?gotcha|ohnohoney|leave[-_]?blank)([\s_-]|$)/i;

/**
 * Not rendered or kept out of the accessibility tree, as far as the HTML shows: the `hidden`
 * attribute, an inline `display:none` / `visibility:hidden`, or `aria-hidden="true"` on the
 * element or an ancestor, or content of a `<template>`. Screen readers and agents never meet these
 * elements (reCAPTCHA's `display:none` response textarea), so they need no name. Rules in
 * stylesheets are not seen.
 */
export function isHiddenInMarkup(el: HTMLElement): boolean {
  for (let n: HTMLElement | null = el; n?.tagName; n = n.parentNode as HTMLElement | null) {
    if (n.tagName.toLowerCase() === 'template') return true;
    if (n.getAttribute('hidden') !== undefined) return true;
    if (n.getAttribute('aria-hidden')?.trim().toLowerCase() === 'true') return true;
    const style = n.getAttribute('style');
    if (style && HIDDEN_STYLE.test(style)) return true;
  }
  return false;
}

/**
 * A spam trap: a field named like one (`hp`, `honeypot`, `_gotcha`), or one taken out of the tab
 * order (`tabindex="-1"`) and moved off-screen by an inline style on it or an ancestor, or inside
 * a wrapper named like one. Visitors never see it, so it needs no label.
 */
export function isHoneypotField(el: HTMLElement): boolean {
  if (HONEYPOT_NAME.test(`${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''}`)) return true;
  if (el.getAttribute('tabindex')?.trim() !== '-1') return false;
  for (let n: HTMLElement | null = el; n?.tagName; n = n.parentNode as HTMLElement | null) {
    const style = n.getAttribute('style');
    if (style && OFFSCREEN_STYLE.test(style)) return true;
    if (HONEYPOT_NAME.test(`${n.getAttribute('class') ?? ''} ${n.getAttribute('id') ?? ''}`)) return true;
  }
  return false;
}

/** A field no visitor meets: hidden in the markup, inside a `<template>`, or a spam trap. */
export function isUnseenFormField(el: HTMLElement): boolean {
  return isHiddenInMarkup(el) || isHoneypotField(el);
}

function isTabbable(el: HTMLElement): boolean {
  const tabindex = el.getAttribute('tabindex');
  return tabindex !== undefined && Number(tabindex) >= 0;
}

function sampled(offenders: string[]): string {
  const shown = offenders.slice(0, SAMPLE_LIMIT).join(', ');
  return offenders.length > SAMPLE_LIMIT ? `${shown} (+${offenders.length - SAMPLE_LIMIT} more)` : shown;
}

function result(offenders: string[]): AgenticCheckResult {
  return { passed: offenders.length === 0, offenders };
}

/** Links, buttons, interactive roles and tabbable elements an agent must be able to name. */
export function checkInteractiveNames(root: HTMLElement, hints?: ComputedHints): AgenticCheckResult {
  const labelFor = labelForIds(root);
  const offenders = root
    .querySelectorAll('a[href], button, [role], [tabindex]')
    .filter((el) => {
      const role = el.getAttribute('role');
      const tag = el.tagName.toLowerCase();
      const hasInteractiveRole = role !== undefined && INTERACTIVE_ROLES.has(role);
      const interactive = tag === 'a' || tag === 'button' || hasInteractiveRole || isTabbable(el);
      if (!interactive || isHiddenInMarkup(el)) return false;
      // Form fields are named by their label: judged by the form-label check, not by their (empty) text.
      if (FORM_FIELDS.has(tag)) {
        if (!needsFormLabel(el) || isHoneypotField(el) || unseenByStyle(el, hints)) return false;
        return !isLabelledFormField(root, el, labelFor);
      }
      return !hasAccessibleName(root, el);
    })
    .map(describe);
  return result(offenders);
}

/** Elements that act on click (onclick or `cursor: pointer`) but expose no interactive role or focus. */
export function checkInteractiveRoles(root: HTMLElement, hints?: ComputedHints): AgenticCheckResult {
  const offenders = root
    .querySelectorAll('[onclick]')
    .filter((el) => {
      if (NATIVE_INTERACTIVE.has(el.tagName.toLowerCase())) return false;
      const role = el.getAttribute('role');
      return !(role && INTERACTIVE_ROLES.has(role)) && !isTabbable(el);
    })
    .map(describe);
  return result([...new Set([...offenders, ...(hints?.pointerSelectors ?? [])])]);
}

/** A `<label>` names its field when it has text or a named image inside. */
function labelHasName(root: HTMLElement, label: HTMLElement): boolean {
  return (
    Boolean(label.textContent.trim()) ||
    label.querySelectorAll('img, svg, [role="img"]').some((g) => isNamedGraphic(root, g))
  );
}

/** Ids that a named `<label for>` anywhere in the document points at (a label may sit outside the `<form>`). */
export function labelForIds(root: HTMLElement): Set<string | undefined> {
  return new Set(
    root
      .querySelectorAll('label[for]')
      .filter((l) => labelHasName(root, l))
      .map((l) => l.getAttribute('for')),
  );
}

/** How a form field gets its name: a label of some kind, only its placeholder, or nothing at all. */
export type FormFieldNameSource = 'label' | 'placeholder' | 'none';

/**
 * Where a form field's accessible name comes from. `label`: a `<label for>` anywhere in the document,
 * a wrapping `<label>`, `aria-label`, `aria-labelledby` or `title`. `placeholder`: only its placeholder,
 * which browsers and axe-core accept as the name, but which disappears once the visitor types.
 */
export function formFieldNameSource(
  root: HTMLElement,
  el: HTMLElement,
  labelFor: Set<string | undefined> = labelForIds(root),
): FormFieldNameSource {
  const id = el.getAttribute('id');
  if (id && labelFor.has(id)) return 'label';
  if (hasNonEmptyAttr(el, 'aria-label') || hasNonEmptyAttr(el, 'title') || labelledByText(root, el)) return 'label';
  for (let parent = el.parentNode; parent; parent = parent.parentNode) {
    if (parent.tagName?.toLowerCase() === 'label' && labelHasName(root, parent)) return 'label';
  }
  return hasNonEmptyAttr(el, 'placeholder') ? 'placeholder' : 'none';
}

/**
 * A form field an agent can name. A placeholder counts: it is the field's accessible name (axe-core
 * passes it); the form analyzer reports a placeholder-only field once, as "Placeholder used instead of label".
 */
function isLabelledFormField(root: HTMLElement, el: HTMLElement, labelFor: Set<string | undefined>): boolean {
  return formFieldNameSource(root, el, labelFor) !== 'none';
}

/** Input types named by their value or alt, or never shown: they need no label. */
export function needsFormLabel(el: HTMLElement): boolean {
  const type = (el.getAttribute('type') ?? 'text').toLowerCase();
  return !(el.tagName.toLowerCase() === 'input' && UNLABELED_INPUT_TYPES.has(type));
}

/**
 * Form fields without a label. Fields no visitor meets are left out: hidden in the markup, a spam
 * trap, or (with computed-style hints) hidden by a stylesheet or visually hidden behind the
 * `<label for>` the visitor clicks.
 */
export function checkFormLabels(root: HTMLElement, hints?: ComputedHints): AgenticCheckResult {
  const labelFor = labelForIds(root);
  const offenders = root
    .querySelectorAll('input, select, textarea')
    .filter((el) => {
      if (!needsFormLabel(el) || isUnseenFormField(el) || unseenByStyle(el, hints)) return false;
      return !isLabelledFormField(root, el, labelFor);
    })
    .map(describe);
  return result(offenders);
}

const REVEAL = /(display\s*:\s*(?!none)[a-z-]+|visibility\s*:\s*visible|opacity\s*:\s*1)/i;

/** `:hover` reveal rules in inline `<style>` with no `:focus`/`:focus-within` counterpart. */
export function findInlineHoverOnlySelectors(root: HTMLElement): string[] {
  const css = root
    .querySelectorAll('style')
    .map((s) => s.textContent)
    .join('\n');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1]!.trim(), body: m[2]! }));
  const focusSelectors = rules
    .flatMap((r) => r.selectors.split(','))
    .filter((s) => /:focus/.test(s))
    .map((s) => s.replace(/:focus(-within|-visible)?/g, '').trim());
  const found = new Set<string>();
  for (const rule of rules) {
    if (!REVEAL.test(rule.body)) continue;
    for (const raw of rule.selectors.split(',')) {
      const selector = raw.trim();
      if (!selector.includes(':hover')) continue;
      const base = selector.replace(/:hover/g, '').trim();
      if (!focusSelectors.includes(base)) found.add(selector);
    }
  }
  return [...found];
}

/**
 * "Back to top" and skip links: a bare `#` (or `#top`) scrolls to the top of the page without
 * JavaScript, which is all they are meant to do.
 */
const IN_PAGE_JUMP =
  /^\s*(?:[↑⬆^▲]\s*)?(?:back\s+to\s+(?:the\s+)?top|to\s+(?:the\s+)?top|scroll\s+(?:to\s+)?(?:the\s+)?top|go\s+to\s+(?:the\s+)?top|top(?:\s+of\s+(?:the\s+)?page)?|nach\s+oben|zurück\s+nach\s+oben|haut\s+de\s+page|retour\s+en\s+haut|volver\s+arriba|torna\s+su)\s*(?:[↑⬆^▲]\s*)?$/i;

/**
 * A "back to top" link: `href="#top"`, or a bare `#` (which scrolls to the top) named like
 * one. A skip link or a `javascript:` link is not exempt: with a bare `#` a skip link
 * goes nowhere useful.
 */
export function isInPageJumpLink(a: HTMLElement): boolean {
  const href = a.getAttribute('href')?.trim().toLowerCase();
  if (href === '#top') return true;
  if (href !== '#') return false;
  const names = [a.textContent, a.getAttribute('aria-label'), a.getAttribute('title')];
  return names.some((n) => Boolean(n?.trim()) && IN_PAGE_JUMP.test(n!.replace(/\s+/g, ' ')));
}

/** Hover-only reveals plus links that navigate only through JavaScript (`javascript:` / bare `#`). */
export function checkHoverOnly(root: HTMLElement, hints?: ComputedHints): AgenticCheckResult {
  const jsOnlyLinks = root
    .querySelectorAll('a')
    .filter((a) => {
      const href = a.getAttribute('href')?.trim();
      if (href === undefined) return hasNonEmptyAttr(a, 'onclick');
      if (isInPageJumpLink(a)) return false;
      return href === '#' || /^javascript:/i.test(href);
    })
    .map(describe);
  const hover = hints ? hints.hoverOnlySelectors : findInlineHoverOnlySelectors(root);
  return result([...new Set([...hover, ...jsOnlyLinks])]);
}

export function runAgenticChecks(html: string, hints?: ComputedHints): AgenticPageData {
  const root = parse(html);
  const checks = {
    interactiveNames: checkInteractiveNames(root, hints),
    interactiveRoles: checkInteractiveRoles(root, hints),
    formLabels: checkFormLabels(root, hints),
    hoverOnly: checkHoverOnly(root, hints),
  };
  const issues: Issue[] = [];
  for (const [key, check] of Object.entries(checks) as [keyof typeof checks, AgenticCheckResult][]) {
    if (check.passed) continue;
    const { message, severity, kind } = AGENTIC_FINDING_MESSAGES[key];
    // Escaped: the detail is HTML in the reports, and an offender like `<a>` was
    // read as a real anchor tag and dropped ("1 element(s): —").
    issues.push({
      message,
      detail: `${check.offenders.length} element(s): ${escapeHtml(sampled(check.offenders))}`,
      severity,
      kind,
    });
  }
  return { checks, ...(hints ? {} : { computedHintsUnavailable: true }), issues };
}

/** Site-level llms.txt finding, from the aeo-analyzer's fetch; null when the file is present and valid. */
export function llmsTxtFinding(info: LlmsTxtInfo | undefined, origin: string): Issue | null {
  if (!info) return null;
  const url = `${origin.replace(/\/$/, '')}/llms.txt`;
  const status = info.status ?? (info.hasLlmsTxt ? 'valid' : 'missing');
  // 'server-error' covers 5xx and unreachable fetches: the file was never read, so no finding.
  if (status === 'valid' || status === 'server-error') return null;
  if (status === 'missing') return { ...AGENTIC_FINDING_MESSAGES.llmsTxtMissing, detail: url };
  return { ...AGENTIC_FINDING_MESSAGES.llmsTxtInvalid, detail: url };
}

/** Matches the agentic-browsing finding messages (all five checks), for check-group filtering and Phase 3. */
export const AGENTIC_FINDING_PATTERN =
  /\b(without an accessible name|unlabeled click target|form inputs? without a label|reachable only via hover|llms\.txt is (missing|invalid))/i;

/**
 * True for an agentic-browsing finding; these come from the rendered DOM, so Phase 3 never refutes them.
 * A known `kind` decides; without one the text is matched.
 */
export function isAgenticFinding(text: string, kind?: unknown): boolean {
  if (isFindingKind(kind)) return kind.startsWith('agentic:');
  return AGENTIC_FINDING_PATTERN.test(text);
}
