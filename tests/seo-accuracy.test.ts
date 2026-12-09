/**
 * Regression tests for false SEO findings found in a report-accuracy review:
 * hreflang alternates, duplicate titles, load-more, orphan pages, sitemap
 * membership under a page cap, soft 404 signals and keyword cannibalisation.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PageInfo, SitemapUrl } from '../lib/types';
import {
  checkAlternateDuplicates,
  processLinkTags,
  processRedirects,
  processTitle,
  processMetaTags,
} from '../lib/crawler/page-data-builder';
import { DuplicateChecker } from '../lib/analyzers/site-wide/duplicate-checker';
import { checkHreflangTargets } from '../lib/analyzers/site-wide/crawl-graph-checks';
import { InternationalSEOValidator } from '../lib/analyzers/site-wide/international-seo-validator';
import { KeywordCannibalisationAnalyzer } from '../lib/analyzers/site-wide/keyword-cannibalisation-analyzer';
import { LinkDepthAnalyzer } from '../lib/analyzers/site-wide/link-depth-analyzer';
import { IndexabilityValidator } from '../lib/analyzers/site-wide/indexability-validator';
import { withSitemapMembership } from '../lib/orchestrators/audit-orchestrator';
import { fullSitemapUrlList } from '../lib/seo-data';
import { getIncomingLinkCount } from '../lib/utils';
import { pickLoadMoreControl } from '../lib/analyzers/seo/pagination-analyzer';
import { Soft404Analyzer, soft404HeadSignals, ERROR_TOKEN } from '../lib/analyzers/seo/soft-404-analyzer';
import { parse } from 'node-html-parser';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Reported = { message: string; detail: string; severity: string };
const collector = () => {
  const reported: Reported[] = [];
  const report = (message: string, detail: string, severity: string) =>
    void reported.push({ message, detail, severity });
  return { reported, report, messages: () => reported.map((r) => r.message) };
};

const O = 'https://www.s.com';

// ─── 1–3. hreflang alternates in the head vs the sitemap ─────────────────────

void describe('hreflang alternates', () => {
  const head = [
    { rel: 'canonical', hrefLang: '', href: `${O}/` },
    { rel: 'alternate', hrefLang: 'en-gb', href: `${O}/` },
    { rel: 'alternate', hrefLang: 'de-de', href: `${O}/de-de/` },
    { rel: 'alternate', hrefLang: 'x-default', href: `${O}/` },
  ];
  const sitemap = {
    [`${O}/`]: {
      loc: `${O}/`,
      // The sitemap parser keys alternates by URL, so x-default overwrote en-gb.
      alternates: {
        [`${O}/`]: { hreflang: 'x-default' },
        [`${O}/de-de/`]: { hreflang: 'de-de' },
      },
    },
  } as unknown as Record<string, SitemapUrl & { alternates?: Record<string, { hreflang: string }> }>;

  void it('en-gb and x-default on the same URL are not duplicates and match the sitemap', () => {
    const c = collector();
    const page = { url: `${O}/` } as PageInfo;
    const { isMultiLang } = processLinkTags(head, page, `${O}/`, sitemap, O, c.report);
    assert.deepEqual(c.messages(), []);
    assert.equal(isMultiLang, true);
    assert.equal(page.alternates?.length, 3);
  });

  void it('a repeated (hreflang, href) pair is flagged once, hreflang compared without case', () => {
    const c = collector();
    checkAlternateDuplicates(
      [
        { hreflang: 'en-GB', href: `${O}/` },
        { hreflang: 'en-gb', href: `${O}/` },
        { hreflang: 'x-default', href: `${O}/` },
      ],
      `${O}/`,
      c.report,
    );
    assert.deepEqual(c.messages(), ['Some alternates are duplicated in head links']);
    assert.match(c.reported[0].detail, /hreflang="en-GB"/);
  });

  void it('a sitemap hreflang the page does not declare for that URL is still reported', () => {
    const c = collector();
    const wrong = head.map((l) => (l.hrefLang === 'de-de' ? { ...l, hrefLang: 'de-at' } : l));
    processLinkTags(wrong, { url: `${O}/` } as PageInfo, `${O}/`, sitemap, O, c.report);
    assert.deepEqual(c.messages(), [
      "Some alternate hreflangs from sitemap don't match alternate hreflangs from pages",
    ]);
  });

  void it('a feed link (rel=alternate without hreflang) is not an hreflang alternate', () => {
    const c = collector();
    const page = { url: `${O}/` } as PageInfo;
    processLinkTags(
      [...head, { rel: 'alternate', hrefLang: '', href: `${O}/feed/` }],
      page,
      `${O}/`,
      sitemap,
      O,
      c.report,
    );
    assert.ok(!page.alternates?.some((a) => a.href.endsWith('/feed/')));
    assert.deepEqual(c.messages(), []);
  });

  void it('a canonical to an unlisted URL reads as plain English and cites the sitemap loc first', () => {
    const c = collector();
    const listed = { [`${O}/a/`]: { loc: `${O}/a/` } } as unknown as Parameters<typeof processLinkTags>[3];
    processLinkTags(
      [{ rel: 'canonical', hrefLang: '', href: 'https://other.com/a/' }],
      {} as PageInfo,
      `${O}/a/`,
      listed,
      O,
      c.report,
    );
    const finding = c.reported.find((r) => r.message === "Some loc and canonical don't match");
    assert.ok(finding);
    assert.equal(
      finding.detail,
      `The sitemap lists <a href="${O}/a/">${O}/a/</a>, but its canonical points to https://other.com/a/, which the sitemap does not list`,
    );
  });
});

// ─── 5. Duplicate titles/descriptions are reported by the site-wide check only ─

void describe('per-page duplicate title/description findings', () => {
  void it('a second page with the same title or description gets no per-page finding', () => {
    const c = collector();
    const titles = new Map<string, string>();
    const descriptions = new Map<string, string>();
    const description =
      'A description that is long enough to pass the length check for meta descriptions here, really it is long enough.';
    for (const url of [`${O}/a`, `${O}/b`]) {
      processTitle('Same title for both pages on this site', url, titles, c.report);
      processMetaTags([{ name: 'description', content: description }], {} as PageInfo, url, descriptions, c.report);
    }
    assert.ok(!c.messages().some((m) => /identical/.test(m)), c.messages().join('\n'));
  });
});

// ─── 12. The start URL's redirect: advice about the links that point at it ─────

void describe('redirect of the start URL', () => {
  const chain = (from: string, to: string) =>
    [
      { url: from, status: 301 },
      { url: to, status: 200 },
    ] as never;
  void it('the site root redirect is reported with advice about the links to it; an inner page redirect too', () => {
    const c = collector();
    processRedirects({} as PageInfo, chain('https://s.com/', `${O}/`), 'https://s.com/', c.report);
    // Linked from every logo and home link, so still reported, with advice for those links.
    assert.deepEqual(c.messages(), ['Requested URLs redirect before serving the page']);
    assert.match(c.reported[0]!.detail, /logo and home links/);
    c.reported.length = 0;
    processRedirects({} as PageInfo, chain(`${O}/old`, `${O}/new`), `${O}/old`, c.report);
    assert.deepEqual(c.messages(), ['Requested URLs redirect before serving the page']);
  });
});

void describe('DuplicateChecker', () => {
  const page = (over: Partial<PageInfo> = {}) =>
    ({ title: 'Shared title on this site', status: 200, ...over }) as PageInfo;

  void it('leaves out noindex, canonicalised, paginated and language-version pages', () => {
    const langs = [
      { hreflang: 'en', href: `${O}/a` },
      { hreflang: 'de', href: `${O}/de/a` },
    ];
    const out = DuplicateChecker.checkDuplicates({
      [`${O}/a`]: page({ alternates: langs }),
      [`${O}/de/a`]: page({ alternates: langs }),
      [`${O}/hidden`]: page({ noindex: true }),
      [`${O}/print`]: page({ canonical: `${O}/a` }),
      [`${O}/blog/page/2`]: page(),
      [`${O}/blog?page=3`]: page(),
    });
    assert.deepEqual(out.issues, []);
  });

  void it('two indexable pages with one title: one MEDIUM finding counting both pages', () => {
    const out = DuplicateChecker.checkDuplicates({
      [`${O}/a`]: page({ canonical: `${O}/a/` }),
      [`${O}/b`]: page(),
      [`${O}/c`]: page({ description: 'Same description', title: 'C' }),
      [`${O}/d`]: page({ description: 'Same description', title: 'D' }),
    });
    const titles = out.issues.filter((i) => i.message === 'Duplicate page titles found');
    assert.equal(titles.length, 1);
    assert.equal(titles[0].severity, 'medium');
    assert.equal(titles[0].pages, 2);
    const descriptions = out.issues.filter((i) => i.message === 'Duplicate meta descriptions found');
    assert.equal(descriptions[0].severity, 'low');
    assert.equal(descriptions[0].pages, 2);
  });

  void it('a one-way hreflang link does not make two pages language versions', () => {
    const out = DuplicateChecker.checkDuplicates({
      [`${O}/a`]: page({ alternates: [{ hreflang: 'de', href: `${O}/b` }] }),
      [`${O}/b`]: page(),
    });
    assert.equal(out.issues.length, 1);
  });
});

// ─── 7. Hreflang alternate pointing to a noindex page ──────────────────────────

void describe('hreflang to a noindex page', () => {
  const alts = [
    { hreflang: 'en', href: `${O}/en/` },
    { hreflang: 'de', href: `${O}/de/` },
    { hreflang: 'fr', href: `${O}/fr/` },
  ];
  const at = (path: string, over: Partial<PageInfo> = {}) =>
    ({ url: `${O}${path}`, status: 200, alternates: alts, ...over }) as PageInfo;

  void it('reported once per noindex target; self-references and noindex sources are skipped', () => {
    const issues = checkHreflangTargets({
      [`${O}/en/`]: at('/en/'),
      [`${O}/de/`]: at('/de/'),
      [`${O}/fr/`]: at('/fr/', { noindex: true }),
    }).filter((i) => i.message === 'Hreflang alternate points to a noindex page');
    assert.equal(issues.length, 1);
    assert.ok(issues[0].detail?.startsWith(`<a href="${O}/fr/">`), issues[0].detail);
    assert.match(issues[0].detail ?? '', /2 indexable page\(s\)/);
  });

  void it('a noindex language set pointing at itself gives nothing', () => {
    const issues = checkHreflangTargets({
      [`${O}/en/`]: at('/en/', { noindex: true }),
      [`${O}/de/`]: at('/de/', { noindex: true }),
      [`${O}/fr/`]: at('/fr/', { noindex: true }),
    });
    assert.deepEqual(issues, []);
  });
});

// ─── 8. Hreflang groups use the canonical, not the crawled URL ─────────────────

void describe('hreflang language groups', () => {
  const alts = [
    { hreflang: 'en', href: `${O}/blog` },
    { hreflang: 'de', href: `https://WWW.S.COM/de/blog/` },
    { hreflang: 'x-default', href: `${O}/blog` },
  ];
  const run = (pages: Record<string, PageInfo>) =>
    InternationalSEOValidator.validateHreflangConsistency(pages, true).issues.map((i) => i.message);

  void it('a paginated page whose canonical is the list page is the list page', () => {
    const messages = run({
      [`${O}/blog?page=2`]: { url: `${O}/blog?page=2`, canonical: `${O}/blog`, alternates: alts } as PageInfo,
      [`${O}/blog/`]: { url: `${O}/blog/`, canonical: `${O}/blog/`, alternates: alts } as PageInfo,
      [`${O}/de/blog`]: { url: `${O}/de/blog`, canonical: `${O}/de/blog`, alternates: alts } as PageInfo,
    });
    assert.deepEqual(messages, []);
  });

  void it('two URLs for one hreflang on a page are still reported', () => {
    const messages = run({
      [`${O}/a`]: {
        url: `${O}/a`,
        alternates: [
          { hreflang: 'en', href: `${O}/a` },
          { hreflang: 'EN', href: `${O}/b` },
        ],
      } as PageInfo,
    });
    assert.ok(messages.includes('Multiple pages linked for the same hreflang on a single page'), messages.join('\n'));
  });

  void it('a language version that does not link back is still reported', () => {
    const messages = run({
      [`${O}/blog`]: { url: `${O}/blog`, alternates: alts } as PageInfo,
      [`${O}/de/blog`]: { url: `${O}/de/blog`, alternates: [{ hreflang: 'de', href: `${O}/de/blog` }] } as PageInfo,
    });
    assert.deepEqual(messages, ['Incomplete bidirectional hreflang links']);
  });
});

// ─── 9. Keyword cannibalisation ignores brand, tagline and language versions ──

void describe('keyword cannibalisation', () => {
  const titled = (title: string, over: Partial<PageInfo> = {}) => ({ status: 200, title, ...over }) as PageInfo;
  const P = 'https://www.plentific.com';
  const keywordFindings = (pages: Record<string, PageInfo>) =>
    KeywordCannibalisationAnalyzer.analyze(pages).issues.filter(
      (i) => i.message === 'Multiple pages target the same keyword in their titles',
    );

  void it('a tagline after the brand in every title is not a shared keyword', () => {
    const tagline = ' | Plentific - Property Maintenance Software';
    const issues = keywordFindings({
      [`${P}/repairs`]: titled(`Repairs management${tagline}`),
      [`${P}/compliance`]: titled(`Compliance tracking${tagline}`),
      [`${P}/planned-works`]: titled(`Planned works${tagline}`),
      [`${P}/contractors`]: titled(`Contractor portal${tagline}`),
    });
    assert.deepEqual(
      issues.map((i) => i.detail),
      [],
    );
    assert.equal(
      KeywordCannibalisationAnalyzer.stripTitleBoilerplate(
        `Repairs management${tagline}`,
        KeywordCannibalisationAnalyzer.detectTitleBoilerplate([
          `Repairs management${tagline}`,
          `Compliance tracking${tagline}`,
          `Planned works${tagline}`,
        ]),
      ),
      'Repairs management',
    );
  });

  void it('a two-word brand spelling the domain is the brand', () => {
    const kws = KeywordCannibalisationAnalyzer.extractKeywords('Crane hire | Acme Labs', new Set(['acmelabs']));
    assert.ok(!kws.includes('acme labs'), kws.join(', '));
    assert.ok(!kws.includes('acme'), kws.join(', '));
    assert.ok(kws.includes('crane hire'));
  });

  void it('language versions of one page count once; two different pages still conflict', () => {
    const A = 'https://www.acme.com';
    const langs = [
      { hreflang: 'en', href: `${A}/crane-hire-london` },
      { hreflang: 'de', href: `${A}/de/crane-hire-london` },
    ];
    const one = keywordFindings({
      [`${A}/crane-hire-london`]: titled('Heavy crane hire london', { alternates: langs }),
      [`${A}/de/crane-hire-london`]: titled('Heavy crane hire london', { alternates: langs }),
    });
    assert.deepEqual(one, []);
    const two = keywordFindings({
      [`${A}/crane-hire-london`]: titled('Heavy crane hire london'),
      [`${A}/crane-hire-london-2`]: titled('Heavy crane hire london today'),
    });
    assert.ok(two.length > 0);
    assert.equal(two[0].pages, 2);
  });
});

// ─── 6. One orphan finding, normalised lookup, links carried through redirects ─

void describe('orphan pages', () => {
  const H = 'https://h.test';
  const orphans = (pages: Record<string, PageInfo>, incoming: Record<string, string[]>) =>
    LinkDepthAnalyzer.analyze(pages, incoming, H)
      .issues.filter((i) => i.message === 'Orphan page (no internal links point to it)')
      .map((i) => (i.detail ?? '').match(/href="([^"]+)"/)?.[1]);

  void it('incoming links are found under the other trailing-slash form and through a redirect', () => {
    assert.equal(getIncomingLinkCount({ [`${H}/about`]: [`${H}/`] }, `${H}/about/`), 1);
    assert.equal(getIncomingLinkCount({ [`${H}/a`]: [`${H}/`], [`${H}/a/`]: [`${H}/`, `${H}/b`] }, `${H}/a`), 2);
    const pages = {
      [`${H}/`]: { url: `${H}/`, status: 200 },
      [`${H}/about/`]: { url: `${H}/about/`, status: 200 },
      [`${H}/old-team`]: { url: `${H}/old-team`, status: 301, redirectOnly: true, finalUrl: `${H}/team` },
      [`${H}/team`]: { url: `${H}/team`, status: 200 },
      [`${H}/gone`]: { url: `${H}/gone`, status: 404 },
      [`${H}/lonely`]: { url: `${H}/lonely`, status: 200 },
    } as unknown as Record<string, PageInfo>;
    const incoming = { [`${H}/about`]: [`${H}/`], [`${H}/old-team`]: [`${H}/`], [`${H}/`]: [`${H}/about/`] };
    assert.deepEqual(orphans(pages, incoming), [`${H}/lonely`]);
  });

  void it('the site-wide run no longer emits the second orphan finding', () => {
    const source = readFileSync(join(__dirname, '..', 'lib', 'orchestrators', 'audit-orchestrator.ts'), 'utf8');
    assert.ok(!source.includes('Some pages have no incoming links from other pages'));
  });
});

// ─── 10. Sitemap membership is the whole sitemap, not the crawl's selection ───

void describe('sitemap membership under --limit / page cap', () => {
  const S = 'https://m.test';
  void it('a page listed in the left-out part of the sitemap is not "missing from sitemap"', () => {
    const selection = { [`${S}/a`]: { loc: `${S}/a` } };
    const all = fullSitemapUrlList(undefined, [`${S}/a`, `${S}/b/`]);
    assert.deepEqual(fullSitemapUrlList(all, [`${S}/a`, `${S}/c`]), [`${S}/a`, `${S}/b/`, `${S}/c`]);
    const membership = withSitemapMembership(selection, all);
    const pages = {
      [`${S}/a`]: { url: `${S}/a`, indexability: { isIndexable: true } },
      [`${S}/b`]: { url: `${S}/b`, indexability: { isIndexable: true } },
    } as unknown as Record<string, PageInfo>;
    const withAll = IndexabilityValidator.validateIndexabilityCrawlability(pages, membership);
    assert.ok(!withAll.issues.some((i) => i.message === 'Indexable pages missing from sitemap'));
    const selectionOnly = IndexabilityValidator.validateIndexabilityCrawlability(pages, selection);
    const missing = selectionOnly.issues.find((i) => i.message === 'Indexable pages missing from sitemap');
    assert.equal(missing?.pages, 1);
    assert.equal(withSitemapMembership(selection, undefined), selection);
  });
});

// ─── 4. "Load More" needs a visible, in-place control next to a list ──────────

void describe('load-more control', () => {
  const real = { visible: true, navigatesAway: false, disclosure: false, listItems: 6, hiddenHrefs: [] };
  void it('a visible in-place control next to repeated items is load-more', () => {
    assert.equal(pickLoadMoreControl([real]), real);
  });
  void it('hidden controls, links to other pages, disclosure toggles and lone buttons are not', () => {
    assert.equal(pickLoadMoreControl([{ ...real, visible: false }]), null);
    assert.equal(pickLoadMoreControl([{ ...real, navigatesAway: true }]), null);
    assert.equal(pickLoadMoreControl([{ ...real, disclosure: true }]), null);
    assert.equal(pickLoadMoreControl([{ ...real, listItems: 1 }]), null);
  });
  void it('the first real control wins over an earlier accordion "Show more"', () => {
    const accordion = { ...real, disclosure: true, hiddenHrefs: ['/faq'] };
    assert.equal(pickLoadMoreControl([accordion, real]), real);
  });
});

// ─── 11. Soft 404: title and robots come from the served page ───────────────────

void describe('soft 404 signals in a real crawl', () => {
  const html =
    '<html><head><title>Page not found | Site</title><meta name="robots" content="noindex"></head><body><h1>Sorry</h1></body></html>';

  void it('reads the title and meta robots from the parsed page, not the still-empty page record', () => {
    assert.deepEqual(soft404HeadSignals(parse(html) as never, { url: 'https://s.test/x' } as PageInfo), {
      title: 'Page not found | Site',
      robots: 'noindex',
    });
  });

  void it('a fresh page record (as the crawler passes it) still gets the title and noindex signals', async () => {
    const chromePage = { evaluate: async (_fn: unknown, arg?: unknown) => (arg !== undefined ? false : 'Sorry.') };
    const r = await Soft404Analyzer.analyze(chromePage as never, parse(html) as never, 'https://s.test/x', {
      url: 'https://s.test/x',
      status: 200,
      contentQuality: { wordCount: 2 },
    } as unknown as PageInfo);
    assert.equal(r.soft404Data.isSoft404, true);
    assert.ok(r.soft404Data.signals.some((s) => s.startsWith('Title contains 404 indicator')));
    assert.ok(r.soft404Data.signals.includes('Page has noindex combined with error signals'));
  });

  void it('error blocks match whole class tokens, not hashes or form-error spans', () => {
    for (const t of ['error-404', 'page-404', 'error404', 'not-found', 'notfound', 'page-not-found', 'error-page'])
      assert.ok(ERROR_TOKEN.test(t), t);
    for (const t of ['css-1a404b', 'x404', 'error-message', 'not-found-icon', 'sc-404abc'])
      assert.ok(!ERROR_TOKEN.test(t), t);
  });
});
