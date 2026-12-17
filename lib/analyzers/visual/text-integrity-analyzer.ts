import { SEVERITY } from '../../constants';
import type { ChromePage, Issue } from '../../types';
import { type DocRect, type VisualHighlight, capHighlights } from './visual-highlights';

export interface ClipMetrics {
  overflowX: string;
  overflowY: string;
  textOverflow: string;
  lineClamp: string;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  /** Computed `clip` (e.g. `rect(0px, 0px, 0px, 0px)`), `auto` when unset. */
  clip?: string;
  /** Computed `clip-path`, `none` when unset. */
  clipPath?: string;
}

export interface ClippedSample {
  tag: string;
  text: string;
  metrics: ClipMetrics;
  rect?: DocRect;
}

/** A visible text node with its parent element's document-coordinate box. */
export interface TextSample {
  value: string;
  rect?: DocRect;
  /** In a code-like block: skipped by the template-token and raw-markup checks only. */
  code?: boolean;
}

export interface TextIntegrityData {
  templateTokens: string[];
  /** Element markup printed as visible text; optional so older checkpoints still load. */
  rawMarkup?: string[];
  placeholderText: boolean;
  mojibake: string[];
  clippedText: string[];
  issues: Issue[];
  /** Where each defect sits on the page (document coords); absent on older audits. */
  highlights?: VisualHighlight[];
}

export const TEMPLATE_TOKENS_MESSAGE = 'Unrendered template tokens in page text';
export const RAW_CODE_MESSAGE = 'Raw HTML or JSX code shown as page text';
export const PLACEHOLDER_TEXT_MESSAGE = 'Placeholder text (lorem ipsum) on page';
export const MOJIBAKE_MESSAGE = 'Garbled characters (mojibake) in page text';
export const CLIPPED_TEXT_MESSAGE = 'Text clipped by its container';

const CLIP_TOLERANCE_PX = 5;
/** Boxes this small are the visually-hidden (`.sr-only`) pattern, not a layout that cut text off. */
const VISUALLY_HIDDEN_MAX_PX = 2;
const REPLACEMENT_CHAR_MIN = 3;
const SAMPLE_LIMIT = 5;

const CURLY_TOKEN = /\{\{[^{}]{0,80}\}\}/g;
/** `={{ … }}` is a JSX attribute value (`style={{ paddingLeft: 16 }}`), not a template slot. */
const JSX_ATTR_BEFORE = /=\s*$/;
/**
 * Markup printed as text: an element tag with at least one attribute, e.g.
 * `<img src="…" alt="…" />` or `<Image src={hero} />`. A bare `<div>` mention in
 * prose is not flagged, and code blocks are never read (see SKIP in analyze).
 */
const RAW_MARKUP = /<[A-Za-z][\w.-]*\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'|“[^”]*”|\{[^<>]{0,120}?\})[^<>]{0,300}?\/?>/g;
/**
 * The end of a self-closing tag on its own: `alt="…" height={150} />`. A link
 * inside the printed tag (an auto-linked `src` URL) splits it across text
 * nodes, so the opening `<img` is not in the same node as the rest.
 */
const ATTR_VALUE = `(?:"[^"]*"|'[^']*'|“[^”]*”|\\{[^<>]{0,120}?\\})`;
const RAW_TAG_TAIL = new RegExp(
  `(?:^|\\s)[\\w:-]+\\s*=\\s*${ATTR_VALUE}(?:\\s+[\\w:-]+(?:\\s*=\\s*${ATTR_VALUE})?)*\\s*\\/>`,
  'g',
);
/**
 * A text node that is only a field value: an optional short label, then `undefined`, `NaN` or
 * `[object Object]` with an optional currency sign or unit, and nothing else ("Price: $NaN",
 * "Discount NaN%", "Name: undefined", a lone "undefined"). The same words inside a sentence
 * ("value === undefined", "the function returns undefined when …") are prose about code.
 */
