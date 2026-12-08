// robots.txt bodies that used to make the parse grow with agents × rules.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { RobotsParser } from '../lib/parsers/robots-parser';
import { SEVERITY, THRESHOLDS } from '../lib/constants';

const TOO_LARGE = 'robots.txt too large to analyse';
const LIMIT = THRESHOLDS.MAX_ROBOTS_ENTRIES;
const RULE_TEXT = THRESHOLDS.MAX_ROBOTS_RULE_TEXT;

let body = '';
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(body);
});
let origin = '';

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const lines = (count: number, line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i));

async function parse(text: string) {
  assert.ok(text.length < THRESHOLDS.MAX_ROBOTS_FETCH);
  body = text;
  const start = Date.now();
  const result = await RobotsParser.parseRobotsTxt(origin);
  assert.ok(Date.now() - start < 5000, `parse took ${Date.now() - start} ms`);
  return result;
}

type Result = Awaited<ReturnType<typeof parse>>;

const count = (result: Result, message: string) => result.errors.filter((e) => e.message === message).length;

/** Every entry the result stores: agents, each agent's Allow/Disallow copies, Crawl-delays and Sitemaps. */
const stored = (result: Result) =>
  Object.values(result.userAgents).reduce((sum, r) => sum + 1 + r.allow.length + r.disallow.length, 0) +
  Object.keys(result.crawlDelay).length +
  result.sitemaps.length;

