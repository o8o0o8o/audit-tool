/**
 * Report accuracy: the numbers the HTML report, the Phase 2 report and the
 * audit model show agree with the scoring formula and with each other, and the
 * same problem is not listed twice.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ScoreCalculator, scoredPageCount } from '../lib/scoring/score-calculator';
import { getScoringRules } from '../lib/scoring/scoring-rules';
import type { AnalysisDetail, PageInfo, ReportSectionData } from '../lib/types';
import { computePageCounts, pageCountsLine, sitemapUrlsLoaded } from '../lib/utils/page-counts';
import { getConfigInfo } from '../lib/reports/sections';
import { countLabel } from '../lib/phase2/finding-reach';
import { DEFAULT_CSS } from '../lib/reports/pdf-renderer';
import { isNextjsAudit } from '../lib/scoring/nextjs-recommendations';
import { auditedHost, siteNextjsFingerprints } from '../lib/phase2/nextjs-fingerprint';
import { consolidateFindings, consolidateFindingsTraced } from '../lib/phase2/consolidate';
import { AGENTIC_SHOWN_APART, getIssueTableCounts, noUiIssuesHtml } from '../lib/reports/sections/issues-detail';
import { buildAuditModel } from '../lib/model/build/build-audit-model';
import { writeFixtureRun } from './platform/helpers';
import { NO_UI_ISSUES_NOTE, buildReportMarkdown, leadingSentences, reportScoring } from '../lib/phase2/phase2-runner';
import type { AuditArtifacts, IssueDetail } from '../lib/phase2/types';

/** Phase 2 artifacts with no pages on disk: page counts come from the manifest counters. */
function artifactsWith(
  details: Record<string, IssueDetail>,
  categoryScores: Record<string, number>,
  pages = 10,
): AuditArtifacts {
  return {
    runDir: '/nonexistent/report-accuracy',
    manifest: {
      version: 1,
      format: 'multi',
      domain: 'e.com',
      created: '2026-01-01T00:00:00.000Z',
      progress: { processedPages: [], totalWithoutError: pages, totalWithError: 0, byError: {}, attempts: {} },
      files: { metadata: '', analysis: '', incomingLinks: '', pageBatches: [] },
      evidence: null,
    },
    analysis: {
      overall: Object.keys(details),
      details,
      bySeverity: {},
      summary: {
        totalIssues: 0,
        criticalCount: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        categoryScores,
        overallScore: 50,
        passRate: 100,
        quickWins: [],
      },
    },
    metadata: {},
    repoAnalysis: null,
  };
}

/** The header line of a finding block in the Phase 2 markdown. */
function findingHeader(md: string, title: string): string {
  const at = md.indexOf(`### ${title}`);
  assert.ok(at >= 0, `finding ${title} rendered`);
  return md.slice(at).split('\n')[2] ?? '';
}

const page = (url: string, extra: Partial<PageInfo> = {}): [string, PageInfo] => [
  url,
  { url, status: 200, ...extra } as PageInfo,
];

const NO_SEVERITY = { critical: [], high: [], medium: [], low: [] };

void describe('SEO and Technical shares are taken over real pages', () => {
  const pages = Object.fromEntries([
    page('https://e.com/a'),
    page('https://e.com/b'),
    page('https://e.com/c', { status: 404 }),
    page('https://e.com/old', { status: 301, redirectOnly: true } as Partial<PageInfo>),
    page('https://e.com/doc.pdf', { nonHtml: true } as Partial<PageInfo>),
  ]);

  void it('leaves redirect stubs and non-HTML files out, keeps error pages', () => {
    assert.equal(scoredPageCount(pages), 3);
    assert.equal(scoredPageCount({}), 1);
  });

  void it('a finding on every loaded page halves the score, whatever stubs the crawl stored', () => {
    const details: Record<string, AnalysisDetail> = {
      'Missing canonical URL': {
        severity: 'critical',
        count: 3,
        examples: ['https://e.com/a', 'https://e.com/b', 'https://e.com/c'],
      } as AnalysisDetail,
    };
    const scores = ScoreCalculator.calculateCategoryScores({ bySeverity: NO_SEVERITY, details }, pages);
    assert.equal(scores.seo, 50);
  });

  void it('the methodology says what a crawled page is', () => {
    const seo = getScoringRules().categories.find((c) => c.key === 'seo');
    assert.match(seo?.method ?? '', /redirects and non-HTML files .* are not counted/);
  });
});