const FIELD_VALUE =
  /^\s*(?:([\p{L}][\p{L}\d .'’&/()-]{0,29}?)(?:\s*(:)\s*|\s+))?((?:[$€£¥]\s*)?(undefined|NaN|\[object Object\])\s*(%|px\b|[$€£¥])?)\s*$/u;
/** Labels of API documentation, where `undefined` / `NaN` are the documented values ("Returns: NaN"). */
const DOC_LABEL =
  /^(?:returns?|return value|return type|type|types|default|default value|value|result|output|example|e\.g\.|throws)$/i;
/**
 * A `{{ … }}` that the text talks about rather than shows unrendered: quoted, or next to words such
 * as "write", "use", "variable", "tag" ("write {{ product.title }} in the template").
 */
const MENTION_BEFORE =
  /(?:[`'"“‘«]\s*|\b(?:write|use|using|add|insert|type|enter|put|paste|include|output|print|render|call|like|such as|e\.g\.|syntax|tag|variable|placeholder|example|snippet|liquid|handlebars|mustache|jinja|twig|blade)\s*[:(]?\s*)$/i;
const MENTION_AFTER =
  /^\s*[`'"”’»)]|^\s*(?:tags?|variables?|syntax|placeholders?|expressions?|filters?|helpers?|blocks?|outputs?|prints?|renders?)\b/i;
/** The filler's opening words: "Lorem ipsum dolor (sit amet)". A sentence that names "Lorem Ipsum" is not filler. */
const LOREM_OPENING = /\blorem\s+ipsum\s+dolor\b/i;
/** Words of the standard lorem ipsum passage; FILLER_RUN of them in a row is filler copy. */
const LOREM_WORDS = new Set(
  (
    'lorem ipsum dolor sit amet consectetur consectetuer adipiscing adipisicing elit sed do eiusmod tempor incididunt ut ' +
    'labore et dolore magna aliqua aliquam enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ' +
    'ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum eu fugiat nulla pariatur ' +
    'excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum ' +
    'vestibulum ante primis faucibus orci luctus ultrices posuere cubilia curae donec pellentesque habitant morbi ' +
    'tristique senectus netus malesuada fames ac turpis egestas integer nec odio praesent libero'
  ).split(' '),
);
const FILLER_RUN = 6;
// UTF-8 bytes decoded as Latin-1/CP1252: a lead byte (Ã/Â) followed by a continuation byte, or the â€ prefix of curly quotes/dashes.
const MOJIBAKE_PAIR = /[ÃÂ][\u0080-¿]|â€/g;
const REPLACEMENT_CHAR = /�/g;

/**
 * Unrendered template output in one visible text node. `{{ … }}` counts unless it is a JSX attribute
 * or a mention in prose; `undefined` / `NaN` / `[object Object]` count only as a whole field value
 * (see {@link FIELD_VALUE}), never inside a sentence.
 */
export function findTemplateTokens(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(CURLY_TOKEN)) {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    if (JSX_ATTR_BEFORE.test(before) || MENTION_BEFORE.test(before) || MENTION_AFTER.test(after)) continue;
    found.add(m[0]);
  }
  const field = FIELD_VALUE.exec(text);
  if (field) {
    const [, label, colon, , token, unit] = field;
    const currency = /[$€£¥]/.test(field[3]!);
    const standalone = !label;
    const labelled = !!label && !!colon && !DOC_LABEL.test(label.trim());
    // "Discount NaN%", "Total $NaN": a label without a colon still reads as a field when a unit or
    // currency sign shows the slot was meant for a number.
    const unitSlot = !!label && !colon && (!!unit || currency) && !DOC_LABEL.test(label.trim());
    if (standalone || labelled || unitSlot) found.add(token!);
  }
  // `[object Object]` is not written on purpose, except in prose about it ("logging an object
  // prints [object Object]"): flag it unless quoted or named by a verb of showing or printing.
  const obj = OBJECT_TOKEN.exec(text);
  if (obj && !OBJECT_MENTION_BEFORE.test(text.slice(0, obj.index))) found.add('[object Object]');
  // A currency sign right before NaN/undefined ("$NaN/mo", "€undefined"), or a colon label
  // with a short unit after it ("Total: NaN items"), is a number slot left unfilled.
  const slot = VALUE_SLOT.exec(text);
  if (slot) {
    const [, currencyToken, label, labelledToken] = slot;
    if (currencyToken) found.add(currencyToken);
    else if (labelledToken && !DOC_LABEL.test(label!.trim())) found.add(labelledToken);
  }
  return [...found];
}

const OBJECT_TOKEN = /\[object Object\]/;
const OBJECT_MENTION_BEFORE =
  /(?:[`'"“‘«]\s*|\b(?:prints?|printing|printed|shows?|showing|shown|displays?|displaying|outputs?|returns?|logs?|logging|logged|get|gets|getting|see|seeing|becomes?|turns? into|like|e\.g\.|as)\s*:?\s*)$/i;
/**
 * `$NaN` / `€undefined` anywhere, or a text that is a short label (one to three words) and
 * `: NaN` followed by at most one short word or a
 * `/unit` ("Total: NaN items", "Price: $NaN/mo"). Groups: 1 the currency-led token; 2 the
 * label and 3 the token of the labelled form.
 */
const VALUE_SLOT =
  /(?:[$€£¥]\s*(NaN|undefined)\b|^\s*([\p{L}][\p{L}\d'’&-]*(?:\s+[\p{L}\d'’&-]+){0,2})\s*:\s*(?:[$€£¥]\s*)?(NaN|undefined)(?:\s*\/\s*\p{L}{1,6}|\s+\p{L}{1,12})?\s*$)/u;

/** HTML/JSX element markup that reached the page as visible text (escaped, not rendered). */
export function findRawMarkup(text: string): string[] {
  // A tag the sentence talks about ("Render <GoogleTagManager gtmId="GTM-XXXX" /> in _app.tsx",
  // quoted, or named as a tag) is prose about code, as for `{{ … }}` mentions.
  const tags = [...text.matchAll(RAW_MARKUP)];
  const found: string[] = tags
    .filter(
      (m) =>
        !MENTION_BEFORE.test(text.slice(0, m.index)) && !MENTION_AFTER.test(text.slice(m.index + m[0].length)),
    )
    .map((m) => m[0]);
  if (tags.length === 0) found.push(...(text.match(RAW_TAG_TAIL) ?? []).map((m) => m.trim()));
  return [...new Set(found.map((m) => (m.length > 80 ? `${m.slice(0, 77)}…` : m)))];
}

/**
 * Placeholder copy: the lorem ipsum opening ("Lorem ipsum dolor"), or FILLER_RUN or more of its
 * Latin words in a row. Prose that mentions "Lorem Ipsum" (an article about placeholder text) is not.
 */
export function hasPlaceholderText(text: string): boolean {
  if (LOREM_OPENING.test(text)) return true;
  let run = 0;
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    run = LOREM_WORDS.has(word) ? run + 1 : 0;
    if (run >= FILLER_RUN) return true;
  }
  return false;
}

/** Mis-decoded UTF-8 sequences in the page text; `�` counts only when it recurs. */
export function findMojibake(text: string): string[] {
  const found = new Set(text.match(MOJIBAKE_PAIR) ?? []);
  if ((text.match(REPLACEMENT_CHAR) ?? []).length >= REPLACEMENT_CHAR_MIN) found.add('�');
  return [...found];
}

/** Text cut off by an `overflow: hidden|clip` box with no ellipsis or line-clamp signalling the truncation. */
export function isClippedText(m: ClipMetrics): boolean {
  if (m.textOverflow === 'ellipsis') return false;
  if (m.lineClamp && m.lineClamp !== 'none') return false;
  // Deliberately hidden text (.sr-only / .visually-hidden): clipped away or shrunk to a ~1px box.
  if (m.clip && m.clip !== 'auto') return false;
  if (m.clipPath && m.clipPath !== 'none') return false;
  if (m.clientWidth <= VISUALLY_HIDDEN_MAX_PX || m.clientHeight <= VISUALLY_HIDDEN_MAX_PX) return false;
  const hides = (v: string) => v === 'hidden' || v === 'clip';
  const clippedX = hides(m.overflowX) && m.scrollWidth > m.clientWidth + CLIP_TOLERANCE_PX;
  const clippedY = hides(m.overflowY) && m.scrollHeight > m.clientHeight + CLIP_TOLERANCE_PX;
  return clippedX || clippedY;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const short = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Box the text nodes and elements behind each text finding. Mojibake boxes only nodes containing a reported sequence. */
export function buildTextHighlights(
  texts: TextSample[],
  mojibake: string[],
  clipped: ClippedSample[],
): VisualHighlight[] {
  const out: VisualHighlight[] = [];
  for (const t of texts) {
    if (!t.rect) continue;
    const tokens = t.code ? [] : findTemplateTokens(t.value);
    if (tokens.length > 0) out.push({ kind: TEMPLATE_TOKENS_MESSAGE, rect: t.rect, label: short(tokens.join(' ')) });
    const markup = t.code ? [] : findRawMarkup(t.value);
    if (markup.length > 0) out.push({ kind: RAW_CODE_MESSAGE, rect: t.rect, label: short(markup[0]!) });
    if (hasPlaceholderText(t.value)) out.push({ kind: PLACEHOLDER_TEXT_MESSAGE, rect: t.rect, label: 'lorem ipsum' });
    const bad = mojibake.find((m) => t.value.includes(m));
    if (bad) out.push({ kind: MOJIBAKE_MESSAGE, rect: t.rect, label: `“${bad}”` });
  }
  for (const c of clipped) {
    if (c.rect) out.push({ kind: CLIPPED_TEXT_MESSAGE, rect: c.rect, label: `clipped: ${short(c.text, 30)}` });
  }
  return capHighlights(out);
}

function sampleList(items: string[]): string {
  const shown = items
    .slice(0, SAMPLE_LIMIT)
    .map((s) => `"${s}"`)
    .join(', ');
  return items.length > SAMPLE_LIMIT ? `${shown} (+${items.length - SAMPLE_LIMIT} more)` : shown;
}

class TextIntegrityAnalyzer {
  static async analyze(chromePage: ChromePage, url: string): Promise<TextIntegrityData> {
    const snapshot = await chromePage.evaluate(() => {
      const docRect = (r: DOMRect) =>
        r.width > 0 && r.height > 0
          ? { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height }
          : undefined;
      const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CODE', 'PRE', 'KBD', 'SAMP', 'TEXTAREA']);
      // Syntax-highlighted and other code-like blocks that do not use <code>/<pre>: a whole
      // class token on one of the three nearest ancestors (not <body class="lang-en"> or a
      // "promo-code" box). Code-like text is still read for lorem ipsum, mojibake and
      // clipping; only the template-token and raw-markup checks leave it out.
      const CODE_CLASS =
        /^(?:highlight|highlighter-rouge|token|hljs|prism|code|code-block|codeblock|language-[\w-]+|lang-[\w-]+|syntax|syntax-highlight|snippet|code-snippet)$/i;
      const codeLike = (el: Element): boolean => {
        let n: Element | null = el;
        for (let depth = 0; n && depth < 3; depth++, n = n.parentElement) {
          if (n.tagName === 'BODY' || n.tagName === 'HTML') return false;
          if (Array.from(n.classList).some((c) => CODE_CLASS.test(c))) return true;
        }
        return false;
      };
      // Only text that could be a finding pays for a style lookup.
      const SUSPECT = /\{\{|undefined|NaN|\[object Object\]|<[A-Za-z]/;
      const MONOSPACE = /mono|courier|consolas|menlo|monaco|fira code|source code|jetbrains/i;
      const texts: Array<{
        value: string;
        rect?: { x: number; y: number; width: number; height: number };
        /** In a code-like block: skipped by the template-token and raw-markup checks only. */
        code?: boolean;
      }> = [];
      const clipCandidates = new Set<Element>();
      const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const value = node.nodeValue ?? '';
        if (!value.trim()) continue;
        let skip = false;
        for (let el = node.parentElement; el; el = el.parentElement) {
          if (SKIP.has(el.tagName)) {
            skip = true;
            break;
          }
        }
        if (skip) continue;
        const parent = node.parentElement;
        if (!parent) continue;
        // Inline code set in a monospace font (<span class="mono">x === undefined</span>).
        const code = codeLike(parent) || (SUSPECT.test(value) && MONOSPACE.test(getComputedStyle(parent).fontFamily));
        const rect = parent.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        texts.push({ value, rect: docRect(rect), code });
        if (clipCandidates.size < 500) clipCandidates.add(parent);
      }
      const clipped = Array.from(clipCandidates).map((el) => {
        const cs = getComputedStyle(el);
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.textContent ?? '').trim().slice(0, 60),
          metrics: {
            overflowX: cs.overflowX,
            overflowY: cs.overflowY,
            textOverflow: cs.textOverflow,
            lineClamp: cs.getPropertyValue('-webkit-line-clamp') || cs.getPropertyValue('line-clamp'),
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            clip: cs.clip,
            clipPath: cs.clipPath,
          },
          rect: docRect(el.getBoundingClientRect()),
        };
      });
      return { texts, clipped };
    });

    const values = snapshot.texts.map((t) => t.value);
    const proseValues = snapshot.texts.filter((t) => !t.code).map((t) => t.value);
    const templateTokens = [...new Set(proseValues.flatMap(findTemplateTokens))];
    const rawMarkup = [...new Set(proseValues.flatMap(findRawMarkup))];
    const placeholderText = values.some(hasPlaceholderText);
    const mojibake = findMojibake(values.join('\n'));
    const clippedSamples = snapshot.clipped.filter((c: ClippedSample) => isClippedText(c.metrics));
    const clippedText = clippedSamples.map((c: ClippedSample) => `<${c.tag}> ${c.text}`);
    const link = `<a href="${url}">${url}</a>`;
    const issues: Issue[] = [];

    if (templateTokens.length > 0) {
      issues.push({
        severity: SEVERITY.HIGH,
        message: TEMPLATE_TOKENS_MESSAGE,
        kind: 'visual:template-tokens',
        detail: `${link} shows raw template output: ${sampleList(templateTokens)}`,
      });
    }
    if (rawMarkup.length > 0) {
      issues.push({
        severity: SEVERITY.HIGH,
        message: RAW_CODE_MESSAGE,
        kind: 'visual:raw-code',
        // Escaped: the detail is HTML in the report, and the sample IS markup.
        detail: `${link} shows code as text: ${escapeHtml(sampleList(rawMarkup))}`,
      });
    }
    if (placeholderText) {
      issues.push({
        severity: SEVERITY.MEDIUM,
        message: PLACEHOLDER_TEXT_MESSAGE,
        kind: 'visual:placeholder-text',
        detail: `${link} contains lorem ipsum placeholder copy`,
      });
    }
    if (mojibake.length > 0) {
      issues.push({
        severity: SEVERITY.MEDIUM,
        message: MOJIBAKE_MESSAGE,
        kind: 'visual:mojibake',
        detail: `${link} shows mis-decoded characters: ${sampleList(mojibake)}`,
      });
    }
    if (clippedText.length > 0) {
      issues.push({
        severity: SEVERITY.LOW,
        message: CLIPPED_TEXT_MESSAGE,
        kind: 'visual:clipped-text',
        detail: `${link} has ${clippedText.length} element(s) whose text is cut off without an ellipsis: ${sampleList(clippedText)}`,
      });
    }

    const highlights = buildTextHighlights(snapshot.texts, mojibake, clippedSamples);
    return { templateTokens, rawMarkup, placeholderText, mojibake, clippedText, issues, highlights };
  }
}

export { TextIntegrityAnalyzer };
