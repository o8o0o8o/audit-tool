/**
 * Consent-manager (cookie banner) UI injected into the page by a third-party script.
 *
 * Its markup is not the site's content: OneTrust alone adds ~670 words of preference-centre
 * text and a ~110 KB `<style id="onetrust-style">` to every rendered page. Checks that compare
 * served vs rendered HTML, count words or measure inline CSS leave it out.
 *
 * Only the root elements of known consent managers are matched (by id or class prefix), never
 * generic words like "cookie", so the site's own markup is never removed.
 */

import { parse, type HTMLElement } from 'node-html-parser';

/** Root ids of consent-manager UI: OneTrust, Cookiebot, Usercentrics, Didomi, TrustArc, Quantcast, iubenda, Complianz, Borlabs, tarteaucitron, Axeptio, Klaro, Termly, Shopify. */
const CONSENT_UI_ID =
  /^(onetrust-|optanon|ot-sdk-|ot-pc-|CybotCookiebot|CookiebotWidget|usercentrics-|didomi-|truste-|teconsent|consent_blackbar|qc-cmp2|iubenda-cs-|cmplz-|BorlabsCookie|tarteaucitron|axeptio_|klaro$|termly-code-snippet|shopify-pc__)/i;
const CONSENT_UI_CLASS =
  /(^|\s)(osano-cm-window|osano-cm-dialog|cky-consent-container|cky-modal|qc-cmp2-container)(\s|$)/;
/** Cheap pre-test: when none of these appear, the HTML is returned untouched. */
const CONSENT_UI_HINT =
  /onetrust-|optanon|ot-sdk-|ot-pc-|CybotCookiebot|CookiebotWidget|usercentrics-|didomi-|truste-|teconsent|consent_blackbar|qc-cmp2|iubenda-cs-|cmplz-|BorlabsCookie|tarteaucitron|axeptio_|id=["']klaro["']|termly-code-snippet|shopify-pc__|osano-cm-|cky-consent-container|cky-modal/i;

interface NodeLike {
  getAttribute?(name: string): string | undefined | null;
  parentNode?: NodeLike | null;
}

/** True for an element that is the root of a consent manager's UI. */
export function isConsentUiRoot(el: NodeLike): boolean {
  const id = el.getAttribute?.('id') ?? '';
  if (id && CONSENT_UI_ID.test(id)) return true;
  const cls = el.getAttribute?.('class') ?? '';
  return Boolean(cls) && CONSENT_UI_CLASS.test(cls);
}

/** True when the element is, or sits inside, a consent manager's UI. */
export function isInsideConsentUi(el: NodeLike): boolean {
  for (let n: NodeLike | null | undefined = el; n; n = n.parentNode) {
    if (isConsentUiRoot(n)) return true;
  }
  return false;
}

/** The HTML without consent-manager UI. HTML with no consent-manager markup is returned as is. */
export function stripConsentUi(html: string): string {
  if (!html || !CONSENT_UI_HINT.test(html)) return html;
  let root: HTMLElement;
  try {
    root = parse(html, { comment: false });
  } catch {
    return html;
  }
  const roots = root.querySelectorAll('[id], [class]').filter(isConsentUiRoot);
  if (roots.length === 0) return html;
  // Remove outermost roots only; a nested root goes with its ancestor.
  for (const el of roots) {
    if (el.parentNode && !isInsideConsentUi(el.parentNode)) el.remove();
  }
  return root.toString();
}