// ─── One problem, one finding ────────────────────────────────────────────────

const d = (severity: string, count: number, examples: string[] = []) => ({ severity, count, examples });
const u = (p: string) => `<a href="https://e.com${p}">https://e.com${p}</a>`;

void describe('the same problem reported by several checks is listed once', () => {
  void it('form labels: the agentic finding is kept and names every page the others found', () => {
    const out = consolidateFindings({
      'Form inputs without a label': d('high', 1, [`${u('/a')} 2 inputs`]),
      'Form inputs missing labels': d('high', 2, [`${u('/a')} has 2 inputs`, `${u('/b')} has 1 input`]),
      'Accessibility (axe): Form elements must have labels': d('medium', 1, [`${u('/c')}: 1 element`]),
      'Form inputs across the site are missing labels': d('high', 1, ['3 form input(s) across 2 pages lack labels']),
      'Page has form accessibility issues': d('medium', 2, [`${u('/a')} — inputs`, `${u('/b')} — inputs`]),
    });
    assert.deepEqual(Object.keys(out), ['Form inputs without a label']);
    const kept = out['Form inputs without a label'];
    assert.equal(kept.count, 3);
    assert.equal(kept.examples.length, 3, 'one example per page, no site-wide prose');
  });

  void it('form labels without the agentic check: the per-page finding is kept', () => {
    const out = consolidateFindings({
      'Form inputs missing labels': d('high', 2),
      'Accessibility (axe): Form elements must have labels': d('medium', 1),
    });
    assert.deepEqual(Object.keys(out), ['Form inputs missing labels']);
  });

  void it('accessible names: agentic, empty anchors and axe rules fold into one', () => {
    const out = consolidateFindings({
      'Interactive elements without an accessible name': d('high', 1, [u('/a')]),
      'Accessibility (axe): Buttons must have discernible text': d('high', 1, [u('/b')]),
      'Accessibility (axe): Links must have discernible text': d('medium', 1, [u('/a')]),
      'Empty anchor text': d('medium', 1, [u('/c')]),
      'Links with empty anchor text': d('medium', 1, [u('/c')]),
      'Some pages have links without any text': d('medium', 4, [u('/c')]),
      'Canonical URL missing': d('high', 1, [u('/z')]),
    });
    assert.deepEqual(Object.keys(out).sort(), [
      'Canonical URL missing',
      'Interactive elements without an accessible name',
    ]);
    assert.equal(out['Interactive elements without an accessible name'].count, 4);
  });

  void it('orphans, duplicate titles and duplicate descriptions fold into one each', () => {
    const out = consolidateFindings({
      'Some pages have no incoming links from other pages': d('medium', 3),
      'Orphan page (no internal links point to it)': d('high', 3),
      'Some pages have identical titles': d('high', 4),
      'Duplicate page titles found': d('high', 4),
      'Some pages have identical descriptions': d('medium', 2),
      'Duplicate meta descriptions found': d('medium', 2),
    });
    assert.deepEqual(Object.keys(out).sort(), [
      'Duplicate meta descriptions found',
      'Duplicate page titles found',
      'Orphan page (no internal links point to it)',
    ]);
  });

  void it('unused code and Shadow DOM fold into one each, counting the pages of both', () => {
    const out = consolidateFindings({
      'High percentage of unused JavaScript': d('medium', 2, [`${u('/a')} 70%`, `${u('/b')} 65%`]),
      'High percentage of unused CSS': d('medium', 1, [`${u('/c')} 80%`]),
      'Large amount of unused code': d('medium', 1, [`${u('/a')} 400 KB`]),
      'Most content in Shadow DOM': d('high', 1, [u('/x')]),
      'Heading content in Shadow DOM': d('high', 1, [u('/x')]),
      'Links inside Shadow DOM': d('high', 1, [u('/y')]),
    });
    assert.deepEqual(Object.keys(out).sort(), ['Heading content in Shadow DOM', 'Large amount of unused code']);
    assert.equal(out['Large amount of unused code'].count, 3);
    assert.equal(out['Heading content in Shadow DOM'].count, 2);
  });

  void it('a group still folds when one of its members is not emitted', () => {
    const out = consolidateFindings({
      'High percentage of unused CSS': d('medium', 1, [u('/c')]),
      'High percentage of unused JavaScript': d('medium', 1, [u('/d')]),
    });
    assert.deepEqual(Object.keys(out), ['High percentage of unused JavaScript']);
    assert.equal(Object.values(out)[0].count, 2);
  });

  void it('the site-wide consent finding raises the cookie finding to HIGH at most', () => {
    const out = consolidateFindings({
      'Multiple tracking cookies set before consent': d('medium', 3),
      'Inconsistent cookie consent implementation': d('critical', 1),
    });
    assert.equal(out['Multiple tracking cookies set before consent'].severity, 'high');
  });

  void it('reports which raw findings each kept entry stands for', () => {
    const { sources } = consolidateFindingsTraced({
      'Empty anchor text': d('medium', 1),
      'Links with empty anchor text': d('medium', 1),
      'Missing canonical URL': d('high', 1),
    });
    assert.deepEqual(sources['Empty anchor text'], ['Empty anchor text', 'Links with empty anchor text']);
    assert.deepEqual(sources['Missing canonical URL'], ['Missing canonical URL']);
  });
});

