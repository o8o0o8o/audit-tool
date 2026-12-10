import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, toChildArgs } from '../lib/args-parser';
import type { ParsedArgs } from '../lib/args-parser';

const ORIGIN = '--origin=https://x.test';
const parse = (...flags: string[]): ParsedArgs => parseArgs([ORIGIN, '--concurrency=2', ...flags]);

void describe('toChildArgs golden', () => {
  void it('forwards every flag in the order start.ts sent them', () => {
    const args: ParsedArgs = {
      ...parseArgs([]),
      origin: 'https://x.test',
      page: 'https://x.test/a',
      sitemap: 'sm.xml',
      compareSitemap: 'sm2.xml',
      compare: 'https://y.test',
      proceed: true,
      perf: true,
      saveHtml: true,
      screenshots: true,
      concurrency: 3,
      concurrencyExplicit: true,
      repo: '../repo',
      open: true,
      verbose: true,
      ci: 70,
      json: true,
      exclude: ['/a/*', '/b/*'],
      limit: 40,
      maxPages: 800,
      dryRun: true,
      preset: 'custom',
      sections: ['seo', 'ux'],
      checks: ['visual', 'agentic'],
      webhook: 'https://hook.test',
      generateCi: true,
      validateConfig: true,
      sites: 'sites.txt',
      slack: 'https://slack.test',
      brandLogo: 'logo.png',
      brandName: 'Brand',
      config: '.seoauditrc',
      phase2: false,
      llmNarrative: true,
      llmFindings: true,
      llmRepo: true,
      llmVerify: true,
      verify: true,
      noScore: true,
      pdf: true,
      profile: 'public',
      passive: true,
      visual: true,
      agentic: false,
      evidence: false,
      evidenceCap: 4,
      contentResearch: true,
      competitors: 'a.test,b.test',
      heapSize: 4096,
      watch: 5,
      initConfig: true,
      help: true,
      version: true,
    };
    assert.deepEqual(toChildArgs(args), [
      '--origin=https://x.test',
      '--page=https://x.test/a',
      '--sitemap=sm.xml',
      '--compare-sitemap=sm2.xml',
      '--compare=https://y.test',
      '--proceed',
      '--perf',
      '--save-html',
      '--screenshots',
      '--concurrency=3',
      '--repo=../repo',
      '--open',
      '--verbose',
      '--ci=70',
      '--json',
      '--exclude=/a/*',
      '--exclude=/b/*',
      '--limit=40',
      '--max-pages=800',
      '--dry-run',
      '--preset=custom',
      '--sections=seo,ux',
      '--checks=visual,agentic',
      '--webhook=https://hook.test',
      '--generate-ci',
      '--init-config',
      '--validate-config',
      '--sites=sites.txt',
      '--slack=https://slack.test',
      '--brand-logo=logo.png',
      '--brand-name=Brand',
      '--config=.seoauditrc',
      '--no-phase2',
      '--llm',
      '--verify',
      '--no-score',
      '--pdf',
      '--profile=public',
      '--passive',
      '--visual',
      '--no-agentic',
      '--no-evidence',
      '--evidence-cap=4',
      '--content-research',
      '--competitors=a.test,b.test',
    ]);
  });

  void it('handles the edge cases', () => {
    const base = parseArgs([ORIGIN]);
    // No --concurrency unless the user typed one: a preset's or the config's value must still apply in the child.
    assert.deepEqual(toChildArgs(base), [ORIGIN]);
    assert.equal(parseArgs(toChildArgs(base)).concurrencyExplicit, false);
    assert.deepEqual(toChildArgs(parseArgs([ORIGIN, '--concurrency=2'])), [ORIGIN, '--concurrency=2']);
    // A lead scan's cap of 3 comes back from --lead itself.
    const lead = parseArgs(toChildArgs(parseArgs([ORIGIN, '--lead'])));
    assert.equal(lead.concurrency, 3);
    assert.ok(toChildArgs({ ...base, maxPages: 0 }).includes('--max-pages=0'));
    assert.ok(toChildArgs({ ...base, ci: 0 }).includes('--ci=0'));
    assert.ok(!toChildArgs({ ...base, evidenceCap: 10 }).some((a) => a.startsWith('--evidence-cap')));
    assert.deepEqual(
      toChildArgs({ ...base, llmFindings: true }).filter((a) => a === '--llm'),
      ['--llm'],
    );
    assert.deepEqual(toChildArgs({ ...base, lead: true, passive: true }).slice(-1), ['--lead']);
  });
});

const NOT_FORWARDED = ['heapSize', 'watch', 'version', 'help', 'warnings', 'errors', 'concurrencyExplicit'];
const forwarded = (args: ParsedArgs): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args).filter(([key]) => !NOT_FORWARDED.includes(key)));

void describe('toChildArgs round-trip', () => {
  const cases: string[][] = [
    [],
    ['--proceed'],
    ['--perf'],
    ['--save-html'],
    ['--screenshots'],
    ['--compare=https://y.test'],
    ['--repo=../repo'],
    ['--open'],
    ['--verbose'],
    ['--ci=70'],
    ['--json'],
    ['--exclude=/a/*', '--exclude=/b/*'],
    ['--limit=40'],
    ['--max-pages=800'],
    ['--max-pages=0'],
    ['--dry-run'],
    ['--preset=sales'],
    ['--preset=marketing'],
    ['--preset=seo'],
    ['--preset=quick'],
    ['--sections=seo,ux'],
    ['--checks=visual,agentic'],
    ['--preset=custom', '--sections=seo,ux', '--checks=visual,agentic'],
    ['--webhook=https://hook.test'],
    ['--generate-ci'],
    ['--validate-config'],
    ['--init-config'],
    ['--slack=https://slack.test'],
    ['--brand-logo=logo.png'],
    ['--brand-name=Brand'],
    ['--config=.seoauditrc'],
    ['--phase2'],
    ['--no-phase2'],
    ['--llm'],
    ['--verify'],
    ['--no-score'],
    ['--pdf'],
    ['--profile=public'],
    ['--passive'],
    ['--lead'],
    ['--page=https://x.test/a'],
    ['--visual'],
    ['--no-visual'],
    ['--agentic'],
    ['--no-agentic'],
    ['--evidence'],
    ['--no-evidence'],
    ['--evidence-cap=4'],
    ['--evidence-cap=10'],
    ['--content-research'],
    ['--competitors=a.test,b.test'],
  ];
  for (const flags of cases) {
    void it(`keeps ${flags.join(' ') || 'the defaults'}`, () => {
      const x = parse(...flags);
      assert.deepEqual(forwarded(parseArgs(toChildArgs(x))), forwarded(x));
    });
  }
});
