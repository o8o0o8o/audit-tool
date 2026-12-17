import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  gateRunStamp,
  keepGateRun,
  readGateRun,
  readLeadFile,
  confirmsFact,
  recheckVerdict,
  sameFact,
  vitalsMetric,
  writeLeadFile,
  type LeadFile,
} from '../lib/leads/lead-file';
import { publishGateRun } from '../lib/leads/publish';
import type { ApiProspectStore } from '../lib/leads/prospect-store';
import {
  MAX_INCONCLUSIVE_GATES,
  TEASER_LOCKED_STAGES,
  abandonValues,
  canMove,
  inconclusiveGateValues,
  teaserLocked,
} from '../lib/leads/stages';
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

const CONTROL_OK: LeadFile['control'] = {
  homepage: 200,
  randomMissing: 404,
  blocked: false,
  statusUnreliable: false,
  note: null,
};

const after = (highlights: Highlight[], extra: Partial<LeadFile> = {}) => ({
  highlights,
  teaserReady: true,
  disclosure: [] as LeadFile['disclosure'],
  control: CONTROL_OK,
  candidatesDropped: [] as LeadFile['candidatesDropped'],
  ...extra,
});

const speed = (seconds: number) =>
  h(
    'poor-vitals',
    'real-user-performance',
    `For real visitors on phones the main content takes ${seconds.toFixed(1)} s to appear at the 75th percentile (Google rates anything above 4.0 s as poor)`,
    'https://pagespeed.web.dev/analysis?url=https%3A%2F%2Fexample.com&form_factor=mobile',
  );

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

  void it('facts read from stored data are not checked unless that data was fetched again', () => {
    const shown = [NAV, speed(5.2), EOL];
    const same = after([NAV, speed(5.2), EOL]);
    const stale = recheckVerdict(shown, same);
    assert.equal(stale.outcome, 'not-checked');
    assert.deepEqual(
      stale.unconfirmed.map((x) => x.type),
      ['poor-vitals', 'end-of-life'],
    );
    assert.match(stale.reasons[0], /could not be fetched again/);
    assert.equal(recheckVerdict(shown, same, new Set(['poor-vitals'])).outcome, 'not-checked');
    assert.equal(recheckVerdict(shown, same, FRESH).pass, true);
  });

  void it("a speed fact that is still poor with another figure is confirmed and sent with today's figure", () => {
    const shown = [NAV, speed(5.2), EOL];
    const v = recheckVerdict(shown, after([NAV, speed(4.9), EOL]), FRESH);
    assert.equal(v.outcome, 'confirmed');
    assert.match(v.send[1]!.fact, /takes 4\.9 s/);
    assert.equal(v.send[0], NAV, 'other facts are sent as approved');
    assert.equal(vitalsMetric(speed(4.9)), 'LCP');
  });

  void it('a speed fact that is no longer poor sends the row back to review', () => {
    const shown = [NAV, speed(5.2), EOL];
    const v = recheckVerdict(
      shown,
      after([NAV, EOL], {
        candidatesDropped: [
          {
            type: 'poor-vitals',
            reason: 'not-well-inside-poor-band',
            rootCause: 'real-user-performance',
            detail: 'LCP p75 3100 (PHONE)',
          },
        ],
      }),
      FRESH,
    );
    assert.equal(v.outcome, 'changed');
    assert.match(v.reasons[0], /no longer found: .*5\.2 s/);
    // Another metric does not stand in for the approved one.
    const inp = h(
      'poor-vitals',
      'real-user-performance',
      'For real visitors on phones the site takes 640 ms to respond to a tap at the 75th percentile (Google rates anything above 500 ms as poor)',
      speed(5.2).url,
    );
    assert.equal(confirmsFact(speed(5.2), inp), false);
  });

  void it('a fact the gate could not look at is not evidence: no verdict, the row stays approved', () => {
    const shown = [NAV, IMG, EOL];
    const blockedDrop = recheckVerdict(
      shown,
      after([IMG, EOL], {
        teaserReady: false,
        candidatesDropped: [
          { type: 'dead-nav-link', reason: 'blocked', rootCause: 'dead-navigation-links', detail: 'GET saw 403' },
        ],
      }),
      FRESH,
    );
    assert.equal(blockedDrop.outcome, 'not-checked');
    assert.match(blockedDrop.reasons[0], /could not be checked \(blocked\)/);
    const controlFailed = recheckVerdict(
      shown,
      after([EOL], {
        teaserReady: false,
        control: { ...CONTROL_OK, blocked: true, note: 'homepage answered 403' },
      }),
      FRESH,
    );
    assert.equal(controlFailed.outcome, 'not-checked');
    assert.equal(recheckVerdict(shown, null, FRESH).outcome, 'not-checked');
    // Observed: the second method saw the link working again.
    const fixed = recheckVerdict(
      shown,
      after([IMG, EOL], {
        candidatesDropped: [
          { type: 'dead-nav-link', reason: 'second-method-disagrees', rootCause: 'dead-navigation-links' },
        ],
      }),
      FRESH,
    );
    assert.equal(fixed.outcome, 'changed');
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

  void it('the approved gate run stays readable by its stamp after later runs replace lead.json', async () => {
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

    // A run that could not look is kept, marked, under gate-runs/ only: lead.json stays the last
    // conclusive run, and it is never sent to the platform.
    const blocked = { ...lead('2026-11-22T10:00:00.000Z', []), inconclusive: 'the site could not be read' };
    const keptAt = writeLeadFile(blocked);
    assert.match(keptAt, /gate-runs/);
    assert.equal(readLeadFile(runDir)?.checkedAt, '2026-11-21T10:00:00.000Z');
    assert.equal(readGateRun(runDir, gateRunStamp(blocked.checkedAt))?.inconclusive, 'the site could not be read');
    let called = false;
    const api = {
      call: async () => ((called = true), { gate_run_id: 1, duplicate: false }),
    } as unknown as ApiProspectStore;
    assert.equal((await publishGateRun(api, 'a1', blocked)).skipped, true);
    assert.equal(called, false);
    for (const dir of [path.join(runDir, 'lead'), path.join(runDir, 'lead', 'gate-runs')]) {
      assert.equal(
        fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
        false,
        'written through a temp file, none left',
      );
    }
  });
});