void describe('the HTML report and the model consolidate like Phase 2', () => {
  const findings = {
    'Form inputs missing labels': d('high', 2, [`${u('/a')} has 2 inputs`, `${u('/b')} has 1 input`]),
    'Form inputs without a label': d('high', 2, [`${u('/a')} 2 inputs`, `${u('/b')} 1 input`]),
    'Orphan page (no internal links point to it)': d('high', 1, [u('/x')]),
    'Some pages have no incoming links from other pages': d('medium', 1, [u('/x')]),
  };

  void it('the Issues table lists each problem once and leaves agentic findings to their block', () => {
    const jsonData = { analysis: { details: findings } } as Record<string, unknown>;
    assert.equal(getIssueTableCounts(jsonData).total, 2, 'agentic finding kept in the table when no block renders');
    jsonData[AGENTIC_SHOWN_APART] = true;
    assert.equal(getIssueTableCounts(jsonData).total, 1);
  });

  void it('the model lists each problem once', () => {
    const run = writeFixtureRun({ findings });
    try {
      const doc = buildAuditModel({ runDir: run.runDir, auditId: '00000000-0000-4000-8000-000000000001' });
      const titles = doc.findings.map((f) => f.title).sort();
      assert.deepEqual(titles, ['Form inputs without a label', 'Orphan page (no internal links point to it)']);
    } finally {
      run.cleanup();
    }
  });
});

// ─── Score-impact figures re-run the formula ─────────────────────────────────

const every = (n: number) => Array.from({ length: n }, (_, i) => `https://e.com/p${i}`);

