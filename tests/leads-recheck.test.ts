import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  keepGateRun,
  readGateRun,
  recheckVerdict,
  sameFact,
  writeLeadFile,
  type LeadFile,
} from '../lib/leads/lead-file';
import { TEASER_LOCKED_STAGES, teaserLocked } from '../lib/leads/stages';
import { teaserHighlights } from '../lib/leads/teaser';
import type { Highlight } from '../lib/leads/truth-gate';

const h = (type: Highlight['type'], rootCause: string, fact: string, url: string, target?: string): Highlight => ({
  type,
  rootCause,
  angle: 'x',
  fact,
  url,
  evidence: {
    ...(target ? { target } : {}),
    methods: ['http-get'],
    control: { homepage: 200, randomMissing: 404 },
    checkedAt: '2026-11-20T10:00:00Z',
  },
  gate: 'pass',
  weight: 'heavy',
});

const NAV = h(
  'dead-nav-link',
  'dead-navigation-links',
  'The "Pricing" link in the header returns 404 on all 23 pages scanned',
  'https://example.com/',
  'https://example.com/pricing',
);
const IMG = h(
  'broken-image',
  'broken-images',
  'An image on /about does not load (404)',
  'https://example.com/about',
  'https://example.com/a.jpg',
);
const EOL = h(
  'end-of-life',
  'end-of-life:drupal',
  'The site runs on Drupal 7, which stopped receiving fixes on 2025-01-05',
  'https://endoflife.date/drupal',
);

const after = (highlights: Highlight[], extra: Partial<LeadFile> = {}) => ({
  highlights,
  teaserReady: true,
  disclosure: [] as LeadFile['disclosure'],
  ...extra,
});

void describe('same-day re-check of an approved teaser', () => {
  const FRESH = new Set(['end-of-life', 'poor-vitals']);

  void it('passes only when every shown fact is confirmed again and the new run is teaser-ready', () => {
    const shown = [NAV, IMG, EOL];
    assert.equal(recheckVerdict(shown, after([EOL, NAV, IMG]), FRESH).pass, true);

    assert.equal(recheckVerdict(shown, after([NAV, IMG, EOL], { teaserReady: false }), FRESH).pass, false);
    assert.equal(
      recheckVerdict(shown, after([NAV, IMG, EOL], { disclosure: [{ check: 'js-secrets', note: 'x' }] }), FRESH).pass,
      false,
    );
    assert.equal(recheckVerdict(shown, null, FRESH).pass, false);
  });

  void it('the same link with other wording is not the approved fact: the teaser would send stale words', () => {
    const shown = [NAV, IMG, EOL];
    const fewerPages = { ...NAV, fact: NAV.fact.replace('all 23 pages', '20 of 23 pages') };
    const v = recheckVerdict(shown, after([fewerPages, IMG, EOL]), FRESH);
    assert.equal(v.pass, false);
    assert.match(v.reasons[0], /^changed: .*all 23 pages.* → .*20 of 23 pages/);
  });

  void it('facts read from stored data pass only when that data was fetched again', () => {
    const vitals = h(
      'poor-vitals',
      'real-user-performance',
      'For real visitors on phones the main content takes 5.2 s to appear at the 75th percentile (Google rates anything above 4.0 s as poor)',
      'https://pagespeed.web.dev/analysis?url=https%3A%2F%2Fexample.com&form_factor=mobile',
    );
    const shown = [NAV, vitals, EOL];
    const same = after([NAV, vitals, EOL]);
    const stale = recheckVerdict(shown, same);
    assert.equal(stale.pass, false);
    assert.deepEqual(
      stale.unconfirmed.map((x) => x.type),
      ['poor-vitals', 'end-of-life'],
    );
    assert.match(stale.reasons[0], /could not be fetched again/);
    assert.equal(recheckVerdict(shown, same, new Set(['poor-vitals'])).pass, false);
    assert.equal(recheckVerdict(shown, same, FRESH).pass, true);
  });

  void it('a generic root cause with another link, image or version is not a confirmation', () => {
    const shown = [NAV, IMG, EOL];
    const otherLink = h(
      'dead-nav-link',
      'dead-navigation-links',
      'The "Blog" link in the header returns 404 on all 23 pages scanned',
      'https://example.com/',
      'https://example.com/blog',
    );
    const v = recheckVerdict(shown, after([otherLink, IMG, EOL]), FRESH);
    assert.equal(v.pass, false);
    assert.deepEqual(
      v.unconfirmed.map((x) => x.fact),
      [NAV.fact],
    );
    assert.match(v.reasons[0], /The "Pricing" link/);

    const otherVersion = { ...EOL, fact: 'The site runs on Drupal 8, which stopped receiving fixes on 2021-11-02' };
    assert.equal(sameFact(EOL, otherVersion), false);
    assert.equal(recheckVerdict(shown, after([NAV, IMG, otherVersion]), FRESH).pass, false);
  });

  void it('the random address a control asks for does not make a fact differ', () => {
    const a = h('missing-page-status', 'missing-page-status', 'https://x.example/lead-check-abc123 answers 200', 'u');
    const b = { ...a, fact: 'https://x.example/lead-check-zz9 answers 200' };
    assert.equal(sameFact(a, b), true);
  });

  void it('teasers of approved and later rows are locked', () => {
    for (const stage of TEASER_LOCKED_STAGES) assert.equal(teaserLocked(stage), true, stage);
    for (const stage of ['scanned', 'teaser_ready', 'no_teaser', 'rejected'] as const) {
      assert.equal(teaserLocked(stage), false, stage);
    }
  });

  void it('the approved gate run stays readable by its stamp after later runs replace lead.json', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-recheck-'));
    const lead = (checkedAt: string, highlights: Highlight[]): LeadFile =>
      ({
        domain: 'example.com',
        company: 'Example',
        runDir,
        runKind: 'lead',
        scannedAt: null,
        checkedAt,
        pagesScanned: 23,
        requestsSent: { scan: null, gate: 0 },
        stack: null,
        fitScore: null,
        control: { homepage: 200, randomMissing: 404, blocked: false, statusUnreliable: false, note: null },
        highlights,
        causes: highlights.map((x) => x.rootCause),
        teaserReady: true,
        candidatesDropped: [],
        disclosure: [],
      }) as LeadFile;
    const approved = lead('2026-11-20T10:00:00.000Z', [NAV, IMG, EOL]);
    writeLeadFile(approved);
    const stamp = keepGateRun(approved);
    writeLeadFile(lead('2026-11-21T10:00:00.000Z', [EOL, IMG]));
    const kept = readGateRun(runDir, stamp);
    assert.deepEqual(
      teaserHighlights(kept!).map((x) => x.fact),
      [NAV.fact, IMG.fact, EOL.fact],
    );
    assert.equal(readGateRun(runDir, '../../etc/passwd'), null);
    for (const dir of [path.join(runDir, 'lead'), path.join(runDir, 'lead', 'gate-runs')]) {
      assert.equal(
        fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
        false,
        'written through a temp file, none left',
      );
    }
  });
});
