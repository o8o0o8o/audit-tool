import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clickPickedLink,
  collectSameSiteLinks,
  pickSafeLink,
  unsafeLink,
  type LinkCandidate,
} from '../lib/analyzers/visual/safe-link';
import { startTestBrowser } from './helpers/browser';

const link = (index: number, href: string, text: string, inNav = false): LinkCandidate => ({
  index,
  href,
  text,
  inNav,
});

void describe('choosing a link to click on a prospect site', () => {
  void it('prefers a header or navigation link over the first link in document order', () => {
    const picked = pickSafeLink([
      link(0, 'https://example.com/promo', 'Summer sale'),
      link(1, 'https://example.com/about', 'About', true),
    ]);
    assert.equal(picked?.href, 'https://example.com/about');
  });

  void it('never picks a link that signs out, fills a cart, deletes or books, by text or by address', () => {
    for (const l of [
      link(0, 'https://example.com/account/logout', 'My account'),
      link(0, 'https://example.com/x', 'Log out'),
      link(0, 'https://example.com/cart', 'Bag'),
      link(0, 'https://example.com/cart/add?id=4', 'Product'),
      link(0, 'https://example.com/wp-login.php?action=logout', ''),
      link(0, 'https://example.com/items/4/delete', 'Item'),
      link(0, 'https://example.com/book-a-demo', 'Get started'),
      link(0, 'https://example.com/checkout', 'Continue'),
      link(0, 'https://example.com/signout', 'Account'),
      link(0, 'https://example.com/newsletter/unsubscribe?u=1', 'Newsletter'),
      link(0, 'https://example.com/x', 'Logoff'),
      link(0, 'https://example.com/de/konto', 'Abmelden'),
      link(0, 'https://example.com/nl/uitloggen', 'Account'),
      link(0, 'https://example.com/fr/compte', 'Déconnexion'),
      link(0, 'https://example.com/fr/deconnexion', 'Compte'),
    ]) {
      assert.equal(unsafeLink(l), true, `${l.text} ${l.href}`);
    }
    assert.equal(unsafeLink(link(0, 'https://example.com/design/signage', 'Design')), false);
    const picked = pickSafeLink([
      link(0, 'https://example.com/logout', 'Sign out', true),
      link(1, 'https://example.com/cart', 'Cart', true),
      link(2, 'https://example.com/pricing', 'Pricing'),
    ]);
    assert.equal(picked?.index, 2, 'no safe navigation link: the first safe link anywhere');
    assert.equal(pickSafeLink([link(0, 'https://example.com/logout', 'Log out', true)]), null);
  });

  void it('collects visible same-site links in the page and marks them for the click', async () => {
    const browser = await startTestBrowser();
    try {
      const page = await browser.newPage();
      await page.route('**/*', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<html><body>
            <a href="/promo">Promo</a>
            <header><a href="/logout">Log out</a><a href="/about">About us</a></header>
            <a href="https://other.example/x">Elsewhere</a>
            <a href="/file.pdf" download>File</a>
            <a href="/new" target="_blank">New tab</a>
            <a href="/hidden" style="display:none">Hidden</a>
            <a href="#top">Top</a>
          </body></html>`,
        }),
      );
      await page.goto('https://site.test/');
      const links = await page.evaluate(collectSameSiteLinks, 't1');
      assert.deepEqual(
        links.map((l) => [l.href, l.text, l.inNav]),
        [
          ['https://site.test/promo', 'Promo', false],
          ['https://site.test/logout', 'Log out', true],
          ['https://site.test/about', 'About us', true],
        ],
      );
      const pick = pickSafeLink(links);
      assert.equal(pick?.href, 'https://site.test/about');
      assert.equal(await page.getAttribute(`[data-audit-link="t1-${pick!.index}"]`, 'href'), '/about');
    } finally {
      await browser.close();
    }
  });

  void it('clickPickedLink', async () => {
    const browser = await startTestBrowser();
    try {
      const page = await browser.newPage();
      await page.route('**/*', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<html><body><nav><a href="/about">About</a></nav>
            <script>document.querySelector('a').addEventListener('click', (e) => e.preventDefault());</script>
          </body></html>`,
        }),
      );
      await page.goto('https://site.test/');
      const pick = pickSafeLink(await page.evaluate(collectSameSiteLinks, 't2'));
      assert.equal(
        await page.evaluate(clickPickedLink, { index: pick!.index, marker: '__testMarker', token: 't2' }),
        'https://site.test/about',
      );
      assert.equal(await page.evaluate(() => (window as unknown as Record<string, unknown>).__testMarker), 1);
      assert.equal(await page.evaluate(clickPickedLink, { index: 99, marker: '__testMarker', token: 't2' }), null);
    } finally {
      await browser.close();
    }
  });

  void it('a decoy element carrying data-audit-link="0" before the real link does not receive the click', async () => {
    const browser = await startTestBrowser();
    try {
      const page = await browser.newPage();
      await page.route('**/*', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<html><body>
            <button data-audit-link="0" onclick="window.__decoy = 1">Delete account</button>
            <nav><a href="/about">About</a></nav>
            <script>document.querySelector('a').addEventListener('click', (e) => e.preventDefault());</script>
          </body></html>`,
        }),
      );
      await page.goto('https://site.test/');
      const token = 'run-token';
      const pick = pickSafeLink(await page.evaluate(collectSameSiteLinks, token));
      assert.equal(pick?.index, 0);
      assert.equal(
        await page.evaluate(clickPickedLink, { index: pick!.index, marker: '__testMarker', token }),
        'https://site.test/about',
      );
      assert.equal(await page.evaluate(() => (window as unknown as Record<string, unknown>).__decoy), undefined);
    } finally {
      await browser.close();
    }
  });
});
