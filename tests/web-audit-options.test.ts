import { describe, it } from 'node:test';
import assert from 'node:assert';

import * as fs from 'node:fs';
import * as path from 'node:path';

import { LEAD_MODE, parseArgs } from '../lib/args-parser';
import { ROLE_PRESETS, REPORT_SECTIONS } from '../lib/presets';
import {
  WEB_PRESETS,
  WEB_REPORT_SECTIONS,
  estimateAuditDuration,
  type EstimateInput,
  isValidRunId,
  newRunId,
  parseAuditRequest,
  QUICK_SCAN,
  toCliArgs,
  toWorkflowInputs,
} from '../web/lib/audit-options';

void describe('web audit options', () => {
  void it('accepts a valid request and fills defaults', () => {
    const result = parseAuditRequest({ url: 'https://example.com/path' });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepStrictEqual(result.options, {
      url: 'https://example.com',
      preset: null,
      sections: [],
      perf: false,
      llm: false,
      verify: false,
      contentResearch: false,
      visual: false,
      concurrency: 5,
      limit: null,
      evidenceCap: 10,
      quickScan: false,
      singlePage: false,
    });
  });

  for (const url of [
    'javascript:alert(1)',
    'ftp://example.com',
    'http://localhost',
    'http://192.168.1.1',
    'not a url',
    '',
  ]) {
    void it(`rejects url ${JSON.stringify(url)}`, () => {
      const result = parseAuditRequest({ url });
      assert.strictEqual(result.ok, false);
    });
  }

  void it('rejects out-of-range concurrency and evidence cap', () => {
    for (const body of [
      { url: 'https://example.com', concurrency: 0 },
      { url: 'https://example.com', concurrency: 21 },
      { url: 'https://example.com', evidenceCap: 0 },
      { url: 'https://example.com', evidenceCap: 101 },
      { url: 'https://example.com', limit: -1 },
    ]) {
      assert.strictEqual(parseAuditRequest(body).ok, false, JSON.stringify(body));
    }
  });

  void it('maps toggles to workflow inputs and CLI args', () => {
    const result = parseAuditRequest({
      url: 'https://example.com',
      perf: true,
      llm: 'on',
      verify: true,
      contentResearch: true,
      visual: true,
      concurrency: '3',
      limit: 5,
      evidenceCap: 20,
    });
    assert.ok(result.ok);
    if (!result.ok) return;
    const inputs = toWorkflowInputs(result.options, 'run-12345678');
    assert.deepStrictEqual(inputs, {
      url: 'https://example.com',
      run_id: 'run-12345678',
      preset: '',
      sections: '',
      perf: 'true',
      llm: 'true',
      verify: 'true',
      content_research: 'true',
      visual: 'true',
      concurrency: '3',
      limit: '5',
      evidence_cap: '20',
      lead: 'false',
      page: 'false',
    });
    assert.deepStrictEqual(toCliArgs(inputs), [
      '--origin=https://example.com',
      '--perf',
      '--llm',
      '--verify',
      '--content-research',
      '--visual',
      '--concurrency=3',
      '--limit=5',
      '--evidence-cap=20',
    ]);
  });

  void it('quick scan runs lead mode with its own settings, whatever else the form sent', () => {
    const result = parseAuditRequest({
      url: 'example.com/page',
      preset: 'sales',
      quickScan: 'on',
      perf: true,
      llm: true,
      verify: true,
      contentResearch: true,
      concurrency: 20,
      limit: 5000,
      evidenceCap: 100,
    });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepStrictEqual(
      { ...result.options },
      {
        url: 'https://example.com',
        preset: 'sales',
        sections: [],
        perf: false,
        llm: false,
        verify: false,
        contentResearch: false,
        visual: true,
        concurrency: QUICK_SCAN.concurrency,
        limit: QUICK_SCAN.pages,
        evidenceCap: QUICK_SCAN.evidenceCap,
        quickScan: true,
        singlePage: false,
      },
    );
    const cli = toCliArgs(toWorkflowInputs(result.options, 'run-12345678'));
    assert.deepStrictEqual(cli.slice(0, 3), ['--origin=https://example.com', '--lead', '--preset=sales']);
    const args = parseArgs(cli);
    assert.equal(args.passive, true);
    assert.equal(args.limit, LEAD_MODE.pageCap);
    assert.equal(args.evidenceCap, LEAD_MODE.evidenceCap);
    assert.equal(args.phase2, false);
    assert.deepStrictEqual(args.errors, []);
  });

  void it('quick scan settings match lead mode, and its estimate is fixed', () => {
    assert.equal(QUICK_SCAN.pages, LEAD_MODE.pageCap);
    assert.equal(QUICK_SCAN.concurrency, LEAD_MODE.concurrency);
    assert.equal(QUICK_SCAN.evidenceCap, LEAD_MODE.evidenceCap);
    const base: EstimateInput = {
      url: '',
      preset: null,
      sections: [],
      perf: true,
      llm: false,
      verify: false,
      contentResearch: false,
      concurrency: 1,
      limit: 9000,
      evidenceCap: 100,
      quickScan: true,
    };
    const estimate = estimateAuditDuration(base);
    assert.equal(estimate?.pages, QUICK_SCAN.pages);
    assert.equal(estimate?.assumedPages, false);
    assert.deepStrictEqual(estimateAuditDuration({ ...base, perf: false, limit: 1 }), estimate);
  });

  void it('the workflow passes --lead and reads lead-results/ for a quick scan', () => {
    const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'audit.yml'), 'utf8');
    assert.match(yml, /\[ "\$IN_LEAD" = "true" \] && args\+=\("--lead"\)/);
    assert.match(yml, /then results=lead-results; else results=audit-results; fi/);
    assert.equal(
      (yml.match(/upload-results\.mjs [^\n]*--results="\$\{RESULTS_DIR:-audit-results\}"/g) ?? []).length,
      4,
    );
  });

  void it('single page keeps the page URL and runs --page', () => {
    const result = parseAuditRequest({
      url: 'example.com/pricing?plan=pro#faq',
      singlePage: true,
      limit: 50,
      contentResearch: true,
      perf: true,
    });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.options.url, 'https://example.com/pricing?plan=pro');
    assert.equal(result.options.singlePage, true);
    assert.equal(result.options.limit, null);
    assert.equal(result.options.contentResearch, false);
    assert.equal(result.options.perf, true);
    const inputs = toWorkflowInputs(result.options, 'run-12345678');
    assert.equal(inputs.page, 'true');
    const cli = toCliArgs(inputs);
    assert.equal(cli[0], '--page=https://example.com/pricing?plan=pro');
    assert.ok(!cli.some((a) => a.startsWith('--origin=')));
    const args = parseArgs(cli);
    assert.equal(args.page, 'https://example.com/pricing?plan=pro');
    assert.equal(args.origin, 'https://example.com');
    assert.deepStrictEqual(args.errors, []);
  });

  void it('single page and quick scan cannot be combined', () => {
    const result = parseAuditRequest({ url: 'https://example.com/a', singlePage: true, quickScan: true });
    assert.equal(result.ok, false);
  });

  void it('single page estimates one page', () => {
    const base: EstimateInput = {
      url: '',
      preset: null,
      sections: [],
      perf: false,
      llm: false,
      verify: false,
      contentResearch: false,
      concurrency: 5,
      limit: 9000,
      evidenceCap: 10,
      singlePage: true,
    };
    const estimate = estimateAuditDuration(base);
    assert.equal(estimate?.pages, 1);
    assert.equal(estimate?.assumedPages, false);
    assert.ok((estimate?.minutes ?? 99) <= 3);
  });

  void it('the workflow passes --page for a single page', () => {
    const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'audit.yml'), 'utf8');
    assert.match(
      yml,
      /if \[ "\$IN_PAGE" = "true" \]; then args=\("--page=\$AUDIT_URL"\); else args=\("--origin=\$AUDIT_URL"\); fi/,
    );
    assert.match(yml, /--arg singlePage "\$IN_PAGE"/);
  });

  void it('keeps presets and sections in lockstep with lib/presets.ts', () => {
    assert.deepStrictEqual([...WEB_PRESETS], [...ROLE_PRESETS]);
    assert.deepStrictEqual([...WEB_REPORT_SECTIONS], [...REPORT_SECTIONS]);
  });

  void it('passes a role preset through and keeps option toggles', () => {
    const result = parseAuditRequest({ url: 'https://example.com', preset: 'sales', perf: true, llm: true });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.strictEqual(result.options.perf, true);
    assert.strictEqual(result.options.llm, true);
    const args = toCliArgs(toWorkflowInputs(result.options, 'run-12345678'));
    assert.deepStrictEqual(args.slice(0, 2), ['--origin=https://example.com', '--preset=sales']);
    assert.ok(!args.some((a) => a.startsWith('--sections=')));
    assert.ok(args.includes('--perf') && args.includes('--llm'));
  });

  void it('maps a custom preset with sections in canonical order', () => {
    const result = parseAuditRequest({
      url: 'https://example.com',
      preset: 'custom',
      sections: ['seo', 'cta'],
      perf: 'on',
    });
    assert.ok(result.ok);
    if (!result.ok) return;
    const args = toCliArgs(toWorkflowInputs(result.options, 'run-12345678'));
    assert.deepStrictEqual(args.slice(0, 4), [
      '--origin=https://example.com',
      '--preset=custom',
      '--sections=cta,seo',
      '--perf',
    ]);
  });

  void it('rejects unknown presets, unknown sections and bad section combos', () => {
    for (const body of [
      { url: 'https://example.com', preset: 'bogus' },
      { url: 'https://example.com', preset: 'custom' },
      { url: 'https://example.com', preset: 'custom', sections: ['nope'] },
      { url: 'https://example.com', preset: 'seo', sections: ['seo'] },
    ]) {
      assert.strictEqual(parseAuditRequest(body).ok, false, JSON.stringify(body));
    }
    assert.ok(parseAuditRequest({ url: 'https://example.com', preset: 'full' }).ok);
  });

  void it('validates run ids', () => {
    assert.ok(isValidRunId(newRunId()));
    for (const bad of ['../x', 'a/b', '..', '', 'UPPERCASE-RUN', 'a'.repeat(65), 'short']) {
      assert.strictEqual(isValidRunId(bad), false, bad);
    }
  });

  void it('rejects private IPv6, CGNAT and IPv4-mapped hosts', () => {
    for (const url of [
      'http://[fd00::1]',
      'http://[fe80::1]',
      'http://[::ffff:127.0.0.1]',
      'http://100.64.0.1',
      'http://0.1.2.3',
    ]) {
      assert.strictEqual(parseAuditRequest({ url }).ok, false, url);
    }
    assert.strictEqual(parseAuditRequest({ url: 'http://[2606:4700::1111]' }).ok, true);
  });
});

