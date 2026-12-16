/**
 * Choosing a same-site link to click on a prospect's page (the tag-behaviour probe and the lead
 * gate's single-page-app check). A real header or navigation link is preferred over the first link
 * in document order, and a link that signs out, fills a cart, deletes or books something is never
 * clicked: the same words the interaction probe leaves alone (`UNSAFE_CONTROL`), read from the
 * link's text and its address.
 */
import { UNSAFE_CONTROL } from './interaction-probe';

export interface LinkCandidate {
  /** Position in the page's list; the element carries `data-audit-link="<token>-<index>"`. */
  index: number;
  href: string;
  text: string;
  /** Inside `header`, `nav` or `[role="navigation"]`. */
  inNav: boolean;
}

/** A link whose text or address says it signs in or out, buys, books, sends or removes something. */
export function unsafeLink(link: Pick<LinkCandidate, 'href' | 'text'>): boolean {
  let address: string;
  try {
    const u = new URL(link.href);
    address = `${u.pathname} ${u.search}`;
  } catch {
    address = link.href;
  }
  return UNSAFE_CONTROL.test(`${link.text} ${address}`.replace(/[-_/.?=&+%]+/g, ' '));
}

/** The first safe navigation link, else the first safe link anywhere; null when there is none. */
export function pickSafeLink(links: LinkCandidate[]): LinkCandidate | null {
  const safe = links.filter((l) => !unsafeLink(l));
  return safe.find((l) => l.inNav) ?? safe[0] ?? null;
}

/**
 * Runs in the page (pass it to `page.evaluate`): the visible same-origin links a visitor could
 * follow to another page, in document order, each marked with `data-audit-link` so the chosen one
 * can be clicked by its index. `token` is random per call, so no attribute the page itself carries
 * can match the mark. No named inner functions: the body is serialised into the page.
 */
export function collectSameSiteLinks(token: string): LinkCandidate[] {
  const here = location.href.split('#')[0];
  const out: LinkCandidate[] = [];
  const all = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
  for (let i = 0; i < all.length && out.length < 300; i++) {
    const l = all[i];
    if (l.origin !== location.origin || l.href.split('#')[0] === here) continue;
    if (l.target || l.hasAttribute('download') || l.getClientRects().length === 0) continue;
    l.setAttribute('data-audit-link', `${token}-${out.length}`);
    out.push({
      index: out.length,
      href: l.href,
      text: (l.getAttribute('aria-label') || l.innerText || l.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80),
      inNav: !!l.closest('header, nav, [role="navigation"]'),
    });
  }
  return out;
}

/**
 * Runs in the page (pass it to `page.evaluate`): clicks the link `collectSameSiteLinks` marked with
 * `token` and `index`, first setting `window[marker]` so a soft navigation can be told from a reload. Returns the
 * link's address, or null when the link is gone.
 */
export function clickPickedLink({
  index,
  marker,
  token,
}: {
  index: number;
  marker: string;
  token: string;
}): string | null {
  const a = document.querySelector<HTMLAnchorElement>(`[data-audit-link="${token}-${index}"]`);
  if (!a) return null;
  (window as unknown as Record<string, unknown>)[marker] = 1;
  a.click();
  return a.href;
}