void describe('robots.txt too large', () => {
  const bodies = {
    'many agents, then rules': [
      ...lines(2000, (i) => `User-agent: bot-${i}`),
      'User-agent: *',
      ...lines(50_000, () => 'Disallow: /'),
    ],
    '5,001 agents, then rules': [
      ...lines(5000, (i) => `User-agent: bot-${i}`),
      'User-agent: *',
      ...lines(50_000, () => 'Disallow: /'),
    ],
    'group cut off before its first rule': [
      ...lines(30_000, (i) => `User-agent: bot-${i}`),
      'User-agent: *',
      ...lines(1000, () => 'Disallow: /'),
    ],
    'junk lines': lines(300_000, () => 'x'),
    'rules, then sitemaps': [
      'User-agent: *',
      ...lines(LIMIT / 2, (i) => `Disallow: /p${i}`),
      ...lines(LIMIT / 2 + 1, (i) => `Sitemap: https://example.com/s${i}`),
    ],
  };

  for (const [name, bodyLines] of Object.entries(bodies)) {
    void it(`${name}: stores and reports at most the limit, with one "too large" finding`, async () => {
      const result = await parse(bodyLines.join('\n'));
      const copies =
        Object.values(result.userAgents).reduce(
          (sum, r) => sum + [...r.allow, ...r.disallow].reduce((cost, path) => cost + path.length + 1, 0),
          0,
        ) + Object.keys(result.crawlDelay).length;
      assert.ok(stored(result) <= LIMIT, `${stored(result)} stored entries`);
      assert.ok(copies <= RULE_TEXT, `${copies} characters of rule copies`);
      assert.ok(result.errors.length <= LIMIT, `${result.errors.length} findings`);
      assert.strictEqual(count(result, TOO_LARGE), 1);
      if (name !== 'junk lines') {
        assert.strictEqual(count(result, 'User-agent has no rules'), 0);
        assert.strictEqual(count(result, 'No wildcard user-agent defined'), 0);
      }
    });
  }

  void it('many agents, then rules: the rules that fit are stored', async () => {
    const result = await parse(bodies['many agents, then rules'].join('\n'));
    assert.ok(result.userAgents['*'].disallow.length > 0);
  });

  void it('rules, then sitemaps: the rules fill half the limit and the sitemaps the rest', async () => {
    const result = await parse(bodies['rules, then sitemaps'].join('\n'));
    assert.strictEqual(result.userAgents['*'].disallow.length, LIMIT / 2 - 1);
    assert.strictEqual(result.sitemaps.length, LIMIT / 2);
    assert.strictEqual(result.sitemaps[0], 'https://example.com/s0');
  });

  void it('a rule line costs one entry for each User-agent of its group', async () => {
    const result = await parse(
      [...lines(100, (i) => `User-agent: bot-${i}`), ...lines(LIMIT / 50, (i) => `Disallow: /p${i}`)].join('\n'),
    );
    assert.ok(stored(result) <= LIMIT, `${stored(result)} stored entries`);
    assert.strictEqual(count(result, TOO_LARGE), 1);
    assert.ok(result.userAgents['bot-0'].disallow.length < LIMIT / 100);
  });

  const trailingSitemap = ['Sitemap: https://example.com/sitemap_index.xml'];
  const fullBudgetBodies = {
    // each 100-character path costs 101 in each of the 10 agents
    'many agents with rules that fill the rule text limit': [
      ...lines(10, (i) => `User-agent: bot-${i}`),
      ...lines(Math.ceil(RULE_TEXT / 1010), (i) => `Disallow: /${String(i).padStart(99, '0')}`),
      'User-agent: *',
      'Disallow: /tmp/',
      ...trailingSitemap,
    ],
    'one group with as many rules as the limit': [
      'User-agent: *',
      ...lines(LIMIT, (i) => `Disallow: /p${i}`),
      ...trailingSitemap,
    ],
  };
  for (const [name, bodyLines] of Object.entries(fullBudgetBodies)) {
    void it(`${name}: the Sitemap line past the stop is kept`, async () => {
      const result = await parse(bodyLines.join('\n'));
      const tooLarge = result.errors.filter((e) => e.message === TOO_LARGE);
      assert.strictEqual(tooLarge.length, 1);
      assert.match(tooLarge[0].detail ?? '', /Every Sitemap line was kept\.$/);
      assert.deepStrictEqual(result.sitemaps, ['https://example.com/sitemap_index.xml']);
      assert.strictEqual(count(result, 'No sitemap declared in robots.txt'), 0);
      assert.strictEqual(count(result, 'No wildcard user-agent defined'), 0);
    });
  }

  // Small files whose first group lists many agents, so each rule is stored once per agent.
  const sharedGroupFiles = [
    { agents: 100, rules: 100, blocked: '*' },
    { agents: 20, rules: 500, blocked: 'Googlebot' },
  ];
  for (const { agents, rules, blocked } of sharedGroupFiles) {
    void it(`${agents} agents sharing ${rules} rules, then "${blocked}" blocked: the file is read to its end`, async () => {
      const result = await parse(
        [
          ...lines(agents, (i) => `User-agent: bot${i}`),
          ...lines(rules, (i) => `Disallow: /p${i}`),
          `User-agent: ${blocked}`,
          'Disallow: /',
        ].join('\n'),
      );
      assert.strictEqual(count(result, TOO_LARGE), 0);
      assert.strictEqual(result.userAgents[`bot${agents - 1}`].disallow.length, rules);
      assert.strictEqual(RobotsParser.isPathAllowed('/', blocked, result), false);
      const blockedFindings = result.errors.filter((e) => e.message === 'User-agent blocked from crawling entire site');
      assert.deepStrictEqual(
        blockedFindings.map((e) => [e.severity, e.detail?.startsWith(`User-agent "${blocked}"`)]),
        [[SEVERITY.CRITICAL, true]],
      );
    });
  }

  void it('a long rule shared by many agents is weighed by its length', async () => {
    const agents = lines(4999, (i) => `User-agent: b${i}`);
    const longRule = `Disallow: /${'a'.repeat(20_000)}`;
    const result = await parse([...agents, longRule].join('\n'));
    assert.strictEqual(count(result, TOO_LARGE), 1);
    assert.strictEqual(count(result, 'User-agent has no rules'), 0);
    assert.ok(JSON.stringify(result).length < THRESHOLDS.MAX_ROBOTS_RULE_TEXT, 'result JSON past the rule text limit');

    const small = await parse(['User-agent: a', 'User-agent: b', longRule].join('\n'));
    assert.strictEqual(small.userAgents.b.disallow[0].length, 20_001);
    assert.strictEqual(count(small, TOO_LARGE), 0);
  });

  const blockAll = ['User-agent: *', 'Disallow: /'];
  const manySitemaps = lines(LIMIT, (i) => `Sitemap: https://example.com/s${i}`);
  const sitemapBodies = {
    'Disallow: / for *, then sitemaps': [...blockAll, ...manySitemaps],
    'sitemaps, then Disallow: / for *': [...manySitemaps, ...blockAll],
  };
  for (const [name, bodyLines] of Object.entries(sitemapBodies)) {
    void it(`${name}: the rules are kept and the sitemaps fill what is left`, async () => {
      const result = await parse(bodyLines.join('\n'));
      assert.deepStrictEqual(result.userAgents['*'].disallow, ['/']);
      assert.strictEqual(RobotsParser.isPathAllowed('/private', '*', result), false);
      assert.strictEqual(count(result, 'User-agent blocked from crawling entire site'), 1);
      assert.strictEqual(result.sitemaps.length, LIMIT - 3);
      assert.strictEqual(count(result, TOO_LARGE), 1);
    });
  }

  void it('a file of only sitemaps keeps them up to the limit and says where it stopped', async () => {
    const result = await parse(lines(LIMIT + 1, (i) => `Sitemap: https://example.com/s${i}`).join('\n'));
    assert.strictEqual(result.sitemaps.length, LIMIT);
    assert.strictEqual(result.sitemaps[0], 'https://example.com/s0');
    const tooLarge = result.errors.filter((e) => e.message === TOO_LARGE);
    assert.strictEqual(tooLarge.length, 1);
    assert.match(
      tooLarge[0].detail ?? '',
      new RegExp(
        `^Stopped at line ${LIMIT + 1}: the file stores more than ${LIMIT} entries .* 1 Sitemap lines were left out\\.$`,
      ),
    );
  });
});