void describe('Phase 2 score chips and projections come from the scoring formula', () => {
  const details: Record<string, IssueDetail> = {
    'Missing canonical URL': { severity: 'critical', count: 10, examples: every(10) },
    'Missing meta description': { severity: 'medium', count: 10, examples: every(10) },
    'Render-blocking resources': { severity: 'high', count: 10, examples: every(10) },
  };

  void it('a CRITICAL on every page is worth the 50 points it costs; a warning gets no chip', () => {
    const md = buildReportMarkdown(artifactsWith(details, { seo: 50, performance: 40 }));
    assert.match(findingHeader(md, 'Missing canonical URL'), /\+50 pts to SEO/);
    assert.doesNotMatch(findingHeader(md, 'Missing meta description'), /pts? to/);
    assert.match(md, /## SEO Audit {2}— {2}SEO 50\/100 → 100/);
  });

  void it('Performance findings get no chip and no projection', () => {
    const md = buildReportMarkdown(artifactsWith(details, { seo: 50, performance: 40 }));
    assert.doesNotMatch(findingHeader(md, 'Render-blocking resources'), /pts? to/);
    assert.match(md, /Performance 40\/100\n/);
  });

  void it('a finding dropped by verification no longer lowers the score the report shows', () => {
    const md = buildReportMarkdown(
      artifactsWith(details, { seo: 50, performance: 40 }),
      {},
      [],
      new Set(['Missing canonical URL']),
    );
    assert.match(md, /## SEO Audit {2}— {2}SEO 100\/100\n/);
  });

  void it('a checks filter rescores SEO and Technical like the HTML report does', () => {
    const raw: Record<string, IssueDetail> = {
      'Missing canonical URL': { severity: 'critical', count: 10, examples: every(10) },
      'Critical JavaScript errors detected': { severity: 'high', count: 5, examples: every(5) },
    };
    const artifacts = artifactsWith(raw, { seo: 50, technical: 38, performance: 40 });
    const { categoryScores } = reportScoring(artifacts, new Set(), ['seo']);
    const html = ScoreCalculator.calculateCategoryScores(
      { bySeverity: NO_SEVERITY, details: { 'Missing canonical URL': raw['Missing canonical URL'] as AnalysisDetail } },
      Object.fromEntries(every(10).map((url) => page(url))),
    );
    assert.equal(categoryScores?.seo, html.seo);
    assert.equal(categoryScores?.technical, 100);
    assert.equal(categoryScores?.performance, 40, 'per-page measurements keep their saved value');
  });
});

// ─── Fix texts are cut at sentence ends ──────────────────────────────────────

void describe('Quick Wins and Long-term fix texts keep whole sentences', () => {
  void it('never cuts inside a version number, a file name or an abbreviation', () => {
    assert.equal(
      leadingSentences('Disable TLS 1.0 and 1.1 on the server. Then test with SSL Labs.', 1),
      'Disable TLS 1.0 and 1.1 on the server.',
    );
    assert.equal(
      leadingSentences('Add a consent banner (e.g. Cookiebot. Or OneTrust). Block trackers until consent.', 1),
      'Add a consent banner (e.g. Cookiebot. Or OneTrust).',
    );
    assert.equal(
      leadingSentences('Add a consent banner, e.g. Cookiebot or OneTrust. Block trackers.', 1),
      'Add a consent banner, e.g. Cookiebot or OneTrust.',
    );
    assert.equal(
      leadingSentences('Set redirects in a single next.config.js file. Avoid middleware.', 1),
      'Set redirects in a single next.config.js file.',
    );
    assert.equal(leadingSentences('Do not publish .env files. Remove them now.', 1), 'Do not publish .env files.');
    assert.equal(leadingSentences('One. Two. Three.', 2), 'One. Two.');
  });

  void it('ends with one full stop, never two', () => {
    assert.equal(leadingSentences('Compress images', 1), 'Compress images.');
    assert.equal(leadingSentences('Compress images.', 1), 'Compress images.');
    assert.equal(leadingSentences('Use `next/image`', 2), 'Use `next/image`.');
  });

  void it('every catalog fix gives a clean lead', () => {
    for (const [title, rec] of Object.entries(ScoreCalculator.getFixRecommendations())) {
      if (!rec.fix) continue;
      const flat = rec.fix.replace(/\s+/g, ' ').trim();
      for (const n of [1, 2]) {
        const lead = leadingSentences(rec.fix, n);
        assert.doesNotMatch(lead, /\.\.$/, title);
        const body = lead.replace(/\.$/, '');
        assert.ok(flat.startsWith(body), `${title}: ${lead}`);
        // The cut falls on a sentence end: what follows is the next sentence or nothing.
        assert.match(flat.slice(body.length), /^(?:[.!?]?\s+[A-Z]|[.!?]?$)/, `${title}: cut mid-sentence: ${lead}`);
        assert.doesNotMatch(lead, /\b(?:e\.g|i\.e)\.$/, `${title}: cut after an abbreviation: ${lead}`);
      }
    }
  });
});

// ─── One set of page counts ──────────────────────────────────────────────────

void describe('every report counts pages the same way', () => {
  const records = {
    'https://e.com/a': { url: 'https://e.com/a', status: 200, foundIn: 'sitemap' },
    'https://e.com/b': { url: 'https://e.com/b', status: 404, foundIn: 'sitemap' },
    'https://e.com/old': { url: 'https://e.com/old', status: 301, redirectOnly: true, foundIn: 'sitemap' },
    'https://e.com/doc.pdf': { url: 'https://e.com/doc.pdf', status: 200, nonHtml: true },
  } as unknown as Record<string, PageInfo>;
  const byError = { timeout: ['https://e.com/slow'] };

  void it('one line names loaded pages, errors and redirects/files', () => {
    const counts = computePageCounts(records, byError);
    assert.deepEqual(counts, { crawled: 2, successful: 1, withErrors: 1, failedToLoad: 1, redirectsOrFiles: 2 });
    assert.equal(pageCountsLine(counts), '1 page loaded, 2 with errors, 2 redirects/files');
    assert.equal(
      pageCountsLine({ crawled: 3, successful: 3, withErrors: 0, failedToLoad: 0, redirectsOrFiles: 0 }),
      '3 pages loaded',
    );
  });

  void it('Phase 2 cover and run facts use that line', () => {
    const md = buildReportMarkdown(artifactsWith({}, { seo: 100 }, 7));
    assert.match(md, /\*\*Pages:\*\* 7 pages loaded {2}/);
    assert.match(md, /- \*\*Pages:\*\* 7 pages loaded\n/);
    assert.doesNotMatch(md, /Pages crawled:/);
  });

  void it('a sitemap URL counts as loaded only with a 200 page record', () => {
    const urls = { 'https://e.com/a': {}, 'https://e.com/b': {}, 'https://e.com/old': {} };
    assert.equal(sitemapUrlsLoaded(urls, records), 1);
    assert.equal(sitemapUrlsLoaded({}, records), 1, 'falls back to pages found in the sitemap');
    const html = getConfigInfo({
      jsonData: { sitemaps: { total: 3, urls } },
      pages: Object.values(records),
      pageData: { pages: records, byError } as unknown as ReportSectionData['pageData'],
    });
    assert.doesNotMatch(html, /Every sitemap URL loaded/);
    assert.match(html, /Sitemap URLs not loaded:<\/span> 2/);
    assert.match(html, /1 page loaded, 2 with errors, 2 redirects\/files/);
  });
});

void describe('a count of pages reads as pages', () => {
  void it('tells pages from occurrences', () => {
    assert.equal(countLabel({ count: 80, examples: ['80 page(s) are listed in sitemap but noindex'] }), '80 pages');
    assert.equal(countLabel({ count: 2, examples: [u('/a'), u('/b')] }), '2 pages');
    assert.equal(countLabel({ count: 1, examples: [u('/a')] }), '1 page');
    assert.equal(countLabel({ count: 12, examples: [u('/a'), u('/a')], truncated: false }), '12 occurrences');
    assert.equal(countLabel({ count: 1568, examples: [u('/a')], truncated: true }), '1568 occurrences');
    assert.equal(
      countLabel({ count: 300, examples: [u('/a')], siteWide: { pages: 300, totalPages: 400 } }),
      '300 pages',
    );
  });

  void it('Phase 2 summary lists say pages for a site-wide finding about N pages', () => {
    const md = buildReportMarkdown(
      artifactsWith(
        {
          'Pages in sitemap are marked noindex': {
            severity: 'critical',
            count: 80,
            examples: ['80 page(s) are listed in sitemap but have noindex directive'],
          },
        },
        { seo: 50 },
        100,
      ),
    );
    assert.match(md, /Pages in sitemap are marked noindex \*\(80 pages\)\*/);
  });
});

void describe('CRITICAL has its own colour in the Phase 2 HTML and PDF', () => {
  void it('renders critical with the sev-critical class, styled apart from high', () => {
    const md = buildReportMarkdown(
      artifactsWith({ 'Missing canonical URL': { severity: 'critical', count: 2, examples: every(2) } }, { seo: 50 }),
    );
    assert.match(md, /<span class="sev-critical">CRITICAL<\/span>/);
    assert.doesNotMatch(md, /class="sev-high">CRITICAL/);
    assert.match(DEFAULT_CSS, /\.sev-critical \{[^}]*background: var\(--critical\)/);
    assert.match(DEFAULT_CSS, /--critical: #[0-9a-f]{6}/);
  });
});

void describe('Next.js advice needs the audited site to be Next.js', () => {
  void it('ignores /_next/ URLs and __NEXT_DATA__ from other hosts', () => {
    const embed = [
      'GET https://widget.vendor.io/_next/static/chunk.js 200',
      '__NEXT_DATA__ in https://widget.vendor.io/embed',
    ];
    assert.equal(isNextjsAudit(null, siteNextjsFingerprints(embed, 'e.com')), false);
    const own = ['GET https://www.e.com/_next/static/chunk.js 200'];
    assert.equal(isNextjsAudit(null, siteNextjsFingerprints(own, 'e.com')), true);
    assert.equal(isNextjsAudit(null, siteNextjsFingerprints(['__NEXT_DATA__ on https://e.com/a'], 'e.com')), true);
  });

  void it('finds the audited host from the page URLs', () => {
    assert.equal(auditedHost(['https://e.com/a', 'https://e.com/b', 'https://cdn.x/c']), 'e.com');
  });

  void it('the Phase 2 report gives no Next.js advice for a third-party Next.js embed', () => {
    const report = (example: string) => {
      const artifacts = artifactsWith(
        { 'Pages have image files larger than recommended': { severity: 'high', count: 1, examples: [example] } },
        { performance: 50 },
      );
      artifacts.manifest.domain = 'e.com';
      return buildReportMarkdown(artifacts);
    };
    assert.doesNotMatch(report('https://e.com/a uses https://widget.vendor.io/_next/static/a.js'), /next\/image/);
    assert.match(report('https://e.com/a uses https://e.com/_next/static/a.js'), /next\/image/);
  });
});

void describe('client-facing notes name no command-line flags', () => {
  void it('the no-UI-issues note lists the layout checks and click probes, without --visual', () => {
    for (const text of [NO_UI_ISSUES_NOTE, noUiIssuesHtml({ visual: true })]) {
      assert.doesNotMatch(text, /--[a-z]/);
      assert.match(text, /overlapping text/);
      assert.match(text, /did not respond when clicked/);
    }
  });

  void it('the run facts say evidence was not captured in plain words', () => {
    const md = buildReportMarkdown(artifactsWith({}, { seo: 100 }));
    assert.match(md, /Representative-page evidence:\*\* not captured for this run/);
    assert.doesNotMatch(md, /--no-evidence/);
  });
});