void describe('estimateAuditDuration', () => {
  const base: EstimateInput = {
    url: 'https://example.com',
    preset: null,
    sections: [],
    perf: false,
    llm: false,
    verify: false,
    contentResearch: false,
    concurrency: 5,
    limit: null,
    evidenceCap: 10,
  };
  const minutes = (over: Partial<EstimateInput>): number => {
    const est = estimateAuditDuration({ ...base, ...over });
    assert.ok(est);
    return est.minutes;
  };

  void it('estimates without a usable url', () => {
    for (const url of ['', 'https://', 'exa', 'ftp://example.com'])
      assert.deepStrictEqual(estimateAuditDuration({ ...base, url }), estimateAuditDuration(base));
  });

  void it('caps evidence time by the page count', () => {
    assert.deepStrictEqual(
      estimateAuditDuration({ ...base, limit: 2, evidenceCap: 100 }),
      estimateAuditDuration({ ...base, limit: 2, evidenceCap: 2 }),
    );
  });

  void it('returns null for a custom preset with no sections', () => {
    assert.strictEqual(estimateAuditDuration({ ...base, preset: 'custom', sections: [] }), null);
  });

  void it('raises the estimate for options that add work', () => {
    const b = minutes({});
    assert.ok(minutes({ perf: true }) > b);
    assert.ok(minutes({ verify: true }) > b);
    assert.ok(minutes({ llm: true }) > b);
    assert.ok(minutes({ contentResearch: true }) > b);
    assert.ok(minutes({ visual: true }) > b);
    assert.ok(minutes({ evidenceCap: 50 }) > b);
    assert.ok(minutes({ limit: 1000 }) > b);
    assert.ok(minutes({ perf: true, llm: true, verify: true, contentResearch: true }) > minutes({ perf: true }));
  });

  void it('lowers the estimate with higher concurrency', () => {
    assert.ok(minutes({ concurrency: 10, limit: 1000 }) < minutes({ concurrency: 5, limit: 1000 }));
  });

  void it('gives deeper presets a larger estimate', () => {
    const custom = { preset: 'custom', sections: ['seo'] };
    for (const shallow of ['sales', 'marketing']) {
      assert.ok(minutes({}) > minutes({ preset: shallow }));
      assert.ok(minutes(custom) > minutes({ preset: shallow }));
    }
  });

  void it('flags assumed pages when no limit is set', () => {
    assert.strictEqual(estimateAuditDuration(base)?.assumedPages, true);
    assert.strictEqual(estimateAuditDuration({ ...base, limit: 50 })?.assumedPages, false);
  });

  void it('applies concurrency defaults and clamping', () => {
    assert.deepStrictEqual(
      estimateAuditDuration({ ...base, concurrency: '' }),
      estimateAuditDuration({ ...base, concurrency: 5 }),
    );
    assert.deepStrictEqual(
      estimateAuditDuration({ ...base, concurrency: 99, limit: 1000 }),
      estimateAuditDuration({ ...base, concurrency: 20, limit: 1000 }),
    );
    const small = estimateAuditDuration({ ...base, limit: 2, concurrency: 5 });
    assert.ok(small && Number.isFinite(small.minutes) && small.minutes > 0);
  });
});