void describe('gate runs that could not read the site', () => {
  const now = new Date('2026-12-10T10:00:00.000Z');

  void it('are counted, and after two a scanned row is set aside as unreadable', () => {
    const row = { website: 'x.example', stage: 'scanned' };
    const first = inconclusiveGateValues(row, 'the site could not be read (403)', { disclosure: false, now });
    assert.deepEqual(first, { gate_attempts: '1', gate_note: 'the site could not be read (403)' });
    const second = inconclusiveGateValues({ ...row, ...first }, 'again', { disclosure: false, now });
    assert.equal(MAX_INCONCLUSIVE_GATES, 2);
    assert.equal(second.gate_attempts, '2');
    assert.equal(second.stage, 'unreadable');
    assert.equal(canMove('scanned', 'unreadable'), true);
    // An approved or teaser_ready row is never moved by it.
    assert.equal(
      inconclusiveGateValues({ ...row, stage: 'approved', gate_attempts: '5' }, 'x', { disclosure: false, now }).stage,
      undefined,
    );
    assert.equal(
      inconclusiveGateValues({ ...row, stage: 'teaser_ready', gate_attempts: '5' }, 'x', { disclosure: false, now })
        .stage,
      undefined,
    );
  });

  void it('still record a disclosure the scan data shows', () => {
    const values = inconclusiveGateValues({ website: 'x.example', stage: 'scanned' }, 'blocked', {
      disclosure: true,
      now,
    });
    assert.equal(values.disclosed, 'pending');
    const already = inconclusiveGateValues(
      { website: 'x.example', stage: 'scanned', disclosed: '2026-12-01' },
      'blocked',
      {
        disclosure: true,
        now,
      },
    );
    assert.equal(already.disclosed, undefined);
  });
});

void describe('abandoning an approved teaser that cannot be rechecked', () => {
  void it('moves it back to review or sets it aside, clearing the approved run and keeping the reason', () => {
    const values = abandonValues('teaser_ready', 'site blocks us since a week', new Date('2026-12-10T10:00:00.000Z'));
    assert.deepEqual(values, {
      stage: 'teaser_ready',
      stage_at: '2026-12-10T10:00:00.000Z',
      approved_run: '',
      approved_run_dir: '',
      rechecked_at: '',
      abandoned_at: '2026-12-10T10:00:00.000Z',
      abandon_reason: 'site blocks us since a week',
    });
    assert.equal(canMove('approved', 'teaser_ready'), true);
    assert.equal(canMove('approved', 'rejected'), true);
    assert.equal(canMove('sent', 'teaser_ready'), false, 'a sent teaser is not taken back');
  });
});
