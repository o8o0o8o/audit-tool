import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDb, SKIP_DB, type TestDb } from './db-harness';
import { audits, siteAliases } from '../../web/db/schema';
import {
  addAlias,
  findOrCreateSite,
  findSiteByHost,
  listAliases,
  normalizeTarget,
  registrableDomainOf,
  resolveSites,
} from '../../web/lib/core/sites';

void test('site resolution: www, github.io (private suffix), IDN, page URL', () => {
  assert.deepEqual(normalizeTarget('WWW.Acme.com/pricing?x=1#top'), {
    url: 'https://www.acme.com',
    host: 'www.acme.com',
    registrableDomain: 'acme.com',
  });
  assert.equal(normalizeTarget('acme.github.io').registrableDomain, 'acme.github.io');
  assert.equal(normalizeTarget('shop.example.co.uk').registrableDomain, 'example.co.uk');
  const idn = normalizeTarget('https://bücher.de/');
  assert.equal(idn.host, 'xn--bcher-kva.de');
  assert.equal(idn.registrableDomain, 'xn--bcher-kva.de');
  assert.equal(normalizeTarget('https://acme.com/a/b#frag', true).url, 'https://acme.com/a/b');
  assert.equal(registrableDomainOf('127.0.0.1'), '127.0.0.1');
  assert.throws(() => normalizeTarget('ftp://acme.com'));
});

let t: TestDb;
before(async () => {
  if (!SKIP_DB) t = await createTestDb();
});
after(async () => t?.close());

void test('site resolution: find or create; an alias finds its site', { skip: SKIP_DB }, async () => {
  const a = await findOrCreateSite(t.db, 'acme.com');
  const again = await findOrCreateSite(t.db, 'acme.com');
  assert.equal(a.id, again.id);
  await addAlias(t.db, 'www.acme.com', a.id, 'www');
  assert.equal((await findOrCreateSite(t.db, 'www.acme.com')).id, a.id);
  assert.equal((await resolveSites(t.db, 'https://www.acme.com/x'))[0]!.id, a.id);
  const blog = await findOrCreateSite(t.db, 'blog.acme.com');
  assert.notEqual(blog.id, a.id);
  assert.equal(
    (await resolveSites(t.db, 'shop.acme.com'))[0]!.id,
    a.id,
    'registrable-domain fallback prefers the apex',
  );
});

async function addAudit(siteId: string, targetUrl: string, source: string): Promise<void> {
  await t.db.insert(audits).values({
    id: randomUUID(),
    siteId,
    mode: 'quick',
    targetUrl,
    profile: source === 'public' ? 'public' : 'standard',
    profileHash: randomUUID(),
    comparableKey: 'k',
    source,
    status: 'succeeded',
  });
}

void test('public-only redirect alias is not followed', { skip: SKIP_DB }, async () => {
  const pub = await findOrCreateSite(t.db, 'pub-scanned.example');
  await addAudit(pub.id, 'https://pub-scanned.example', 'public');
  await t.db.insert(siteAliases).values([
    { host: 'victim-a.example', siteId: pub.id, reason: 'redirect' },
    { host: 'www.pub-scanned.example', siteId: pub.id, reason: 'www' },
  ]);
  assert.equal(await findSiteByHost(t.db, 'victim-a.example'), null);
  assert.equal((await findSiteByHost(t.db, 'www.pub-scanned.example'))!.id, pub.id, 'www alias still followed');
  assert.deepEqual(await listAliases(t.db, pub.id), ['www.pub-scanned.example']);
  assert.ok((await resolveSites(t.db, 'victim-a.example')).every((s) => s.id !== pub.id));
  assert.notEqual((await findOrCreateSite(t.db, 'victim-a.example')).id, pub.id);

  const bare = await findOrCreateSite(t.db, 'no-audits.example');
  await t.db.insert(siteAliases).values({ host: 'victim-b.example', siteId: bare.id, reason: 'redirect' });
  assert.equal(await findSiteByHost(t.db, 'victim-b.example'), null, 'no audit vouches for it');

  const own = await findOrCreateSite(t.db, 'moved-old.example');
  await addAudit(own.id, 'https://moved-old.example/', 'internal');
  await t.db.insert(siteAliases).values({ host: 'moved-new2.example', siteId: own.id, reason: 'redirect' });
  assert.equal((await findSiteByHost(t.db, 'moved-new2.example'))!.id, own.id);

  // An internal audit that landed through the hijacked alias does not keep it alive.
  const attacker = await findOrCreateSite(t.db, 'hijacker.example');
  await addAudit(attacker.id, 'https://hijacker.example', 'public');
  await t.db.insert(siteAliases).values({ host: 'victim-c.example', siteId: attacker.id, reason: 'redirect' });
  await addAudit(attacker.id, 'https://victim-c.example/', 'internal');
  assert.equal(await findSiteByHost(t.db, 'victim-c.example'), null);
  assert.notEqual((await findOrCreateSite(t.db, 'victim-c.example')).id, attacker.id);

  const other = await findOrCreateSite(t.db, 'hijacker2.example');
  await t.db.insert(siteAliases).values({ host: 'victim-d.example', siteId: other.id, reason: 'redirect' });
  await addAudit(other.id, 'https://HIJACKER2.example:443/path', 'api');
  assert.equal((await findSiteByHost(t.db, 'victim-d.example'))!.id, other.id);

  // An audit of the site's www alias vouches too: no public scan makes www or manual aliases.
  const viaWww = await findOrCreateSite(t.db, 'wwwsite.example');
  await addAlias(t.db, 'www.wwwsite.example', viaWww.id, 'www');
  await addAudit(viaWww.id, 'https://www.wwwsite.example/', 'internal');
  await t.db.insert(siteAliases).values({ host: 'wwwsite-moved.example', siteId: viaWww.id, reason: 'redirect' });
  assert.equal((await findSiteByHost(t.db, 'wwwsite-moved.example'))!.id, viaWww.id);
  assert.deepEqual((await listAliases(t.db, viaWww.id)).sort(), ['www.wwwsite.example', 'wwwsite-moved.example']);
});