void describe('robots.txt repeated lines', () => {
  void it('a repeated User-agent is kept once and blocked once', async () => {
    const result = await parse([...lines(50_000, () => 'User-agent: *'), 'Disallow: /', 'Crawl-delay: 30'].join('\n'));
    assert.deepStrictEqual(result.userAgents['*'].disallow, ['/']);
    const blocked = result.errors.filter((e) => e.message === 'User-agent blocked from crawling entire site');
    assert.strictEqual(blocked.length, 1);
    assert.match(blocked[0].detail ?? '', /User-agent "\*"/);
    assert.strictEqual(count(result, TOO_LARGE), 0);
  });

  void it('the crawl-delay finding names only a few agents of a large group', async () => {
    const result = await parse([...lines(50, (i) => `User-agent: bot-${i}`), 'Crawl-delay: 30'].join('\n'));
    const delay = result.errors.find((e) => e.message === 'High crawl-delay may slow indexing');
    assert.ok(delay?.detail && delay.detail.length < 400, delay?.detail ?? 'no crawl-delay finding');
  });

  const conflictBodies = {
    'one group': ['User-agent: *', ...lines(5000, () => 'Allow: /'), ...lines(5000, () => 'Disallow: /')],
    'repeated groups': lines(5000, () => 'User-agent: *\nAllow: /\nDisallow: /'),
  };
  for (const [name, bodyLines] of Object.entries(conflictBodies)) {
    void it(`${name}: one conflicting-rules finding names "/" once`, async () => {
      const result = await parse(bodyLines.join('\n'));
      const conflicts = result.errors.filter((e) => e.message === 'Conflicting rules in robots.txt');
      assert.strictEqual(conflicts.length, 1);
      const detail = conflicts[0].detail ?? '';
      assert.strictEqual(detail.split('"/" appears in both Allow and Disallow').length - 1, 1);
      assert.ok(detail.length < 400, detail);
    });
  }
});
